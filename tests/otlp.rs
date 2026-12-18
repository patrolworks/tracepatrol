mod common;

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use flate2::write::GzEncoder;
use flate2::Compression;
use prost::Message;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use common::*;
use tracepatrol::config::AllowConfig;
use tracepatrol::otlp::generated::opentelemetry::proto::collector::metrics::v1::{
    ExportMetricsServiceRequest, ExportMetricsServiceResponse,
};
use tracepatrol::otlp::generated::opentelemetry::proto::collector::trace::v1::{
    ExportTraceServiceRequest, ExportTraceServiceResponse,
};
use tracepatrol::otlp::generated::opentelemetry::proto::common::v1::InstrumentationScope;
use tracepatrol::otlp::generated::opentelemetry::proto::common::v1::{
    any_value, AnyValue, KeyValue,
};
use tracepatrol::otlp::generated::opentelemetry::proto::metrics::v1::{
    metric, number_data_point, Gauge, Metric as ProtoMetric, NumberDataPoint, ResourceMetrics,
    ScopeMetrics, Sum,
};
use tracepatrol::otlp::generated::opentelemetry::proto::resource::v1::Resource as ProtoResource;
use tracepatrol::otlp::generated::opentelemetry::proto::trace::v1::{
    span, ResourceSpans, ScopeSpans, Span, Status,
};
use tracepatrol::otlp::server::RpcStatus;
use tracepatrol::otlp::{serve, Limits, ServerConfig, DEFAULT_LIMITS};
use tracepatrol::store::{Filters, Reader};

const TOKEN: &str = "localtoken0123456789abcdef";
const BIND: &str = "127.0.0.1";

fn allow_config() -> AllowConfig {
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    config.add_pair("patrolworks:patrol").unwrap();
    config.allowed_names.insert("safe-tool".to_string());
    config.allowed_names.insert("safe-name".to_string());
    config.allowed_names.insert("safe-metric".to_string());
    config.allowed_names.insert("safe-model".to_string());
    config
        .allowed_names
        .insert("claude_code.token.usage".to_string());
    config.allowed_names.insert("safe-tool".to_string());
    config.allowed_sessions.insert("safe-session".to_string());
    config.allowed_terminals.insert("safe-terminal".to_string());
    config
}

fn server_config(state: &Path, limits: Limits, defaults: Option<(&str, &str)>) -> ServerConfig {
    ServerConfig::new(
        state.to_path_buf(),
        allow_config(),
        TOKEN.as_bytes().to_vec(),
        defaults.map(|(p, r)| (p.to_string(), r.to_string())),
        limits,
        BIND.to_string(),
    )
}

struct Running {
    addr: std::net::SocketAddr,
    state: std::path::PathBuf,
    handle: tokio::task::JoinHandle<()>,
    dir: TestDir,
}

impl Running {
    async fn start(limits: Limits, defaults: Option<(&str, &str)>) -> Self {
        let dir = TestDir::new("otlp");
        let state = dir.state_dir();
        create_state_dir(&state);
        let config = server_config(&state, limits, defaults);
        let listener = tokio::net::TcpListener::bind((BIND, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = serve(listener, config).await;
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        Self {
            addr,
            state,
            handle,
            dir,
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.handle.abort();
        let _ = &self.dir;
    }
}

struct Reply {
    status: u16,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("json response")
    }
    fn content_type(&self) -> &str {
        self.headers
            .get("content-type")
            .map(String::as_str)
            .unwrap_or("")
    }
}

async fn send_raw(addr: std::net::SocketAddr, raw: Vec<u8>) -> Reply {
    let data = tokio::time::timeout(Duration::from_secs(10), async move {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(&raw).await.unwrap();
        let mut data = Vec::new();
        stream.read_to_end(&mut data).await.unwrap();
        data
    })
    .await
    .expect("http request timed out (server stalled instead of failing)");
    let split = data
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("http response headers");
    let head = String::from_utf8_lossy(&data[..split]).to_string();
    let body = data[split + 4..].to_vec();
    let mut lines = head.lines();
    let status_line = lines.next().unwrap();
    let status = status_line
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    Reply {
        status,
        headers,
        body,
    }
}

async fn read_reply(stream: &mut TcpStream) -> Reply {
    let mut data = Vec::new();
    let mut buffer = [0u8; 4096];
    let mut header_end = None;
    let mut content_length = 0usize;
    loop {
        if header_end.is_none() {
            if let Some(pos) = data.windows(4).position(|window| window == b"\r\n\r\n") {
                header_end = Some(pos);
                let head = String::from_utf8_lossy(&data[..pos]);
                for line in head.lines().skip(1) {
                    if let Some((name, value)) = line.split_once(':') {
                        if name.trim().eq_ignore_ascii_case("content-length") {
                            content_length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
            }
        }
        if let Some(pos) = header_end {
            if data.len() >= pos + 4 + content_length {
                let split = pos;
                let head = String::from_utf8_lossy(&data[..split]).to_string();
                let body = data[split + 4..split + 4 + content_length].to_vec();
                let mut lines = head.lines();
                let status = lines
                    .next()
                    .unwrap()
                    .split_whitespace()
                    .nth(1)
                    .unwrap()
                    .parse::<u16>()
                    .unwrap();
                let mut headers = HashMap::new();
                for line in lines {
                    if let Some((name, value)) = line.split_once(':') {
                        headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
                    }
                }
                return Reply {
                    status,
                    headers,
                    body,
                };
            }
        }
        let read = stream.read(&mut buffer).await.unwrap();
        if read == 0 {
            panic!("connection closed before complete response");
        }
        data.extend_from_slice(&buffer[..read]);
    }
}

fn make_keepalive_request(
    addr: std::net::SocketAddr,
    path: &str,
    token: Option<&str>,
    media: Option<&str>,
    body: &[u8],
) -> Vec<u8> {
    let mut request = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n",
        addr.port()
    );
    if let Some(token) = token {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some(media) = media {
        request.push_str(&format!("Content-Type: {media}\r\n"));
    }
    request.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
    let mut bytes = request.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

#[allow(clippy::too_many_arguments)]
fn make_request(
    addr: std::net::SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    media: Option<&str>,
    encoding: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Vec<u8> {
    let has_host = extra_headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("host"));
    let mut request = format!("{method} {path} HTTP/1.1\r\n");
    if !has_host {
        request.push_str(&format!("Host: 127.0.0.1:{}\r\n", addr.port()));
    }
    request.push_str("Connection: close\r\n");
    if let Some(token) = token {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some(media) = media {
        request.push_str(&format!("Content-Type: {media}\r\n"));
    }
    if let Some(encoding) = encoding {
        request.push_str(&format!("Content-Encoding: {encoding}\r\n"));
    }
    for (name, value) in extra_headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
    let mut bytes = request.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

async fn post(
    running: &Running,
    path: &str,
    media: &str,
    body: &[u8],
    extra_headers: &[(&str, &str)],
) -> Reply {
    let raw = make_request(
        running.addr,
        "POST",
        path,
        Some(TOKEN),
        Some(media),
        None,
        extra_headers,
        body,
    );
    send_raw(running.addr, raw).await
}

fn kv(key: &str, value: &str) -> KeyValue {
    KeyValue {
        key: key.to_string(),
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(value.to_string())),
        }),
        key_strindex: 0,
    }
}

fn resource(project: Option<&str>, repo: Option<&str>) -> ProtoResource {
    let mut attributes = Vec::new();
    if let Some(p) = project {
        attributes.push(kv("tracepatrol.project", p));
    }
    if let Some(r) = repo {
        attributes.push(kv("tracepatrol.repository", r));
    }
    ProtoResource {
        attributes,
        ..Default::default()
    }
}

fn log_json(bodies: &[Value]) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "resourceLogs": [{
            "resource": {"attributes": [
                {"key": "tracepatrol.project", "value": {"stringValue": "patrolworks"}},
                {"key": "tracepatrol.repository", "value": {"stringValue": "tracepatrol"}},
                {"key": "service.name", "value": {"stringValue": "safe-tool"}}
            ]},
            "scopeLogs": [{
                "scope": {"name": "synthetic"},
                "logRecords": bodies
            }]
        }]
    }))
    .unwrap()
}

fn gzip(data: &[u8]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data).unwrap();
    encoder.finish().unwrap()
}

fn query_rows(state: &Path) -> Vec<tracepatrol::store::StoredEvent> {
    let reader = Reader::open(state).unwrap();
    reader
        .query(0, None, &Filters::default(), 1000, None)
        .unwrap()
}

#[tokio::test]
async fn auth_host_origin_health_and_token_lifecycle() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let body = log_json(&[json!({"timeUnixNano":"1000","severityNumber":9})]);

    // Health/ready local without token, host check applies.
    let raw = format!(
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        running.addr.port()
    );
    let reply = send_raw(running.addr, raw.into_bytes()).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.json()["status"], "ok");

    let missing = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            None,
            Some("application/json"),
            None,
            &[],
            &body,
        ),
    )
    .await;
    assert_eq!(missing.status, 401);
    assert_eq!(missing.content_type(), "application/json");
    let wrong = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            Some("wrongtoken"),
            Some("application/json"),
            None,
            &[],
            &body,
        ),
    )
    .await;
    assert_eq!(wrong.status, 401);

    let origin = post(
        &running,
        "/v1/logs",
        "application/json",
        &body,
        &[("Origin", "http://localhost")],
    )
    .await;
    assert_eq!(origin.status, 403);
    let bad_host = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            Some("application/json"),
            None,
            &[("Host", "evil.example")],
            &body,
        ),
    )
    .await;
    assert_eq!(bad_host.status, 403);
    let bad_port = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            Some("application/json"),
            None,
            &[("Host", "127.0.0.1:1")],
            &body,
        ),
    )
    .await;
    assert_eq!(bad_port.status, 403);

    let ok = post(
        &running,
        "/v1/logs",
        "application/json",
        &body,
        &[("X-Forwarded-Host", "evil.example")],
    )
    .await;
    assert_eq!(ok.status, 200);
    assert_eq!(query_rows(&running.state).len(), 1);

    // Token CLI generates 0600 file without printing the secret; rotate changes it.
    let dir = TestDir::new("token-cli");
    let state = dir.state_dir();
    let out = run_bin(&["token", "--state-dir", state.to_str().unwrap()], b"");
    assert!(out.status.success());
    let stdout = String::from_utf8_lossy(&out.stdout);
    let token_path = state.join("auth.token");
    let meta = std::fs::symlink_metadata(&token_path).unwrap();
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o777,
        0o600
    );
    let first = std::fs::read_to_string(&token_path).unwrap();
    assert!(!stdout.contains(&first));
    let again = run_bin(&["token", "--state-dir", state.to_str().unwrap()], b"");
    assert_eq!(error_code(&again), "conflict");
    let rotated = run_bin(
        &["token", "--state-dir", state.to_str().unwrap(), "--rotate"],
        b"",
    );
    assert!(rotated.status.success());
    assert_ne!(std::fs::read_to_string(&token_path).unwrap(), first);

    let out = run_bin(
        &[
            "serve",
            "--state-dir",
            state.to_str().unwrap(),
            "--bind",
            "0.0.0.0",
            "--port",
            "1",
        ],
        b"",
    );
    assert_eq!(error_code(&out), "invalid_config");
    let unsupported = run_bin(
        &[
            "serve",
            "--state-dir",
            state.to_str().unwrap(),
            "--local-trusted",
        ],
        b"",
    );
    assert_eq!(error_code(&unsupported), "usage");
}

#[tokio::test]
async fn json_logs_redaction_body_drop_and_allowlists() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let canary = random_canary("secretbody");
    let body = log_json(&[json!({
        "timeUnixNano":"1000",
        "observedTimeUnixNano":"2000",
        "severityNumber":17,
        "severityText":"ERROR",
        "eventName":"not-allowlisted-name",
        "body":{"stringValue":canary},
        "traceId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "spanId":"bbbbbbbbbbbbbbbb",
        "attributes":[
            {"key":"token","value":{"stringValue":canary}},
            {"key":"prompt","value":{"stringValue":canary}},
            {"key":"tool.name","value":{"stringValue":"safe-tool"}},
            {"key":"http.request.method","value":{"stringValue":"GET"}},
            {"key":"gen_ai.usage.input_tokens","value":{"intValue":"12"}},
            {"key":"gen_ai.output.messages","value":{"stringValue":canary}},
            {"key":"unknown.key","value":{"stringValue":canary}}
        ]
    })]);
    let reply = post(&running, "/v1/logs", "application/json", &body, &[]).await;
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    assert_eq!(reply.json(), json!({}));
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 1);
    let event = rows[0].event.canonical_ingress_json().unwrap();
    assert!(event.contains("safe-tool"));
    assert!(event.contains("http.request.method"));
    assert!(event.contains("\"status\":\"error\""));
    assert!(!event.contains("secretbody"));
    assert!(!event.contains(canary.as_str()));
    assert!(!event.contains("not-allowlisted-name"));
    assert!(!event.contains("output.messages"));
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).unwrap();
    let canary_obj = Canary::new("otlp", canary.clone().into_bytes(), &key);
    scan_state_dir(
        "otlp-log-state",
        &running.state,
        std::slice::from_ref(&canary_obj),
    );
}

#[tokio::test]
async fn gzip_encoding_validation_and_bounded_errors() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let body = log_json(&[json!({"timeUnixNano":"1000","severityNumber":9})]);
    let compressed = gzip(&body);
    let ok = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            Some("application/json"),
            Some("gzip"),
            &[],
            &compressed,
        ),
    )
    .await;
    assert_eq!(ok.status, 200);
    assert_eq!(query_rows(&running.state).len(), 1);

    let bad_encoding = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            Some("application/json"),
            Some("br"),
            &[],
            &body,
        ),
    )
    .await;
    assert_eq!(bad_encoding.status, 415);
    let unsupported_ct = post(&running, "/v1/logs", "text/plain", &body, &[]).await;
    assert_eq!(unsupported_ct.status, 415);

    let truncated = compressed[..compressed.len() / 2].to_vec();
    let truncated_reply = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            Some("application/json"),
            Some("gzip"),
            &[],
            &truncated,
        ),
    )
    .await;
    assert_eq!(truncated_reply.status, 400);

    let mut crc = compressed.clone();
    let last = crc.len() - 5;
    crc[last] ^= 0xff;
    let crc_reply = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            Some("application/json"),
            Some("gzip"),
            &[],
            &crc,
        ),
    )
    .await;
    assert_eq!(crc_reply.status, 400);

    let mut multi = gzip(&body);
    multi.extend_from_slice(&gzip(&body));
    let multi_reply = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            Some("application/json"),
            Some("gzip"),
            &[],
            &multi,
        ),
    )
    .await;
    assert_eq!(multi_reply.status, 400);

    let mut limits = DEFAULT_LIMITS;
    limits.max_uncompressed_bytes = 32;
    let small = Running::start(limits, None).await;
    let bomb = gzip(&vec![b' '; 1024]);
    let bomb_reply = send_raw(
        small.addr,
        make_request(
            small.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            Some("application/json"),
            Some("gzip"),
            &[],
            &bomb,
        ),
    )
    .await;
    assert_eq!(bomb_reply.status, 413);
}

fn log_request_with_resources(resources: Vec<Value>) -> Vec<u8> {
    serde_json::to_vec(&json!({"resourceLogs": resources})).unwrap()
}

fn log_resource_json(attrs: &[(&str, &str)], records: Vec<Value>) -> Value {
    let attributes: Vec<Value> = attrs
        .iter()
        .map(|(key, value)| json!({"key": key, "value": {"stringValue": value}}))
        .collect();
    json!({
        "resource": {"attributes": attributes},
        "scopeLogs": [{"logRecords": records}]
    })
}

#[tokio::test]
async fn identification_precedence_atomic_multi_resource_and_headers() {
    let running = Running::start(DEFAULT_LIMITS, Some(("patrolworks", "tracepatrol"))).await;
    let record = json!({"timeUnixNano": "1000", "severityNumber": 9});
    let resource_attrs = |pair: &str| match pair {
        "tracepatrol" => vec![
            ("tracepatrol.project", "patrolworks"),
            ("tracepatrol.repository", "tracepatrol"),
        ],
        "patrol" => vec![
            ("tracepatrol.project", "patrolworks"),
            ("tracepatrol.repository", "patrol"),
        ],
        _ => vec![],
    };

    // Default pair used without resource/header id.
    let default_body =
        log_request_with_resources(vec![log_resource_json(&[], vec![record.clone()])]);
    let reply = post(&running, "/v1/logs", "application/json", &default_body, &[]).await;
    assert_eq!(reply.status, 200);
    assert_eq!(
        query_rows(&running.state).last().unwrap().event.repository,
        "tracepatrol"
    );

    // Header wins over default for resources without id.
    let header_body =
        log_request_with_resources(vec![log_resource_json(&[], vec![record.clone()])]);
    let reply = post(
        &running,
        "/v1/logs",
        "application/json",
        &header_body,
        &[
            ("X-Tracepatrol-Project", "patrolworks"),
            ("X-Tracepatrol-Repository", "patrol"),
        ],
    )
    .await;
    assert_eq!(reply.status, 200);
    assert_eq!(
        query_rows(&running.state).last().unwrap().event.repository,
        "patrol"
    );

    // Resource pair wins over default and agrees with header (same pair allowed).
    let resource_body = log_request_with_resources(vec![log_resource_json(
        &resource_attrs("patrol"),
        vec![record.clone()],
    )]);
    let reply = post(
        &running,
        "/v1/logs",
        "application/json",
        &resource_body,
        &[
            ("X-Tracepatrol-Project", "patrolworks"),
            ("X-Tracepatrol-Repository", "patrol"),
        ],
    )
    .await;
    assert_eq!(reply.status, 200);
    assert_eq!(
        query_rows(&running.state).last().unwrap().event.repository,
        "patrol"
    );

    let before = query_rows(&running.state).len();
    // Resource/header conflict -> 400 zero.
    let conflict = post(
        &running,
        "/v1/logs",
        "application/json",
        &resource_body,
        &[
            ("X-Tracepatrol-Project", "patrolworks"),
            ("X-Tracepatrol-Repository", "tracepatrol"),
        ],
    )
    .await;
    assert_eq!(conflict.status, 400);
    // Half resource pair -> 400 zero.
    let half_resource = log_request_with_resources(vec![log_resource_json(
        &resource_attrs("patrol"),
        vec![record.clone()],
    )]);
    let mut half_value: Value = serde_json::from_slice(&half_resource).unwrap();
    half_value["resourceLogs"][0]["resource"]["attributes"]
        .as_array_mut()
        .unwrap()
        .pop();
    let half_reply = post(
        &running,
        "/v1/logs",
        "application/json",
        &serde_json::to_vec(&half_value).unwrap(),
        &[],
    )
    .await;
    assert_eq!(half_reply.status, 400);
    // Half header -> 400 zero.
    let half_header = post(
        &running,
        "/v1/logs",
        "application/json",
        &header_body,
        &[("X-Tracepatrol-Project", "patrolworks")],
    )
    .await;
    assert_eq!(half_header.status, 400);
    // Multi-resource request with one valid and one missing id -> whole request 400 zero.
    let multi = log_request_with_resources(vec![
        log_resource_json(&resource_attrs("tracepatrol"), vec![record.clone()]),
        log_resource_json(
            &[("tracepatrol.project", "patrolworks")],
            vec![record.clone()],
        ),
    ]);
    let multi_reply = post(&running, "/v1/logs", "application/json", &multi, &[]).await;
    assert_eq!(multi_reply.status, 400);
    // Disallowed pair and invalid canary header -> 400 zero and no echo.
    let bad_pair = log_request_with_resources(vec![log_resource_json(
        &[
            ("tracepatrol.project", "patrolworks"),
            ("tracepatrol.repository", "nope"),
        ],
        vec![record.clone()],
    )]);
    assert_eq!(
        post(&running, "/v1/logs", "application/json", &bad_pair, &[])
            .await
            .status,
        400
    );
    let canary = random_canary("paircanary");
    let bad_header = post(
        &running,
        "/v1/logs",
        "application/json",
        &header_body,
        &[
            ("X-Tracepatrol-Project", &canary),
            ("X-Tracepatrol-Repository", "patrol"),
        ],
    )
    .await;
    assert_eq!(bad_header.status, 400);
    assert!(!String::from_utf8_lossy(&bad_header.body).contains(&canary));
    assert_eq!(query_rows(&running.state).len(), before);
}

fn metric_proto_request(project: &str, repository: &str, metrics: Vec<ProtoMetric>) -> Vec<u8> {
    ExportMetricsServiceRequest {
        resource_metrics: vec![ResourceMetrics {
            resource: Some(ProtoResource {
                attributes: vec![
                    kv("tracepatrol.project", project),
                    kv("tracepatrol.repository", repository),
                ],
                ..Default::default()
            }),
            scope_metrics: vec![ScopeMetrics {
                scope: Some(InstrumentationScope {
                    name: "synthetic".into(),
                    ..Default::default()
                }),
                metrics,
                ..Default::default()
            }],
            ..Default::default()
        }],
    }
    .encode_to_vec()
}

fn gauge_proto(name: &str, points: Vec<NumberDataPoint>) -> ProtoMetric {
    ProtoMetric {
        name: name.to_string(),
        unit: "ms".to_string(),
        data: Some(metric::Data::Gauge(Gauge {
            data_points: points,
        })),
        ..Default::default()
    }
}

fn sum_proto(name: &str, temporality: i32, points: Vec<NumberDataPoint>) -> ProtoMetric {
    ProtoMetric {
        name: name.to_string(),
        unit: "{token}".to_string(),
        data: Some(metric::Data::Sum(Sum {
            data_points: points,
            aggregation_temporality: temporality,
            is_monotonic: true,
        })),
        ..Default::default()
    }
}

fn number_point_proto(time: u64, value: number_data_point::Value) -> NumberDataPoint {
    NumberDataPoint {
        time_unix_nano: time,
        start_time_unix_nano: 10,
        flags: 1,
        attributes: vec![
            kv("tool.name", "safe-tool"),
            kv("flags", "must-not-be-attribute"),
            kv("is_monotonic", "must-not-be-attribute"),
            kv("start_time_unix_nano", "must-not-be-attribute"),
            kv("token", "secret-value"),
        ],
        value: Some(value),
        ..Default::default()
    }
}

fn metric_json_request(metrics: Vec<Value>) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "resourceMetrics": [{
            "resource": {"attributes": [
                {"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},
                {"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}}
            ]},
            "scopeMetrics": [{"metrics": metrics}]
        }]
    }))
    .unwrap()
}

#[tokio::test]
async fn asdouble_json_vs_protobuf_same_hash_golden_and_sum_columns() {
    let json_server = Running::start(DEFAULT_LIMITS, None).await;
    let proto_server = Running::start(DEFAULT_LIMITS, None).await;
    let golden = [
        0.1f64,
        1.0,
        -0.0,
        9007199254740992.0,
        1e21,
        1e-7,
        943.3567169983137,
        900.9004917506227,
        13.114189588902203,
    ];
    let expected = [
        "0.1",
        "1",
        "0",
        "9007199254740992",
        "1e21",
        "1e-7",
        "943.3567169983137",
        "900.9004917506227",
        "13.114189588902203",
    ];

    let mut json_metrics = Vec::new();
    let mut proto_points = Vec::new();
    for (index, value) in golden.iter().enumerate() {
        let time = 1000 + index as u64;
        json_metrics.push(json!({
            "name": "safe-metric",
            "unit": "ms",
            "gauge": {"dataPoints": [{
                "timeUnixNano": time.to_string(),
                "startTimeUnixNano": "10",
                "flags": 1,
                "asDouble": value,
                "attributes": [
                    {"key":"tool.name","value":{"stringValue":"safe-tool"}},
                    {"key":"flags","value":{"stringValue":"must-not-be-attribute"}},
                    {"key":"is_monotonic","value":{"stringValue":"must-not-be-attribute"}},
                    {"key":"start_time_unix_nano","value":{"stringValue":"must-not-be-attribute"}},
                    {"key":"token","value":{"stringValue":"secret-value"}}
                ]
            }]}
        }));
        proto_points.push(number_point_proto(
            time,
            number_data_point::Value::AsDouble(*value),
        ));
    }
    // Sum point with is_monotonic/start_time/flags in hash inputs (not attributes).
    json_metrics.push(json!({
        "name": "safe-metric",
        "unit": "{token}",
        "sum": {
            "aggregationTemporality": 1,
            "isMonotonic": true,
            "dataPoints": [{
                "timeUnixNano": "5000",
                "startTimeUnixNano": "20",
                "flags": 1,
                "asInt": "9223372036854775807",
                "attributes": [
                    {"key":"tool.name","value":{"stringValue":"safe-tool"}},
                    {"key":"flags","value":{"stringValue":"must-not-be-attribute"}}
                ]
            }]
        }
    }));
    let mut proto_metrics = vec![gauge_proto("safe-metric", proto_points)];
    proto_metrics.push(sum_proto(
        "safe-metric",
        1,
        vec![NumberDataPoint {
            time_unix_nano: 5000,
            start_time_unix_nano: 20,
            flags: 1,
            attributes: vec![kv("tool.name", "safe-tool")],
            value: Some(number_data_point::Value::AsInt(i64::MAX)),
            ..Default::default()
        }],
    ));

    let json_reply = post(
        &json_server,
        "/v1/metrics",
        "application/json",
        &metric_json_request(json_metrics),
        &[],
    )
    .await;
    assert_eq!(
        json_reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&json_reply.body)
    );
    let proto_body = metric_proto_request("patrolworks", "tracepatrol", proto_metrics);
    let proto_reply = post(
        &proto_server,
        "/v1/metrics",
        "application/x-protobuf",
        &proto_body,
        &[],
    )
    .await;
    assert_eq!(
        proto_reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&proto_reply.body)
    );

    let json_rows = query_rows(&json_server.state);
    let proto_rows = query_rows(&proto_server.state);
    assert_eq!(json_rows.len(), 10);
    assert_eq!(proto_rows.len(), 10);
    for index in 0..10 {
        let j = json_rows[index].event.canonical_ingress_json().unwrap();
        let p = proto_rows[index].event.canonical_ingress_json().unwrap();
        assert_eq!(
            j, p,
            "JSON and protobuf canonical ingress must match at {index}"
        );
        if index < 6 {
            assert_eq!(
                json_rows[index].event.value.as_deref(),
                Some(expected[index])
            );
        }
        let attributes = serde_json::to_string(&json_rows[index].event.attributes).unwrap();
        assert!(attributes.contains("tool.name"));
        assert!(!attributes.contains("must-not-be-attribute"));
        assert!(!attributes.contains("flags\""));
        assert!(!attributes.contains("is_monotonic"));
        assert!(!attributes.contains("start_time_unix_nano"));
    }
    let sum_event = &json_rows[9].event;
    assert_eq!(sum_event.instrument.map(|i| i.as_str()), Some("sum"));
    assert_eq!(sum_event.temporality.map(|t| t.as_str()), Some("delta"));
    assert_eq!(sum_event.is_monotonic, Some(true));
    assert_eq!(sum_event.start_time_unix_nano, Some(20));
    assert_eq!(sum_event.flags, Some(1));
    assert_eq!(json_rows[0].event.flags, Some(1));
    assert_eq!(proto_rows[0].event.flags, Some(1));
    assert_eq!(sum_event.value.as_deref(), Some("9223372036854775807"));
}

#[tokio::test]
async fn metrics_unsupported_exemplars_all_rejected_and_partial_counts() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let request = metric_json_request(vec![
        json!({"name":"safe-metric","gauge":{"dataPoints":[{"timeUnixNano":"1000","asInt":"7"}]}}),
        json!({"name":"safe-metric","histogram":{"dataPoints":[{},{}]}}),
        json!({"name":"safe-metric","exponentialHistogram":{"dataPoints":[{}]}}),
        json!({"name":"safe-metric","summary":{"dataPoints":[{},{},{}]}}),
        json!({"name":"safe-metric","gauge":{"dataPoints":[
            {"timeUnixNano":"2000","asInt":"1"},
            {"timeUnixNano":"3000","asInt":"2","exemplars":[{"timeUnixNano":"1"}]}
        ]}}),
        json!({"name":"safe-metric","sum":{"aggregationTemporality":2,"isMonotonic":false,"dataPoints":[
            {"timeUnixNano":"4000","asDouble":1.0}
        ]}}),
    ]);
    let reply = post(&running, "/v1/metrics", "application/json", &request, &[]).await;
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    assert_eq!(reply.json()["partialSuccess"]["rejectedDataPoints"], "7");
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].event.value.as_deref(), Some("7"));
    let before = rows.len();
    let all_bad = metric_json_request(vec![
        json!({"name":"safe-metric","histogram":{"dataPoints":[{},{}]}}),
    ]);
    let bad_reply = post(&running, "/v1/metrics", "application/json", &all_bad, &[]).await;
    assert_eq!(bad_reply.status, 400);
    assert_eq!(query_rows(&running.state).len(), before);

    // Empty valid metrics request -> 200 empty response, no rows.
    let empty = serde_json::to_vec(&json!({"resourceMetrics": []})).unwrap();
    let empty_reply = post(&running, "/v1/metrics", "application/json", &empty, &[]).await;
    assert_eq!(empty_reply.status, 200);
    assert_eq!(empty_reply.json(), json!({}));

    // Protobuf NaN/Inf/negative/missing and partial exact counts.
    let proto_body = metric_proto_request(
        "patrolworks",
        "tracepatrol",
        vec![gauge_proto(
            "safe-metric",
            vec![
                number_point_proto(1000, number_data_point::Value::AsDouble(f64::NAN)),
                number_point_proto(2000, number_data_point::Value::AsDouble(f64::INFINITY)),
                number_point_proto(3000, number_data_point::Value::AsInt(-5)),
                NumberDataPoint {
                    time_unix_nano: 4000,
                    ..Default::default()
                },
                number_point_proto(5000, number_data_point::Value::AsDouble(1.5)),
            ],
        )],
    );
    let proto_reply = post(
        &running,
        "/v1/metrics",
        "application/x-protobuf",
        &proto_body,
        &[],
    )
    .await;
    assert_eq!(proto_reply.status, 200);
    let response = ExportMetricsServiceResponse::decode(proto_reply.body.as_slice()).unwrap();
    assert_eq!(response.partial_success.unwrap().rejected_data_points, 4);
    assert_eq!(query_rows(&running.state).len(), before + 1);

    let all_bad_proto = metric_proto_request(
        "patrolworks",
        "tracepatrol",
        vec![gauge_proto(
            "safe-metric",
            vec![number_point_proto(
                1000,
                number_data_point::Value::AsDouble(f64::NAN),
            )],
        )],
    );
    let all_bad_reply = post(
        &running,
        "/v1/metrics",
        "application/x-protobuf",
        &all_bad_proto,
        &[],
    )
    .await;
    assert_eq!(all_bad_reply.status, 400);

    // JSON value invalid variants: both, missing, wrong type, overflow.
    for point in [
        json!({"timeUnixNano":"6000","asInt":"1","asDouble":1.0}),
        json!({"timeUnixNano":"6000"}),
        json!({"timeUnixNano":"6000","asDouble":"1.0"}),
        json!({"timeUnixNano":"6000","asInt":1.5}),
    ] {
        let request = metric_json_request(vec![json!({
            "name":"safe-metric","gauge":{"dataPoints":[point]}
        })]);
        let reply = post(&running, "/v1/metrics", "application/json", &request, &[]).await;
        assert_eq!(reply.status, 400);
    }
    let overflow = br#"{"resourceMetrics":[{"resource":{"attributes":[{"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},{"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}}]},"scopeMetrics":[{"metrics":[{"name":"safe-metric","gauge":{"dataPoints":[{"timeUnixNano":"1","asDouble":1e400}]}}]}]}]}"#;
    let overflow_reply = post(&running, "/v1/metrics", "application/json", overflow, &[]).await;
    assert_eq!(overflow_reply.status, 400);
    // Sum with unspecified temporality rejects all its data points.
    let bad_sum = metric_json_request(vec![json!({
        "name":"safe-metric","sum":{"aggregationTemporality":0,"isMonotonic":true,"dataPoints":[{"timeUnixNano":"1","asInt":"1"}]}
    })]);
    assert_eq!(
        post(&running, "/v1/metrics", "application/json", &bad_sum, &[])
            .await
            .status,
        400
    );
}

#[tokio::test]
async fn synthetic_env_style_resource_attributes_and_headers_without_global_config() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    // Synthetic env-style strings exactly as an operator would pass them to an emitter
    // without touching any global configuration.
    let resource_env = "tracepatrol.project=patrolworks,tracepatrol.repository=patrol";
    let headers_env = "X-Tracepatrol-Project=patrolworks,X-Tracepatrol-Repository=patrol";
    let attrs: HashMap<&str, &str> = resource_env
        .split(',')
        .filter_map(|pair| pair.split_once('='))
        .collect();
    let header_map: HashMap<&str, &str> = headers_env
        .split(',')
        .filter_map(|pair| pair.split_once('='))
        .collect();
    let body = log_request_with_resources(vec![log_resource_json(
        &[
            ("tracepatrol.project", attrs["tracepatrol.project"]),
            ("tracepatrol.repository", attrs["tracepatrol.repository"]),
        ],
        vec![json!({"timeUnixNano":"1000","severityNumber":9})],
    )]);
    let headers = [
        ("X-Tracepatrol-Project", header_map["X-Tracepatrol-Project"]),
        (
            "X-Tracepatrol-Repository",
            header_map["X-Tracepatrol-Repository"],
        ),
    ];
    let reply = post(&running, "/v1/logs", "application/json", &body, &headers).await;
    assert_eq!(reply.status, 200);
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].event.project, "patrolworks");
    assert_eq!(rows[0].event.repository, "patrol");
}

fn trace_proto_body(spans: Vec<Span>) -> Vec<u8> {
    ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: Some(resource(Some("patrolworks"), Some("tracepatrol"))),
            scope_spans: vec![ScopeSpans {
                scope: Some(InstrumentationScope {
                    name: "synthetic".into(),
                    ..Default::default()
                }),
                spans,
                ..Default::default()
            }],
            ..Default::default()
        }],
    }
    .encode_to_vec()
}

fn span_proto(trace_byte: u8, span_byte: u8, start: u64, end: u64, code: i32) -> Span {
    Span {
        trace_id: vec![trace_byte; 16],
        span_id: vec![span_byte; 8],
        name: "safe-name".into(),
        start_time_unix_nano: start,
        end_time_unix_nano: end,
        status: Some(Status {
            code,
            message: "status message must be dropped".into(),
        }),
        ..Default::default()
    }
}

#[tokio::test]
async fn traces_protobuf_normalization_links_events_and_partial_rejections() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let canary = random_canary("tracebody");
    let mut span = span_proto(0x11, 0x22, 1_000_000_000, 1_500_000_000, 1);
    span.attributes = vec![
        kv("tool.name", "safe-tool"),
        kv("token", &canary),
        kv("unknown.attr", &canary),
    ];
    span.events = vec![span::Event {
        time_unix_nano: 1_200_000_000,
        name: "event-must-drop".into(),
        attributes: vec![kv("tool.name", &canary)],
        ..Default::default()
    }];
    span.links = vec![span::Link {
        trace_id: vec![0x33; 16],
        span_id: vec![0x44; 8],
        attributes: vec![kv("token", &canary)],
        ..Default::default()
    }];
    let zero_span = span_proto(0x55, 0x66, 500, 500, 2);
    let mut bad_duration = span_proto(0x77, 0x88, 100, 50, 0);
    bad_duration.name = "bad-duration".into();
    let mut bad_trace = span_proto(0x11, 0x99, 10, 20, 0);
    bad_trace.trace_id = vec![0x11; 4];
    let bad_status = span_proto(0x11, 0xaa, 10, 20, 3);
    let body = trace_proto_body(vec![
        span,
        zero_span,
        bad_duration.clone(),
        bad_trace,
        bad_status,
    ]);
    let reply = post(&running, "/v1/traces", "application/x-protobuf", &body, &[]).await;
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    let response = ExportTraceServiceResponse::decode(reply.body.as_slice()).unwrap();
    assert_eq!(response.partial_success.unwrap().rejected_spans, 3);
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 2);
    let first = &rows[0].event;
    assert_eq!(first.duration_ms, Some(500));
    assert_eq!(
        first.trace_id.as_deref(),
        Some("11111111111111111111111111111111")
    );
    assert_eq!(first.span_id.as_deref(), Some("2222222222222222"));
    assert_eq!(first.status.map(|s| s.as_str()), Some("ok"));
    assert!(first.links.len() == 1);
    assert!(serde_json::to_string(&first.attributes)
        .unwrap()
        .contains("safe-tool"));
    let second = &rows[1].event;
    assert_eq!(second.duration_ms, Some(0));
    assert_eq!(second.status.map(|s| s.as_str()), Some("error"));
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).unwrap();
    let canary_obj = Canary::new("otlp-trace", canary.clone().into_bytes(), &key);
    scan_state_dir(
        "otlp-trace-state",
        &running.state,
        std::slice::from_ref(&canary_obj),
    );
    // All spans invalid -> 400 zero.
    let bad_only = trace_proto_body(vec![bad_duration]);
    let bad_reply = post(
        &running,
        "/v1/traces",
        "application/x-protobuf",
        &bad_only,
        &[],
    )
    .await;
    assert_eq!(bad_reply.status, 400);
    assert_eq!(query_rows(&running.state).len(), 2);
    // JSON span accepts hex IDs, unknown wire fields ignored.
    let json_span = serde_json::to_vec(&json!({
        "resourceSpans": [{
            "resource": {"attributes": [
                {"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},
                {"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}}
            ]},
            "scopeSpans": [{"spans": [{
                "traceId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "spanId": "bbbbbbbbbbbbbbbb",
                "name": "safe-name",
                "startTimeUnixNano": "1000",
                "endTimeUnixNano": "1000",
                "status": {"code": 1},
                "unknownWireField": {"ignored": true}
            }]}]
        }]
    }))
    .unwrap();
    let json_reply = post(&running, "/v1/traces", "application/json", &json_span, &[]).await;
    assert_eq!(json_reply.status, 200);
    assert_eq!(query_rows(&running.state).len(), 3);
}

#[tokio::test]
async fn errors_use_same_media_type_and_are_sanitized() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let canary = random_canary("errorcanary");
    let malformed_json = format!("{{\"resourceLogs\": [{{\"bad\": \"{canary}\"}}");
    let reply = post(
        &running,
        "/v1/logs",
        "application/json",
        malformed_json.as_bytes(),
        &[],
    )
    .await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.content_type(), "application/json");
    let json_error = reply.json();
    assert_eq!(json_error["code"], 3);
    assert!(!String::from_utf8_lossy(&reply.body).contains(&canary));

    let proto_reply = post(
        &running,
        "/v1/logs",
        "application/x-protobuf",
        &[0xff, 0xff, 0xff],
        &[],
    )
    .await;
    assert_eq!(proto_reply.status, 400);
    assert_eq!(proto_reply.content_type(), "application/x-protobuf");
    let proto_status = RpcStatus::decode(proto_reply.body.as_slice()).unwrap();
    assert_eq!(proto_status.code, 3);
    assert!(!proto_status.message.contains(&canary));

    let unauthorized = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/logs",
            None,
            Some("application/x-protobuf"),
            None,
            &[],
            &[],
        ),
    )
    .await;
    assert_eq!(unauthorized.status, 401);
    assert_eq!(unauthorized.content_type(), "application/x-protobuf");
    let status = RpcStatus::decode(unauthorized.body.as_slice()).unwrap();
    assert_eq!(status.code, 16);

    let unsupported = post(&running, "/v1/logs", "text/plain", b"not-otlp", &[]).await;
    assert_eq!(unsupported.status, 415);
    assert_eq!(unsupported.content_type(), "application/json");
    let unknown = post(&running, "/nope", "application/json", b"{}", &[]).await;
    assert_eq!(unknown.status, 404);
    let wrong_method = send_raw(
        running.addr,
        make_request(
            running.addr,
            "GET",
            "/v1/logs",
            Some(TOKEN),
            None,
            None,
            &[],
            &[],
        ),
    )
    .await;
    assert_eq!(wrong_method.status, 405);
}

#[tokio::test]
async fn limits_records_attrs_string_depth_wire_headers_and_invalid_frames() {
    let mut limits = DEFAULT_LIMITS;
    limits.max_records = 1;
    limits.max_attrs = 2;
    limits.max_string_bytes = 32;
    limits.max_depth = 2;
    limits.max_wire_bytes = 2048;
    limits.max_header_bytes = 160;
    limits.max_uncompressed_bytes = 64;
    let running = Running::start(limits, None).await;
    let record = json!({"timeUnixNano":"1000","severityNumber":9});
    // Two records > max_records=1.
    let two = log_request_with_resources(vec![log_resource_json(
        &[],
        vec![record.clone(), record.clone()],
    )]);
    assert_eq!(
        post(&running, "/v1/logs", "application/json", &two, &[])
            .await
            .status,
        400
    );
    // 3 record attrs > max_attrs=2 (resource has 2 attrs which is allowed).
    let many_attrs = log_request_with_resources(vec![log_resource_json(
        &[
            ("tracepatrol.project", "patrolworks"),
            ("tracepatrol.repository", "tracepatrol"),
        ],
        vec![
            json!({"timeUnixNano":"1000","severityNumber":9,"attributes":[
                {"key":"tool.name","value":{"stringValue":"safe-tool"}},
                {"key":"http.route","value":{"stringValue":"safe-route"}},
                {"key":"unknown","value":{"stringValue":"x"}}
            ]}),
        ],
    )]);
    assert_eq!(
        post(&running, "/v1/logs", "application/json", &many_attrs, &[])
            .await
            .status,
        400
    );
    // string > max_string_bytes=16.
    let long_string = log_request_with_resources(vec![log_resource_json(
        &[
            ("tracepatrol.project", "patrolworks"),
            ("tracepatrol.repository", "tracepatrol"),
        ],
        vec![
            json!({"timeUnixNano":"1000","severityNumber":9,"eventName":"this-is-a-way-too-long-string-for-limit"}),
        ],
    )]);
    assert_eq!(
        post(&running, "/v1/logs", "application/json", &long_string, &[])
            .await
            .status,
        400
    );
    // depth > max_depth=2 (nested arrayValue depth 3).
    let deep = log_request_with_resources(vec![log_resource_json(
        &[
            ("tracepatrol.project", "patrolworks"),
            ("tracepatrol.repository", "tracepatrol"),
        ],
        vec![
            json!({"timeUnixNano":"1000","severityNumber":9,"attributes":[
                {"key":"tool.name","value":{"arrayValue":{"values":[
                    {"arrayValue":{"values":[{"stringValue":"safe-tool"}]}}
                ]}}}
            ]}),
        ],
    )]);
    assert_eq!(
        post(&running, "/v1/logs", "application/json", &deep, &[])
            .await
            .status,
        400
    );
    // Wire > max_wire_bytes=2048 (rejected before reading/decoding).
    let huge = vec![b' '; 3000];
    let reply = post(&running, "/v1/logs", "application/json", &huge, &[]).await;
    assert_eq!(reply.status, 413);
    // Header limit -> 431.
    let long_header = "x".repeat(200);
    let raw = make_request(
        running.addr,
        "POST",
        "/v1/logs",
        Some(TOKEN),
        Some("application/json"),
        None,
        &[("X-Long", &long_header)],
        &record.to_string().into_bytes(),
    );
    let reply = send_raw(running.addr, raw).await;
    assert_eq!(reply.status, 431);
    assert_eq!(query_rows(&running.state).len(), 0);

    // Header/CL/TE ambiguity and bad chunked framing.
    let ambiguous = format!(
        "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{{}}",
        running.addr.port()
    );
    assert_eq!(
        send_raw(running.addr, ambiguous.into_bytes()).await.status,
        400
    );
    let bad_te = format!(
        "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nTransfer-Encoding: gzip\r\nConnection: close\r\n\r\n",
        running.addr.port()
    );
    assert_eq!(
        send_raw(running.addr, bad_te.into_bytes()).await.status,
        400
    );
    let malformed_chunk = format!(
        "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nZZ\r\nbad\r\n0\r\n\r\n",
        running.addr.port()
    );
    let chunk_reply = send_raw(running.addr, malformed_chunk.into_bytes()).await;
    assert!(
        chunk_reply.status == 400,
        "malformed chunk status {}",
        chunk_reply.status
    );
}

#[tokio::test]
async fn pre_auth_queue_limit_budget_and_deadline_are_bounded() {
    // Queue limit: 1 active + 1 queued; third protobuf request gets 429 Status protobuf
    // before auth/body and keeps the request media type.
    let mut limits = DEFAULT_LIMITS;
    limits.max_active = 1;
    limits.max_queued = 1;
    let queue_server = Running::start(limits, None).await;
    let mut first = TcpStream::connect(queue_server.addr).await.unwrap();
    let first_head = format!(
        "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n",
        queue_server.addr.port()
    );
    first.write_all(first_head.as_bytes()).await.unwrap();
    first.write_all(b"          ").await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let mut second = TcpStream::connect(queue_server.addr).await.unwrap();
    let second_head = format!(
        "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        queue_server.addr.port()
    );
    second.write_all(second_head.as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let third = make_request(
        queue_server.addr,
        "POST",
        "/v1/logs",
        None,
        Some("application/x-protobuf"),
        None,
        &[],
        b"",
    );
    let third_reply = send_raw(queue_server.addr, third).await;
    assert_eq!(third_reply.status, 429);
    assert_eq!(
        third_reply.headers.get("retry-after").map(String::as_str),
        Some("1")
    );
    assert_eq!(third_reply.content_type(), "application/x-protobuf");
    let queue_status = RpcStatus::decode(third_reply.body.as_slice()).unwrap();
    assert_eq!(queue_status.code, 8);
    drop(first);
    drop(second);

    // Global byte budget lower than content-length -> 503 Retry-After before body read,
    // with protobuf requests receiving a protobuf Status (same media type).
    let mut budget_limits = DEFAULT_LIMITS;
    budget_limits.global_budget_bytes = 10;
    let budget_server = Running::start(budget_limits, None).await;
    let reply = post(
        &budget_server,
        "/v1/logs",
        "application/json",
        &[b' '; 20],
        &[],
    )
    .await;
    assert_eq!(reply.status, 503);
    assert_eq!(
        reply.headers.get("retry-after").map(String::as_str),
        Some("1")
    );
    let proto_budget = post(
        &budget_server,
        "/v1/logs",
        "application/x-protobuf",
        &[b' '; 20],
        &[],
    )
    .await;
    assert_eq!(proto_budget.status, 503);
    assert_eq!(proto_budget.content_type(), "application/x-protobuf");
    let budget_status = RpcStatus::decode(proto_budget.body.as_slice()).unwrap();
    assert_eq!(budget_status.code, 14);

    // Slow body upload past deadline -> bounded 503, zero effect, slot/budget released so a
    // concurrent/later valid request on the same server succeeds.
    let mut deadline_limits = DEFAULT_LIMITS;
    deadline_limits.deadline_ms = 250;
    deadline_limits.max_active = 1;
    deadline_limits.max_queued = 4;
    let deadline_server = Running::start(deadline_limits, None).await;
    let body = log_json(&[json!({"timeUnixNano":"1000","severityNumber":9})]);
    let mut slow = TcpStream::connect(deadline_server.addr).await.unwrap();
    let head = format!(
        "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        deadline_server.addr.port(),
        body.len()
    );
    slow.write_all(head.as_bytes()).await.unwrap();
    slow.write_all(&body[..1]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let addr = deadline_server.addr;
    let valid_raw = make_request(
        addr,
        "POST",
        "/v1/logs",
        Some(TOKEN),
        Some("application/json"),
        None,
        &[],
        &body,
    );
    let valid_task = tokio::spawn(async move { send_raw(addr, valid_raw).await });
    let valid_reply = tokio::time::timeout(Duration::from_secs(3), valid_task)
        .await
        .expect("valid request timed out behind slow sender")
        .unwrap();
    assert_eq!(
        valid_reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&valid_reply.body)
    );
    assert_eq!(query_rows(&deadline_server.state).len(), 1);
    let mut slow_reply = Vec::new();
    let slow_result =
        tokio::time::timeout(Duration::from_secs(2), slow.read_to_end(&mut slow_reply))
            .await
            .expect("slow body connection must close bounded by deadline");
    assert!(slow_result.is_ok());
    if !slow_reply.is_empty() {
        let head_text = String::from_utf8_lossy(&slow_reply);
        assert!(
            head_text.starts_with("HTTP/1.1 503") || head_text.starts_with("HTTP/1.1 408"),
            "unexpected slow response: {}",
            &head_text[..head_text.len().min(80)]
        );
        assert!(head_text.to_ascii_lowercase().contains("retry-after: 1"));
    }
}

#[test]
fn deadline_before_commit_rolls_back_and_commit_returns_ok() {
    use std::time::Instant;
    use tracepatrol::config::AllowConfig;
    use tracepatrol::store::Writer;
    use tracepatrol::trace1::{normalize_json_line, IngestMode};
    let dir = TestDir::new("deadline-store");
    let state = dir.state_dir();
    create_state_dir(&state);
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    let line = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1}"#;
    let event = normalize_json_line(
        line.as_bytes(),
        &config,
        IngestMode::Common,
        Some(("patrolworks", "tracepatrol")),
    )
    .unwrap();
    let mut writer = Writer::open(&state).unwrap();
    let expired = Instant::now() - Duration::from_secs(1);
    assert!(matches!(
        writer.ingest_batch_with_deadline(std::slice::from_ref(&event), Some(expired)),
        Err(tracepatrol::error::TraceError::Timeout)
    ));
    assert_eq!(writer.meta().unwrap().next_seq, 1);
    let rows_before = Reader::open(&state)
        .unwrap()
        .query(0, None, &Filters::default(), 10, None)
        .unwrap();
    assert!(rows_before.is_empty());
    let future = Instant::now() + Duration::from_secs(5);
    let summary = writer
        .ingest_batch_with_deadline(std::slice::from_ref(&event), Some(future))
        .unwrap();
    assert_eq!(summary.accepted, 1);
    assert_eq!(writer.meta().unwrap().next_seq, 2);
}

#[test]
fn source_uses_constant_time_compare_and_zeroize() {
    let source = include_str!("../src/otlp/server.rs");
    assert!(source.contains(".ct_eq("));
    assert!(source.contains("Zeroizing"));
    assert!(source.contains("zeroize"));
    assert!(source.contains("let raw = Zeroizing::new"));
    assert!(source.contains("random.zeroize()"));
    assert!(!source.contains("println!(\"{:?}\""));
}

#[tokio::test]
async fn wal_budget_with_stalled_reader_returns_503_and_resumes_after_release() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let body = log_json(&[json!({"timeUnixNano":"1000","severityNumber":9})]);
    let reply = post(&running, "/v1/logs", "application/json", &body, &[]).await;
    assert_eq!(reply.status, 200);
    assert_eq!(query_rows(&running.state).len(), 1);

    // Pin a WAL read snapshot with a separate connection.
    let pinned = rusqlite::Connection::open(running.state.join("trace.db")).unwrap();
    pinned.execute_batch("BEGIN").unwrap();
    let mut stmt = pinned.prepare("SELECT seq FROM events LIMIT 1").unwrap();
    let mut rows = stmt.query([]).unwrap();
    assert!(rows.next().unwrap().is_some());

    // Grow the WAL past the 64 MiB hard budget with a raw large row while the reader is stalled.
    let raw = rusqlite::Connection::open(running.state.join("trace.db")).unwrap();
    let big = "x".repeat(70_000_000);
    raw.execute(
        "INSERT INTO events (seq, project, repository, kind, event_time, observed_at, ingress_hash, ingress_json) VALUES (1000000, 'patrolworks', 'tracepatrol', 'log', 1, 1, 'rawbig', ?1)",
        rusqlite::params![big],
    )
    .unwrap();
    drop(big);
    let wal_len = std::fs::symlink_metadata(running.state.join("trace.db-wal"))
        .unwrap()
        .len();
    assert!(wal_len >= 64 * 1024 * 1024, "wal size {wal_len}");

    let mut count_stmt = raw
        .prepare("SELECT COUNT(*) FROM events WHERE seq < 1000000")
        .unwrap();
    let count_before: i64 = count_stmt.query_row([], |row| row.get(0)).unwrap();
    drop(count_stmt);

    let blocked = post(&running, "/v1/logs", "application/json", &body, &[]).await;
    assert_eq!(blocked.status, 503);
    assert_eq!(
        blocked.headers.get("retry-after").map(String::as_str),
        Some("1")
    );
    {
        let mut count_stmt = raw
            .prepare("SELECT COUNT(*) FROM events WHERE seq < 1000000")
            .unwrap();
        let count_after_block: i64 = count_stmt.query_row([], |row| row.get(0)).unwrap();
        assert_eq!(count_after_block, count_before);
    }
    drop(raw);

    // Release the stalled reader; the next request checkpoints and writes resume.
    drop(rows);
    drop(stmt);
    pinned.execute_batch("ROLLBACK").unwrap();
    drop(pinned);
    let resumed = post(&running, "/v1/logs", "application/json", &body, &[]).await;
    assert_eq!(
        resumed.status,
        200,
        "{}",
        String::from_utf8_lossy(&resumed.body)
    );
    let raw2 = rusqlite::Connection::open(running.state.join("trace.db")).unwrap();
    let count_after_resume: i64 = raw2
        .query_row(
            "SELECT COUNT(*) FROM events WHERE seq < 1000000",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count_after_resume, count_before + 1);
}

#[tokio::test]
async fn logs_protobuf_partial_success_empty_request_and_all_rejected() {
    use tracepatrol::otlp::generated::opentelemetry::proto::collector::logs::v1::{
        ExportLogsServiceRequest, ExportLogsServiceResponse,
    };
    use tracepatrol::otlp::generated::opentelemetry::proto::logs::v1::{
        LogRecord, ResourceLogs, ScopeLogs,
    };
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let proto_body = |records: Vec<LogRecord>| {
        ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                resource: Some(resource(Some("patrolworks"), Some("tracepatrol"))),
                scope_logs: vec![ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "synthetic".into(),
                        ..Default::default()
                    }),
                    log_records: records,
                    ..Default::default()
                }],
                ..Default::default()
            }],
        }
        .encode_to_vec()
    };
    let valid = LogRecord {
        time_unix_nano: 1000,
        severity_number: 9,
        event_name: "safe-name".into(),
        attributes: vec![kv("tool.name", "safe-tool")],
        ..Default::default()
    };
    let invalid = LogRecord {
        time_unix_nano: 2000,
        severity_number: 99,
        ..Default::default()
    };
    let body = proto_body(vec![valid.clone(), invalid.clone()]);
    let reply = post(&running, "/v1/logs", "application/x-protobuf", &body, &[]).await;
    assert_eq!(reply.status, 200);
    let response = ExportLogsServiceResponse::decode(reply.body.as_slice()).unwrap();
    assert_eq!(response.partial_success.unwrap().rejected_log_records, 1);
    assert_eq!(query_rows(&running.state).len(), 1);

    // JSON partial logs response uses official lowerCamelCase field and decimal string count.
    let json_body = log_json(&[
        json!({"timeUnixNano":"3000","severityNumber":9}),
        json!({"timeUnixNano":"4000","severityNumber":99}),
    ]);
    let json_reply = post(&running, "/v1/logs", "application/json", &json_body, &[]).await;
    assert_eq!(json_reply.status, 200);
    assert_eq!(
        json_reply.json()["partialSuccess"]["rejectedLogRecords"],
        "1"
    );
    assert_eq!(query_rows(&running.state).len(), 2);

    let all_bad = proto_body(vec![invalid]);
    let bad_reply = post(
        &running,
        "/v1/logs",
        "application/x-protobuf",
        &all_bad,
        &[],
    )
    .await;
    assert_eq!(bad_reply.status, 400);
    assert_eq!(query_rows(&running.state).len(), 2);

    // Empty protobuf request is valid and returns an empty protobuf response.
    let empty_reply = post(&running, "/v1/traces", "application/x-protobuf", &[], &[]).await;
    assert_eq!(empty_reply.status, 200);
    assert_eq!(empty_reply.content_type(), "application/x-protobuf");
    assert!(empty_reply.body.is_empty());
}

#[test]
fn limits_above_hard_defaults_are_rejected() {
    assert!(DEFAULT_LIMITS.validate_lowered().is_ok());
    let mut above = vec![];
    let mut l = DEFAULT_LIMITS;
    l.max_header_bytes += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_wire_bytes += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_uncompressed_bytes += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_active += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_queued += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_connections += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.global_budget_bytes += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.deadline_ms += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_records += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_attrs += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_string_bytes += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_depth += 1;
    above.push(l);
    let mut l = DEFAULT_LIMITS;
    l.max_response_bytes += 1;
    above.push(l);
    for limits in above {
        assert!(matches!(
            limits.validate_lowered(),
            Err(tracepatrol::error::TraceError::InvalidConfig(_))
        ));
    }
    let dir = TestDir::new("limits-cli");
    let state = dir.state_dir();
    assert!(
        run_bin(&["token", "--state-dir", state.to_str().unwrap()], b"")
            .status
            .success()
    );
    let out = run_bin(
        &[
            "serve",
            "--state-dir",
            state.to_str().unwrap(),
            "--max-wire-bytes",
            "999999999",
        ],
        b"",
    );
    assert_eq!(error_code(&out), "invalid_config");
}

#[test]
fn deadline_expires_during_transaction_before_commit_rolls_back() {
    use std::time::Instant;
    use tracepatrol::config::AllowConfig;
    use tracepatrol::store::Writer;
    use tracepatrol::trace1::{normalize_json_line, IngestMode};
    let dir = TestDir::new("deadline-precommit");
    let state = dir.state_dir();
    create_state_dir(&state);
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    let mut events = Vec::new();
    for index in 0..6000u64 {
        let line = format!(
            r#"{{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":{},"id":"{:08x}"}}"#,
            1000 + index,
            index + 1
        );
        events.push(
            normalize_json_line(
                line.as_bytes(),
                &config,
                IngestMode::Common,
                Some(("patrolworks", "tracepatrol")),
            )
            .unwrap(),
        );
    }
    let mut writer = Writer::open(&state).unwrap();
    let deadline = Instant::now() + Duration::from_millis(1);
    let result = writer.ingest_batch_with_deadline(&events, Some(deadline));
    assert!(
        matches!(result, Err(tracepatrol::error::TraceError::Timeout)),
        "deadline before commit must roll back with Timeout, got {result:?}"
    );
    assert_eq!(writer.meta().unwrap().next_seq, 1);
    let rows = Reader::open(&state)
        .unwrap()
        .query(0, None, &Filters::default(), 10, None)
        .unwrap();
    assert!(
        rows.is_empty(),
        "rolled back transaction must leave zero rows"
    );
}

#[tokio::test]
async fn response_limit_is_checked_before_commit_without_duplicates_on_retry() {
    let mut limits = DEFAULT_LIMITS;
    limits.max_response_bytes = 4;
    let running = Running::start(limits, None).await;
    let trace_request = |spans: Vec<Value>| {
        serde_json::to_vec(&json!({
            "resourceSpans": [{
                "resource": {"attributes": [
                    {"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},
                    {"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}}
                ]},
                "scopeSpans": [{"spans": spans}]
            }]
        }))
        .unwrap()
    };
    let valid_span = json!({
        "traceId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "spanId":"bbbbbbbbbbbbbbbb",
        "name":"safe-name",
        "startTimeUnixNano":"1000",
        "endTimeUnixNano":"1000",
        "status":{"code":1}
    });
    let invalid_span = json!({
        "traceId":"cccccccccccccccccccccccccccccccc",
        "spanId":"dddddddddddddddd",
        "startTimeUnixNano":"2000",
        "endTimeUnixNano":"1000"
    });
    let partial = trace_request(vec![valid_span.clone(), invalid_span.clone()]);
    // Partial JSON response > 4 bytes: must fail BEFORE commit with zero rows.
    let reply = post(&running, "/v1/traces", "application/json", &partial, &[]).await;
    assert_eq!(reply.status, 503);
    assert_eq!(
        reply.headers.get("retry-after").map(String::as_str),
        Some("1")
    );
    assert_eq!(query_rows(&running.state).len(), 0);
    // Retrying the over-limit request still has zero effect (no duplicate/partial write).
    let retry = post(&running, "/v1/traces", "application/json", &partial, &[]).await;
    assert_eq!(retry.status, 503);
    assert_eq!(query_rows(&running.state).len(), 0);
    // A response that fits (empty JSON "{}" = 2 bytes) commits once; replay deduplicates span.
    let valid_only = trace_request(vec![valid_span.clone()]);
    let first = post(&running, "/v1/traces", "application/json", &valid_only, &[]).await;
    assert_eq!(first.status, 200);
    assert_eq!(first.json(), json!({}));
    assert_eq!(query_rows(&running.state).len(), 1);
    let replay = post(&running, "/v1/traces", "application/json", &valid_only, &[]).await;
    assert_eq!(replay.status, 200);
    assert_eq!(query_rows(&running.state).len(), 1);
}

#[tokio::test]
async fn storage_conflict_rolls_back_whole_otlp_request_and_documents_behavior() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let first = trace_proto_body(vec![span_proto(0x11, 0x22, 1_000_000, 2_000_000, 1)]);
    let reply = post(
        &running,
        "/v1/traces",
        "application/x-protobuf",
        &first,
        &[],
    )
    .await;
    assert_eq!(reply.status, 200);
    assert_eq!(query_rows(&running.state).len(), 1);
    // Same span identity with divergent duration conflicts in storage. A batch containing
    // that conflict plus a valid new span fails the whole request (400) with zero persistence.
    let mixed = trace_proto_body(vec![
        span_proto(0x33, 0x44, 1_000_000, 2_000_000, 1),
        span_proto(0x11, 0x22, 1_000_000, 3_000_000, 1),
    ]);
    let conflict = post(
        &running,
        "/v1/traces",
        "application/x-protobuf",
        &mixed,
        &[],
    )
    .await;
    assert_eq!(conflict.status, 400);
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].event.span_id.as_deref(), Some("2222222222222222"));
}

#[tokio::test]
async fn idle_connections_are_capped_new_connections_rejected_and_receiver_survives() {
    let mut limits = DEFAULT_LIMITS;
    limits.max_connections = 8;
    let running = Running::start(limits, None).await;
    let mut idle = Vec::new();
    for _ in 0..32 {
        if let Ok(Ok(stream)) =
            tokio::time::timeout(Duration::from_secs(1), TcpStream::connect(running.addr)).await
        {
            idle.push(stream);
        }
    }
    assert!(idle.len() >= 9, "expected flood connections to connect");
    // New connections beyond the cap are closed/refused bounded (no task/resource explosion).
    let late = idle.last_mut().unwrap();
    let mut buf = [0u8; 1];
    let late_read = tokio::time::timeout(Duration::from_secs(1), late.read(&mut buf))
        .await
        .expect("late connection beyond cap was not closed bounded");
    assert!(
        matches!(late_read, Ok(0) | Err(_)),
        "late read: {late_read:?}"
    );
    // A fresh health request while all 8 slots are occupied is bounded-refused, not hung.
    let health = format!(
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        running.addr.port()
    );
    let probe_result = tokio::time::timeout(Duration::from_secs(1), async {
        let mut probe = TcpStream::connect(running.addr).await?;
        let _ = probe.write_all(health.as_bytes()).await;
        let mut buf = [0u8; 128];
        let read = probe.read(&mut buf).await?;
        Ok::<usize, std::io::Error>(read)
    })
    .await
    .expect("bounded refusal probe timed out");
    assert!(
        probe_result.is_err() || probe_result.as_ref().is_ok_and(|read| *read < 12),
        "new connection should be closed/refused, not served health 200"
    );
    // Closing the idle flood releases slots; receiver stays alive and serves valid traffic.
    drop(idle);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let reply = send_raw(running.addr, health.into_bytes()).await;
    assert_eq!(reply.status, 200);
    let body = log_json(&[json!({"timeUnixNano":"1000","severityNumber":9})]);
    let reply = post(&running, "/v1/logs", "application/json", &body, &[]).await;
    assert_eq!(reply.status, 200);
    assert_eq!(query_rows(&running.state).len(), 1);
}

#[tokio::test]
async fn keepalive_authenticated_connection_survives_many_short_connections() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let body = log_json(&[json!({"timeUnixNano":"1000","severityNumber":9})]);
    let mut keepalive = TcpStream::connect(running.addr).await.unwrap();
    let first = make_keepalive_request(
        running.addr,
        "/v1/logs",
        Some(TOKEN),
        Some("application/json"),
        &body,
    );
    keepalive.write_all(&first).await.unwrap();
    let first_reply = tokio::time::timeout(Duration::from_secs(2), read_reply(&mut keepalive))
        .await
        .expect("first keepalive response timed out");
    assert_eq!(first_reply.status, 200);
    // 70 short /healthz connections (> cap 64) must all succeed and must not evict keepalive.
    for _ in 0..70 {
        let raw = make_request(running.addr, "GET", "/healthz", None, None, None, &[], b"");
        let reply = send_raw(running.addr, raw).await;
        assert_eq!(reply.status, 200);
    }
    let second = make_keepalive_request(
        running.addr,
        "/v1/logs",
        Some(TOKEN),
        Some("application/json"),
        &body,
    );
    keepalive
        .write_all(&second)
        .await
        .expect("keepalive connection was evicted/closed by short-connection flood");
    let second_reply = tokio::time::timeout(Duration::from_secs(2), read_reply(&mut keepalive))
        .await
        .expect("second keepalive response timed out");
    assert_eq!(second_reply.status, 200);
    assert_eq!(query_rows(&running.state).len(), 2);
}

#[tokio::test]
async fn idle_connection_flood_does_not_abort_inflight_authenticated_request() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let body = log_json(&[json!({"timeUnixNano":"1000","severityNumber":9})]);
    let mut legit = TcpStream::connect(running.addr).await.unwrap();
    let head = format!(
        "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        running.addr.port(),
        body.len()
    );
    legit.write_all(head.as_bytes()).await.unwrap();
    legit.write_all(&body[..1]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(40)).await;
    let mut flood = Vec::new();
    for _ in 0..70 {
        if let Ok(Ok(stream)) =
            tokio::time::timeout(Duration::from_millis(500), TcpStream::connect(running.addr)).await
        {
            flood.push(stream);
        }
    }
    assert!(!flood.is_empty());
    legit.write_all(&body[1..]).await.unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(3), read_reply(&mut legit))
        .await
        .expect("in-flight authenticated request was aborted by idle flood");
    assert_eq!(reply.status, 200);
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 1);
    drop(flood);
}

#[tokio::test]
async fn header_timeout_closes_slow_header_connection_and_keeps_serving() {
    let mut limits = DEFAULT_LIMITS;
    limits.deadline_ms = 200;
    let running = Running::start(limits, None).await;
    let mut slow = TcpStream::connect(running.addr).await.unwrap();
    let partial = format!(
        "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n",
        running.addr.port()
    );
    slow.write_all(partial.as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    let body = log_json(&[json!({"timeUnixNano":"1000","severityNumber":9})]);
    let valid = post(&running, "/v1/logs", "application/json", &body, &[]).await;
    assert_eq!(valid.status, 200);
    let mut slow_data = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(2), slow.read_to_end(&mut slow_data))
        .await
        .expect("slow header connection must be closed by header timeout");
    assert!(read.is_ok());
    assert!(
        slow_data.is_empty()
            || String::from_utf8_lossy(&slow_data).starts_with("HTTP/1.1 408")
            || String::from_utf8_lossy(&slow_data).starts_with("HTTP/1.1 400"),
        "unexpected slow header response"
    );
    let health = format!(
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        running.addr.port()
    );
    assert_eq!(
        send_raw(running.addr, health.into_bytes()).await.status,
        200
    );
}

struct ChildServer {
    child: Option<Child>,
}

impl ChildServer {
    fn alive(&mut self) -> bool {
        self.child
            .as_mut()
            .map(|child| child.try_wait().ok().flatten().is_none())
            .unwrap_or(false)
    }
}

impl Drop for ChildServer {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[tokio::test]
async fn accept_emfile_with_low_rlimit_survives_and_recovers() {
    let dir = TestDir::new("emfile-child");
    let state = dir.state_dir();
    create_state_dir(&state);
    write_0600(&state.join("auth.token"), TOKEN.as_bytes());
    let binary = env!("CARGO_BIN_EXE_tracepatrol");
    let script = format!(
        "ulimit -n 32; exec '{}' serve --state-dir '{}' --bind 127.0.0.1 --port 0 --allow-pair patrolworks:tracepatrol --max-connections 64",
        binary,
        state.display()
    );
    let mut child = Command::new("sh")
        .arg("-c")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut guard = ChildServer { child: Some(child) };
    let (line_tx, line_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let mut reader = BufReader::new(stdout);
        let _ = reader.read_line(&mut line);
        let _ = line_tx.send(line);
    });
    let line = line_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("server did not print listening line");
    let parsed: Value = serde_json::from_str(line.trim()).expect("listening json");
    let addr: std::net::SocketAddr = parsed["listening"].as_str().unwrap().parse().unwrap();
    let port = addr.port();

    // Exhaust the low fd limit with idle connections: accept() must hit EMFILE and the child
    // must stay alive in its backoff loop (no process exit, no panic).
    let mut flood = Vec::new();
    for _ in 0..90 {
        if let Ok(Ok(stream)) =
            tokio::time::timeout(Duration::from_millis(250), TcpStream::connect(addr)).await
        {
            flood.push(stream);
        }
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(guard.alive(), "server exited on accept EMFILE");

    // Release the fd pressure; the receiver must recover and serve health.
    drop(flood);
    let raw =
        format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    let mut recovered = false;
    for _ in 0..20 {
        if let Ok(reply) = tokio::time::timeout(
            Duration::from_millis(500),
            send_raw(addr, raw.clone().into_bytes()),
        )
        .await
        {
            if reply.status == 200 {
                recovered = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(recovered, "server did not recover after EMFILE flood");
    assert!(guard.alive(), "server exited after EMFILE recovery");
}

// ---- R6.2.1: typed correlation extension, /v1/trace, emit ----

fn trace_log_event(id: Option<&str>, time: u64, extra: Value) -> Value {
    let mut event = json!({
        "schema": "trace/1",
        "project": "patrolworks",
        "repository": "tracepatrol",
        "kind": "log",
        "event_time": time
    });
    if let Some(id) = id {
        event["id"] = Value::String(id.to_string());
    }
    if let Value::Object(extra) = extra {
        for (key, value) in extra {
            event[key] = value;
        }
    }
    event
}

fn ndjson_body(events: &[Value]) -> Vec<u8> {
    let mut text = String::new();
    for event in events {
        text.push_str(&tracepatrol::canonical::canonical_json(event).unwrap());
        text.push('\n');
    }
    text.into_bytes()
}

async fn trace_post(running: &Running, events: &[Value], headers: &[(&str, &str)]) -> Reply {
    post(
        running,
        "/v1/trace",
        "application/x-ndjson",
        &ndjson_body(events),
        headers,
    )
    .await
}

#[test]
fn typed_correlation_attrs_ranges_enums_drop_and_metric_name_rejection() {
    use tracepatrol::config::AllowConfig;
    use tracepatrol::trace1::{normalize_json_line, IngestMode};
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    config
        .allowed_names
        .insert("claude_code.token.usage".to_string());
    config.allowed_names.insert("safe-tool".to_string());
    let pair = Some(("patrolworks", "tracepatrol"));
    let run = "0123456789abcdef0123456789abcdef";
    let valid = json!({
        "schema":"trace/1","project":"patrolworks","repository":"tracepatrol",
        "kind":"log","event_time":1,
        "attributes":{
            "tracepatrol.card": 1,
            "tracepatrol.issue": 9223372036854775807u64,
            "tracepatrol.pr": 42,
            "tracepatrol.step":"dispatch",
            "tracepatrol.run_id": run,
            "tracepatrol.token.type":"cache_creation",
            "tracepatrol.terminal":"missing-allow",
            "tracepatrol.session_id":"raw-session"
        }
    });
    let event = normalize_json_line(
        valid.to_string().as_bytes(),
        &config,
        IngestMode::Common,
        pair,
    )
    .unwrap();
    let canonical = event.canonical_ingress_json().unwrap();
    for needle in [
        r#""tracepatrol.card":1"#,
        r#""tracepatrol.issue":9223372036854775807"#,
        r#""tracepatrol.pr":42"#,
        r#""tracepatrol.step":"dispatch""#,
        r#""tracepatrol.token.type":"cache_creation""#,
    ] {
        assert!(canonical.contains(needle), "missing {needle}: {canonical}");
    }
    assert!(canonical.contains(run));
    assert!(!canonical.contains("missing-allow"));
    assert!(!canonical.contains("raw-session"));

    let invalid_values = [
        ("tracepatrol.card", json!(0)),
        ("tracepatrol.card", json!(9223372036854775808u64)),
        ("tracepatrol.card", json!("5")),
        ("tracepatrol.issue", json!(-1)),
        ("tracepatrol.pr", json!(1.5)),
        ("tracepatrol.step", json!("unknown-step")),
        ("tracepatrol.step", json!(3)),
        (
            "tracepatrol.run_id",
            json!("0123456789ABCDEF0123456789ABCDEF"),
        ),
        ("tracepatrol.run_id", json!("raw-session-id")),
        ("tracepatrol.run_id", json!("0123456789abcdef")),
        ("tracepatrol.token.type", json!("total")),
        ("tracepatrol.token.type", json!("unknown")), // valid explicit unknown is kept below
    ];
    for (key, bad) in invalid_values.iter().take(11) {
        let mut attrs = serde_json::Map::new();
        attrs.insert((*key).to_string(), bad.clone());
        attrs.insert(
            "tool.name".to_string(),
            Value::String("safe-tool".to_string()),
        );
        let line = json!({
            "schema":"trace/1","project":"patrolworks","repository":"tracepatrol",
            "kind":"log","event_time":2,"attributes": attrs
        });
        let event = normalize_json_line(
            line.to_string().as_bytes(),
            &config,
            IngestMode::Common,
            pair,
        )
        .unwrap();
        let canonical = event.canonical_ingress_json().unwrap();
        assert!(
            canonical.contains("tool.name"),
            "event must be accepted: {key} {canonical}"
        );
        assert!(
            !canonical.contains(key),
            "invalid {key} must drop: {canonical}"
        );
        assert!(!canonical.contains("unknown-step"));
    }
    // Explicit unknown token type is a valid enum value.
    let explicit_unknown = json!({
        "schema":"trace/1","project":"patrolworks","repository":"tracepatrol",
        "kind":"log","event_time":3,
        "attributes":{"tracepatrol.token.type":"unknown"}
    });
    let canonical = normalize_json_line(
        explicit_unknown.to_string().as_bytes(),
        &config,
        IngestMode::Common,
        pair,
    )
    .unwrap()
    .canonical_ingress_json()
    .unwrap();
    assert!(canonical.contains(r#""tracepatrol.token.type":"unknown""#));
    // metric_name outside allowed_names is permanent rejection (not empty success).
    let bad_metric = json!({
        "schema":"trace/1","project":"patrolworks","repository":"tracepatrol",
        "kind":"metric","event_time":4,"metric_name":"not.allowed",
        "instrument":"gauge","value":"1"
    });
    assert!(normalize_json_line(
        bad_metric.to_string().as_bytes(),
        &config,
        IngestMode::Common,
        pair
    )
    .is_err());
    // Allowed claude_code.* exact name works; cumulative/retry points are not summed.
    let claude_metric = json!({
        "schema":"trace/1","project":"patrolworks","repository":"tracepatrol",
        "kind":"metric","event_time":5,"metric_name":"claude_code.token.usage",
        "instrument":"sum","temporality":"cumulative","is_monotonic":true,
        "value":"10","attributes":{"type":"input","model":"safe-model"}
    });
    assert!(normalize_json_line(
        claude_metric.to_string().as_bytes(),
        &config,
        IngestMode::Common,
        pair
    )
    .is_ok());
}

#[tokio::test]
async fn otlp_context_precedence_conflict_drop_and_two_concurrent_runs() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let body = log_json(&[json!({"timeUnixNano":"1000","severityNumber":9})]);
    let run_a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let run_b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let context_body = |resource_attrs: Value, record_attrs: Value| {
        serde_json::to_vec(&json!({
            "resourceLogs": [{
                "resource": {"attributes": resource_attrs},
                "scopeLogs": [{"logRecords": [{
                    "timeUnixNano":"1000","severityNumber":9,
                    "attributes": record_attrs
                }]}]
            }]
        }))
        .unwrap()
    };
    // Record attr > resource attr > header precedence and persisted context fields.
    let body_precedence = context_body(
        json!([
            {"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},
            {"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}},
            {"key":"tracepatrol.harness","value":{"stringValue":"claude-code"}},
            {"key":"tracepatrol.actor","value":{"stringValue":"agent"}},
            {"key":"tracepatrol.run_id","value":{"stringValue":run_a}},
            {"key":"tracepatrol.card","value":{"intValue":"10"}}
        ]),
        json!([
            {"key":"tracepatrol.card","value":{"intValue":"10"}},
            {"key":"tracepatrol.issue","value":{"intValue":"2"}},
            {"key":"tracepatrol.pr","value":{"intValue":"3"}},
            {"key":"tracepatrol.step","value":{"stringValue":"dispatch"}},
            {"key":"tracepatrol.token.type","value":{"stringValue":"cache_read"}}
        ]),
    );
    let reply = post(
        &running,
        "/v1/logs",
        "application/json",
        &body_precedence,
        &[
            ("X-Tracepatrol-Harness", "claude-code"),
            ("X-Tracepatrol-Actor", "agent"),
            ("X-Tracepatrol-Run-Id", run_a),
        ],
    )
    .await;
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 1);
    let event = &rows[0].event;
    assert_eq!(event.harness.as_deref(), Some("claude-code"));
    assert_eq!(event.actor.map(|a| a.as_str()), Some("agent"));
    let attrs = serde_json::to_string(&event.attributes).unwrap();
    assert!(attrs.contains("\"tracepatrol.card\":10"));
    assert!(attrs.contains("\"tracepatrol.issue\":2"));
    assert!(attrs.contains("\"tracepatrol.pr\":3"));
    assert!(attrs.contains("\"tracepatrol.step\":\"dispatch\""));
    assert!(attrs.contains(&format!("\"tracepatrol.run_id\":\"{run_a}\"")));

    // Conflicting resource vs header context -> 400 zero whole request.
    let conflict = post(
        &running,
        "/v1/logs",
        "application/json",
        &body_precedence,
        &[("X-Tracepatrol-Harness", "codex")],
    )
    .await;
    assert_eq!(conflict.status, 400);
    assert_eq!(query_rows(&running.state).len(), 1);

    // Record vs resource differing present values conflict -> 400 zero.
    let card_conflict = context_body(
        json!([
            {"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},
            {"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}},
            {"key":"tracepatrol.card","value":{"intValue":"5"}}
        ]),
        json!([{"key":"tracepatrol.card","value":{"intValue":"10"}}]),
    );
    let reply = post(
        &running,
        "/v1/logs",
        "application/json",
        &card_conflict,
        &[],
    )
    .await;
    assert_eq!(reply.status, 400);
    assert_eq!(query_rows(&running.state).len(), 1);

    // Invalid record attr drops field without falling back to resource/header; event accepted.
    let invalid_record = context_body(
        json!([
            {"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},
            {"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}},
            {"key":"tracepatrol.harness","value":{"stringValue":"claude-code"}},
            {"key":"tracepatrol.card","value":{"intValue":"5"}}
        ]),
        json!([
            {"key":"tracepatrol.card","value":{"stringValue":"not-int"}},
            {"key":"tracepatrol.step","value":{"stringValue":"bogus"}}
        ]),
    );
    let reply = post(
        &running,
        "/v1/logs",
        "application/json",
        &invalid_record,
        &[],
    )
    .await;
    assert_eq!(reply.status, 200);
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 2);
    let attrs = serde_json::to_string(&rows[1].event.attributes).unwrap();
    assert!(
        !attrs.contains("tracepatrol.card"),
        "no fallback to resource card: {attrs}"
    );
    assert!(!attrs.contains("tracepatrol.step"));
    assert!(!attrs.contains("not-int"));
    assert_eq!(rows[1].event.harness.as_deref(), Some("claude-code"));

    // Header card 0 lower bound is invalid -> drop field with no fallback/conflict (event
    // still has record card 5; invalid higher/sibling source must not create a 0 conflict).
    let header_card_zero_body = context_body(
        json!([
            {"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},
            {"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}}
        ]),
        json!([{"key":"tracepatrol.card","value":{"intValue":"5"}}]),
    );
    let reply = post(
        &running,
        "/v1/logs",
        "application/json",
        &header_card_zero_body,
        &[("X-Tracepatrol-Card", "0")],
    )
    .await;
    assert_eq!(reply.status, 200);
    let attrs = serde_json::to_string(&query_rows(&running.state).last().unwrap().event.attributes)
        .unwrap();
    assert!(!attrs.contains("tracepatrol.card"), "{attrs}");

    // Header-only invalid value drops field; no echo; unknown header harness maps other.
    let header_only = post(
        &running,
        "/v1/logs",
        "application/json",
        &body,
        &[("X-Tracepatrol-Harness", "unknown-harness")],
    )
    .await;
    assert_eq!(header_only.status, 200);
    let rows = query_rows(&running.state);
    assert_eq!(rows.last().unwrap().event.harness.as_deref(), Some("other"));

    // Two concurrent sessions same repo/card with distinct run_ids persist distinct run_ids.
    let session_body = |run: &str| {
        context_body(
            json!([
                {"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},
                {"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}},
                {"key":"tracepatrol.run_id","value":{"stringValue":run}},
                {"key":"tracepatrol.card","value":{"intValue":"77"}}
            ]),
            json!([]),
        )
    };
    let run_a_owned = run_a.to_string();
    let run_b_owned = run_b.to_string();
    let addr = running.addr;
    let body_a = session_body(&run_a_owned);
    let body_b = session_body(&run_b_owned);
    let raw_a = make_request(
        addr,
        "POST",
        "/v1/logs",
        Some(TOKEN),
        Some("application/json"),
        None,
        &[],
        &body_a,
    );
    let raw_b = make_request(
        addr,
        "POST",
        "/v1/logs",
        Some(TOKEN),
        Some("application/json"),
        None,
        &[],
        &body_b,
    );
    let (reply_a, reply_b) = tokio::join!(send_raw(addr, raw_a), send_raw(addr, raw_b));
    assert_eq!(reply_a.status, 200);
    assert_eq!(reply_b.status, 200);
    let rows = query_rows(&running.state);
    let run_ids: Vec<String> = rows
        .iter()
        .filter_map(|row| {
            row.event
                .attributes
                .get("tracepatrol.run_id")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .filter(|id| id == run_a || id == run_b)
        .collect();
    assert!(run_ids.contains(&run_a.to_string()));
    assert!(run_ids.contains(&run_b.to_string()));
    let session_has = |run: &str| {
        rows.iter()
            .filter(|row| {
                row.event
                    .attributes
                    .get("tracepatrol.run_id")
                    .and_then(Value::as_str)
                    == Some(run)
                    && row
                        .event
                        .attributes
                        .get("tracepatrol.card")
                        .and_then(Value::as_u64)
                        == Some(77)
            })
            .count()
    };
    assert_eq!(session_has(run_a), 1);
    assert_eq!(session_has(run_b), 1);

    // Claude native mapping: model -> gen_ai.request.model; type token types map; unknown drops.
    for (native, expected) in [
        ("input", Some("input")),
        ("output", Some("output")),
        ("cacheRead", Some("cache_read")),
        ("cacheCreation", Some("cache_creation")),
        ("weird", None),
    ] {
        let native_body = context_body(
            json!([
                {"key":"tracepatrol.project","value":{"stringValue":"patrolworks"}},
                {"key":"tracepatrol.repository","value":{"stringValue":"tracepatrol"}}
            ]),
            json!([
                {"key":"model","value":{"stringValue":"safe-model"}},
                {"key":"type","value":{"stringValue":native}}
            ]),
        );
        let reply = post(&running, "/v1/logs", "application/json", &native_body, &[]).await;
        assert_eq!(reply.status, 200);
        let rows = query_rows(&running.state);
        let attrs = serde_json::to_string(&rows.last().unwrap().event.attributes).unwrap();
        assert!(
            attrs.contains(r#""gen_ai.request.model":"safe-model""#),
            "{attrs}"
        );
        match expected {
            Some(token) => assert!(
                attrs.contains(&format!(r#""tracepatrol.token.type":"{token}""#)),
                "{attrs}"
            ),
            None => assert!(!attrs.contains("tracepatrol.token.type"), "{attrs}"),
        }
        assert!(!attrs.contains("\"model\""));
        assert!(!attrs.contains("\"type\""));
    }
}

#[tokio::test]
async fn trace_endpoint_auth_media_gzip_limits_empty_and_redaction() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let event = trace_log_event(None, 1000, json!({}));
    let body = ndjson_body(std::slice::from_ref(&event));

    let missing = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/trace",
            None,
            Some("application/x-ndjson"),
            None,
            &[],
            &body,
        ),
    )
    .await;
    assert_eq!(missing.status, 401);
    assert_eq!(missing.content_type(), "application/json");
    assert!(missing.json()["error"].is_null());
    assert!(missing.json()["code"].is_number());
    let origin = post(
        &running,
        "/v1/trace",
        "application/x-ndjson",
        &body,
        &[("Origin", "http://evil")],
    )
    .await;
    assert_eq!(origin.status, 403);
    assert_eq!(origin.content_type(), "application/json");
    let bad_host = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/trace",
            Some(TOKEN),
            Some("application/x-ndjson"),
            None,
            &[("Host", "evil")],
            &body,
        ),
    )
    .await;
    assert_eq!(bad_host.status, 403);
    let wrong_ct = post(&running, "/v1/trace", "application/json", &body, &[]).await;
    assert_eq!(wrong_ct.status, 415);
    assert_eq!(wrong_ct.content_type(), "application/json");
    let empty = post(&running, "/v1/trace", "application/x-ndjson", b"\n \n", &[]).await;
    assert_eq!(empty.status, 200);
    assert_eq!(empty.json(), json!({"accepted":0,"duplicates":0}));
    let gz = gzip(&body);
    let gz_reply = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/trace",
            Some(TOKEN),
            Some("application/x-ndjson"),
            Some("gzip"),
            &[],
            &gz,
        ),
    )
    .await;
    assert_eq!(gz_reply.status, 200);
    assert_eq!(query_rows(&running.state).len(), 1);
    let mut multi = gz.clone();
    multi.extend_from_slice(&gz);
    let multi_reply = send_raw(
        running.addr,
        make_request(
            running.addr,
            "POST",
            "/v1/trace",
            Some(TOKEN),
            Some("application/x-ndjson"),
            Some("gzip"),
            &[],
            &multi,
        ),
    )
    .await;
    assert_eq!(multi_reply.status, 400);
    assert_eq!(multi_reply.content_type(), "application/json");

    // Writer fields / export envelope rejected 400 zero; no raw body/canary echo or leakage.
    let canary = random_canary("tracecanary");
    let with_writer = trace_log_event(
        None,
        1001,
        json!({"store":{"store_id":"x","seq":1,"observed_at":1}}),
    );
    let bad_batch = ndjson_body(&[event.clone(), with_writer]);
    let reply = post(
        &running,
        "/v1/trace",
        "application/x-ndjson",
        &bad_batch,
        &[],
    )
    .await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.content_type(), "application/json");
    assert_eq!(query_rows(&running.state).len(), 1);
    let with_canary = trace_log_event(
        None,
        1002,
        json!({
            "attributes":{
                "token": canary.clone(),
                "prompt": canary.clone(),
                "tool.name":"safe-tool",
                "tracepatrol.card":11,
                "tracepatrol.step":"card"
            }
        }),
    );
    let raw_body = ndjson_body(&[with_canary]);
    let reply = post(
        &running,
        "/v1/trace",
        "application/x-ndjson",
        &raw_body,
        &[],
    )
    .await;
    assert_eq!(reply.status, 200);
    assert!(!String::from_utf8_lossy(&reply.body).contains(&canary));
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).unwrap();
    let canary_obj = Canary::new("trace", canary.clone().into_bytes(), &key);
    scan_state_dir(
        "trace-endpoint-state",
        &running.state,
        std::slice::from_ref(&canary_obj),
    );
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 2);
    let attrs = serde_json::to_string(&rows[1].event.attributes).unwrap();
    assert!(attrs.contains("\"tracepatrol.card\":11"));
    assert!(attrs.contains("\"tracepatrol.step\":\"card\""));

    // Lower record limit / wire limit on /v1/trace.
    let mut limits = DEFAULT_LIMITS;
    limits.max_records = 1;
    let small = Running::start(limits, None).await;
    let two = ndjson_body(&[event.clone(), event.clone()]);
    assert_eq!(
        post(&small, "/v1/trace", "application/x-ndjson", &two, &[])
            .await
            .status,
        400
    );
    assert_eq!(query_rows(&small.state).len(), 0);
    // Pre-auth global budget exhaustion on /v1/trace returns JSON Status 503 with Retry-After.
    let mut budget_limits = DEFAULT_LIMITS;
    budget_limits.global_budget_bytes = 10;
    let budget = Running::start(budget_limits, None).await;
    let reply = post(&budget, "/v1/trace", "application/x-ndjson", &body, &[]).await;
    assert_eq!(reply.status, 503);
    assert_eq!(reply.content_type(), "application/json");
    assert_eq!(
        reply.headers.get("retry-after").map(String::as_str),
        Some("1")
    );
    assert!(reply.json()["code"].is_number());
    assert_eq!(query_rows(&budget.state).len(), 0);
}

#[tokio::test]
async fn trace_endpoint_atomic_idempotency_conflicts_merges_and_response_limit() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    // Same id replay inside one batch: accepted 1 + duplicates 1 = 2 lines.
    let e1 = trace_log_event(Some("11111111111111111111111111111111"), 1000, json!({}));
    let reply = trace_post(&running, &[e1.clone(), e1.clone()], &[]).await;
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    assert_eq!(reply.json(), json!({"accepted":1,"duplicates":1}));
    assert_eq!(query_rows(&running.state).len(), 1);

    // Divergent payload with same id in a batch -> 400 zero whole batch (valid line lost too).
    let conflict = trace_log_event(Some("22222222222222222222222222222222"), 2000, json!({}));
    let conflict_variant =
        trace_log_event(Some("22222222222222222222222222222222"), 2001, json!({}));
    let valid_other = trace_log_event(Some("33333333333333333333333333333333"), 3000, json!({}));
    let before = query_rows(&running.state).len();
    let reply = trace_post(&running, &[valid_other, conflict, conflict_variant], &[]).await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.content_type(), "application/json");
    assert_eq!(query_rows(&running.state).len(), before);

    // Invalid line anywhere -> 400 zero entire batch.
    let invalid_line = json!({"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":-1});
    let reply = trace_post(&running, &[e1.clone(), invalid_line], &[]).await;
    assert_eq!(reply.status, 400);
    assert_eq!(query_rows(&running.state).len(), 1);

    // No id => at-least-once (both persist, no writer-invented id).
    let no_id = trace_log_event(None, 4000, json!({}));
    let reply = trace_post(&running, &[no_id.clone(), no_id.clone()], &[]).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.json(), json!({"accepted":2,"duplicates":0}));
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 3);
    assert!(rows
        .iter()
        .filter(|row| row.event.event_time == 4000)
        .all(|row| row.event.id.is_none()));

    // Span status merge counts as accepted (not duplicate); original replay later is duplicate.
    let span_unknown = json!({
        "schema":"trace/1","project":"patrolworks","repository":"tracepatrol",
        "kind":"span","event_time":5000,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "span_id":"bbbbbbbbbbbbbbbb","duration_ms":10,"status":"unknown"
    });
    let span_ok = json!({
        "schema":"trace/1","project":"patrolworks","repository":"tracepatrol",
        "kind":"span","event_time":5000,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "span_id":"bbbbbbbbbbbbbbbb","duration_ms":10,"status":"ok"
    });
    let reply = trace_post(&running, std::slice::from_ref(&span_unknown), &[]).await;
    assert_eq!(reply.json(), json!({"accepted":1,"duplicates":0}));
    let reply = trace_post(&running, std::slice::from_ref(&span_ok), &[]).await;
    assert_eq!(reply.json(), json!({"accepted":1,"duplicates":0}));
    let reply = trace_post(&running, std::slice::from_ref(&span_unknown), &[]).await;
    assert_eq!(reply.json(), json!({"accepted":0,"duplicates":1}));
    let rows = query_rows(&running.state);
    let span = rows
        .iter()
        .find(|row| row.event.trace_id.as_deref() == Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"))
        .unwrap();
    assert_eq!(span.event.status.map(|s| s.as_str()), Some("ok"));

    // Context conflict event attr vs header -> 400 zero; invalid event attr drops no fallback.
    let run = "cccccccccccccccccccccccccccccccc";
    let other = "dddddddddddddddddddddddddddddddd";
    let ctx_event = trace_log_event(None, 6000, json!({"attributes":{"tracepatrol.run_id":run}}));
    let conflict = trace_post(
        &running,
        std::slice::from_ref(&ctx_event),
        &[("X-Tracepatrol-Run-Id", other)],
    )
    .await;
    assert_eq!(conflict.status, 400);
    let invalid_ctx = trace_log_event(
        None,
        6001,
        json!({"attributes":{"tracepatrol.run_id":"bad"}}),
    );
    let reply = trace_post(&running, &[invalid_ctx], &[("X-Tracepatrol-Run-Id", run)]).await;
    assert_eq!(reply.status, 200);
    let rows = query_rows(&running.state);
    let last = rows.last().unwrap();
    assert!(!last.event.attributes.contains_key("tracepatrol.run_id"));
    // Header card 0 is invalid lower bound: drop field (no conflict with event card).
    let card_zero_event = trace_log_event(None, 6003, json!({"attributes":{"tracepatrol.card":5}}));
    let reply = trace_post(
        &running,
        std::slice::from_ref(&card_zero_event),
        &[("X-Tracepatrol-Card", "0")],
    )
    .await;
    assert_eq!(reply.status, 200);
    let rows = query_rows(&running.state);
    assert!(!rows
        .last()
        .unwrap()
        .event
        .attributes
        .contains_key("tracepatrol.card"));

    let header_ctx = trace_log_event(
        None,
        6002,
        json!({"harness":"claude-code","actor":"agent","outcome":"ok"}),
    );
    let reply = trace_post(
        &running,
        std::slice::from_ref(&header_ctx),
        &[("X-Tracepatrol-Run-Id", run)],
    )
    .await;
    assert_eq!(reply.status, 200);
    let rows = query_rows(&running.state);
    let last = rows.last().unwrap();
    assert_eq!(
        last.event
            .attributes
            .get("tracepatrol.run_id")
            .and_then(Value::as_str),
        Some(run)
    );
    assert_eq!(last.event.harness.as_deref(), Some("claude-code"));
    assert_eq!(last.event.actor.map(|a| a.as_str()), Some("agent"));

    // Response size checked before commit (503 zero effect, no duplicate on retry).
    let mut limits = DEFAULT_LIMITS;
    limits.max_response_bytes = 8;
    let small = Running::start(limits, None).await;
    let one = trace_log_event(None, 7000, json!({}));
    let reply = trace_post(&small, std::slice::from_ref(&one), &[]).await;
    assert_eq!(reply.status, 503);
    assert_eq!(
        reply.headers.get("retry-after").map(String::as_str),
        Some("1")
    );
    assert_eq!(reply.content_type(), "application/json");
    assert_eq!(query_rows(&small.state).len(), 0);
    let retry = trace_post(&small, &[one], &[]).await;
    assert_eq!(retry.status, 503);
    assert_eq!(query_rows(&small.state).len(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn emit_reads_token_only_from_file_generates_ids_and_skips_without_altering_exit() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    write_0600(&running.state.join("auth.token"), TOKEN.as_bytes());
    let state = running.state.to_str().unwrap();
    let url = format!("http://127.0.0.1:{}/v1/trace", running.addr.port());
    let event = json!({"schema":"trace/1","kind":"log","event_time":9000,"id":"custom-id-must-be-replaced"});
    let env_token = random_canary("envtoken");
    let out = run_bin_env(
        &[
            "emit",
            "--state-dir",
            state,
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--url",
            &url,
            "--timeout-ms",
            "500",
            "--retries",
            "1",
            "--harness",
            "claude-code",
            "--actor",
            "agent",
            "--outcome",
            "ok",
            "--run-id",
            "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            "--card",
            "9",
            "--issue",
            "10",
            "--pr",
            "11",
            "--step",
            "pr",
            "--token-type",
            "output",
        ],
        event.to_string().as_bytes(),
        &[("TRACEPATROL_TOKEN", env_token.as_str())],
    );
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("\"accepted\":1"));
    assert!(!stdout.contains(TOKEN));
    assert!(!stdout.contains(&env_token));
    assert!(!String::from_utf8_lossy(&out.stderr).contains(TOKEN));
    assert!(!String::from_utf8_lossy(&out.stderr).contains(&env_token));
    let rows = query_rows(&running.state);
    assert_eq!(rows.len(), 1);
    let event = &rows[0].event;
    let id = event.id.as_deref().unwrap();
    assert_eq!(id.len(), 32);
    assert!(id
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    assert_ne!(id, "custom-id-must-be-replaced");
    assert_eq!(event.project, "patrolworks");
    assert_eq!(event.repository, "tracepatrol");
    assert_eq!(event.harness.as_deref(), Some("claude-code"));
    assert_eq!(event.actor.map(|a| a.as_str()), Some("agent"));
    let attrs = serde_json::to_string(&event.attributes).unwrap();
    assert!(attrs.contains(r#""tracepatrol.run_id":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee""#));
    assert!(attrs.contains(r#""tracepatrol.card":9"#));
    assert!(attrs.contains(r#""tracepatrol.issue":10"#));
    assert!(attrs.contains(r#""tracepatrol.pr":11"#));
    assert!(attrs.contains(r#""tracepatrol.step":"pr""#));
    assert!(attrs.contains(r#""tracepatrol.token.type":"output""#));

    // Valid caller-provided id is preserved (no overwrite); --card 0 is dropped without
    // overriding an existing event card attribute.
    let preserve_id = "abcdef0123456789";
    let preserve_event = trace_log_event(
        Some(preserve_id),
        9004,
        json!({"attributes":{"tracepatrol.card":5}}),
    );
    let out = run_bin_env(
        &[
            "emit",
            "--state-dir",
            state,
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--url",
            &url,
            "--timeout-ms",
            "500",
            "--card",
            "0",
        ],
        preserve_event.to_string().as_bytes(),
        &[],
    );
    assert!(out.status.success());
    let rows = query_rows(&running.state);
    let last = rows.last().unwrap();
    assert_eq!(last.event.id.as_deref(), Some(preserve_id));
    assert_eq!(
        last.event
            .attributes
            .get("tracepatrol.card")
            .and_then(Value::as_u64),
        Some(5)
    );

    // Invalid optional correlation values drop without echo; public env run_id works.
    let env_run = "ffffffffffffffffffffffffffffffff";
    let out = run_bin_env(
        &[
            "emit",
            "--state-dir",
            state,
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--url",
            &url,
            "--timeout-ms",
            "500",
            "--card",
            "not-a-number",
        ],
        trace_log_event(None, 9001, json!({}))
            .to_string()
            .as_bytes(),
        &[("TRACEPATROL_RUN_ID", env_run)],
    );
    assert!(out.status.success());
    let rows = query_rows(&running.state);
    let attrs = serde_json::to_string(&rows.last().unwrap().event.attributes).unwrap();
    assert!(!attrs.contains("tracepatrol.card"));
    assert!(!attrs.contains("INVALID"));
    assert!(attrs.contains(env_run));

    // Missing receiver / timeout / skip keeps exit code 0 and bounded time; no token output.
    let stalled = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let stalled_addr = stalled.local_addr().unwrap();
    let stall_task = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((stream, _)) = stalled.accept().await {
            held.push(stream);
            if held.len() >= 8 {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    });
    let stalled_url = format!("http://127.0.0.1:{}/v1/trace", stalled_addr.port());
    let started = std::time::Instant::now();
    let out = run_bin_env(
        &[
            "emit",
            "--state-dir",
            state,
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--url",
            &stalled_url,
            "--timeout-ms",
            "100",
            "--retries",
            "1",
        ],
        trace_log_event(None, 9002, json!({}))
            .to_string()
            .as_bytes(),
        &[],
    );
    let elapsed = started.elapsed();
    assert!(out.status.success(), "skip/timeout must keep exit 0");
    assert!(
        elapsed < Duration::from_secs(2),
        "emit blocked too long: {elapsed:?}"
    );
    assert!(!String::from_utf8_lossy(&out.stdout).contains(TOKEN));
    stall_task.abort();
    let _ = stall_task.await;

    // Token is accepted only from 0600 file; missing/loose token is an error (no env fallback).
    let dir = TestDir::new("emit-no-token");
    let empty_state = dir.state_dir();
    create_state_dir(&empty_state);
    let out = run_bin_env(
        &[
            "emit",
            "--state-dir",
            empty_state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--url",
            &url,
        ],
        trace_log_event(None, 9003, json!({}))
            .to_string()
            .as_bytes(),
        &[("TRACEPATROL_TOKEN", TOKEN)],
    );
    assert!(out.status.success(), "missing token must skip exit 0");
    assert_eq!(json_error_code(&out), "not_found");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn emit_retry_preserves_same_id_and_lost_ack_yields_duplicates_one() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    write_0600(&running.state.join("auth.token"), TOKEN.as_bytes());
    // Proxy: first request forwarded to server (commits) then response dropped; second relays.
    let proxy = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let proxy_addr = proxy.local_addr().unwrap();
    let server_addr = running.addr;
    let proxy_task = tokio::spawn(async move {
        let mut bodies: Vec<Vec<u8>> = Vec::new();
        for attempt in 0..2 {
            let (mut client, _) = proxy.accept().await.unwrap();
            let request = read_full_http_request(&mut client).await;
            bodies.push(request.clone());
            let forwarded = String::from_utf8_lossy(&request).replace(
                &format!("Host: 127.0.0.1:{}", proxy_addr.port()),
                &format!("Host: 127.0.0.1:{}", server_addr.port()),
            );
            let mut upstream = TcpStream::connect(server_addr).await.unwrap();
            upstream.write_all(forwarded.as_bytes()).await.unwrap();
            let mut response = Vec::new();
            upstream.read_to_end(&mut response).await.unwrap();
            if attempt == 1 {
                client.write_all(&response).await.unwrap();
            }
            drop(client);
        }
        bodies
    });
    let state = running.state.to_str().unwrap();
    let url = format!("http://127.0.0.1:{}/v1/trace", proxy_addr.port());
    let out = run_bin(
        &[
            "emit",
            "--state-dir",
            state,
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--url",
            &url,
            "--timeout-ms",
            "3000",
            "--retries",
            "2",
            "--card",
            "21",
            "--step",
            "ci",
        ],
        trace_log_event(None, 9100, json!({}))
            .to_string()
            .as_bytes(),
    );
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let parsed: Value = serde_json::from_str(stdout.trim()).expect("emit final response json");
    assert_eq!(parsed["accepted"], 0);
    assert_eq!(parsed["duplicates"], 1);
    let bodies = proxy_task.await.unwrap();
    assert_eq!(bodies.len(), 2);
    assert_eq!(
        bodies[0], bodies[1],
        "retry must preserve exact body and generated id"
    );
    assert_eq!(query_rows(&running.state).len(), 1);
}

async fn read_full_http_request(stream: &mut TcpStream) -> Vec<u8> {
    let mut data = Vec::new();
    let mut buffer = [0u8; 4096];
    let mut content_length = 0usize;
    let mut header_end = None;
    loop {
        if header_end.is_none() {
            if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = Some(pos);
                let head = String::from_utf8_lossy(&data[..pos]);
                for line in head.lines().skip(1) {
                    if let Some((name, value)) = line.split_once(':') {
                        if name.trim().eq_ignore_ascii_case("content-length") {
                            content_length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
            }
        }
        if let Some(pos) = header_end {
            if data.len() >= pos + 4 + content_length {
                data.truncate(pos + 4 + content_length);
                return data;
            }
        }
        let read = stream.read(&mut buffer).await.unwrap();
        if read == 0 {
            return data;
        }
        data.extend_from_slice(&buffer[..read]);
    }
}

fn json_error_code(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let value: Value = match serde_json::from_str(stderr.trim()) {
        Ok(value) => value,
        Err(_) => return String::new(),
    };
    value["error"]["code"].as_str().unwrap_or("").to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn emit_local_unavailability_skips_exit_zero_only_usage_flags_nonzero() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    let url = format!("http://127.0.0.1:{}/v1/trace", running.addr.port());
    let event = trace_log_event(None, 9200, json!({})).to_string();
    let dir = TestDir::new("emit-skip-state");
    let state = dir.state_dir();
    let env_canary = random_canary("emitcanary");
    let base_args = [
        "emit",
        "--project",
        "patrolworks",
        "--repository",
        "tracepatrol",
        "--url",
        &url,
    ];

    // 1) State dir missing -> skip exit 0 with sanitized typed error on stderr.
    let missing_state = dir.path.join("missing-state");
    let mut args = base_args.to_vec();
    args.extend(["--state-dir", missing_state.to_str().unwrap()]);
    let out = run_bin_env(
        &args,
        event.as_bytes(),
        &[("TRACEPATROL_TOKEN", env_canary.as_str())],
    );
    assert!(out.status.success(), "missing state dir must exit 0");
    assert_eq!(json_error_code(&out), "not_found");
    assert!(out.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&out.stderr).contains(&env_canary));
    assert!(!String::from_utf8_lossy(&out.stderr).contains(missing_state.to_str().unwrap()));

    // 2) auth.token removed (post-cleanup state) -> skip exit 0.
    create_state_dir(&state);
    write_0600(&state.join("allowed_pairs"), b"patrolworks:tracepatrol\n");
    let mut args = base_args.to_vec();
    args.extend(["--state-dir", state.to_str().unwrap()]);
    let out = run_bin_env(
        &args,
        event.as_bytes(),
        &[("TRACEPATROL_TOKEN", env_canary.as_str())],
    );
    assert!(out.status.success(), "removed token must exit 0");
    assert_eq!(json_error_code(&out), "not_found");
    assert!(!String::from_utf8_lossy(&out.stderr).contains(TOKEN));
    assert!(!String::from_utf8_lossy(&out.stderr).contains(&env_canary));

    // 3) allowed_pairs absent and no --allow-pair -> pair not allowed skip exit 0.
    write_0600(&state.join("auth.token"), TOKEN.as_bytes());
    std::fs::remove_file(state.join("allowed_pairs")).unwrap();
    let out = run_bin_env(&args, event.as_bytes(), &[]);
    assert!(out.status.success(), "missing allowed_pairs must exit 0");
    assert_eq!(json_error_code(&out), "rejected");
    assert!(out.stdout.is_empty());

    // 4) allowed_pairs unreadable/loose permissions -> skip exit 0 seen as typed rejected.
    write_0600(&state.join("allowed_pairs"), b"patrolworks:tracepatrol\n");
    std::fs::set_permissions(
        state.join("allowed_pairs"),
        std::os::unix::fs::PermissionsExt::from_mode(0o644),
    )
    .unwrap();
    let out = run_bin_env(&args, event.as_bytes(), &[]);
    assert!(out.status.success(), "loose allowed_pairs must exit 0");
    assert_eq!(json_error_code(&out), "rejected");
    assert!(out.stdout.is_empty());
    std::fs::set_permissions(
        state.join("allowed_pairs"),
        std::os::unix::fs::PermissionsExt::from_mode(0o600),
    )
    .unwrap();

    // 5) Pair not permitted -> skip exit 0 without value echo; no rows added.
    write_0600(&state.join("allowed_pairs"), b"other:otherrepo\n");
    let out = run_bin_env(&args, event.as_bytes(), &[]);
    assert!(out.status.success(), "disallowed pair must exit 0");
    assert_eq!(json_error_code(&out), "rejected");
    assert!(out.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&out.stderr).contains("tracepatrol"));
    assert_eq!(query_rows(&running.state).len(), 0);

    // 6) Receiver unavailable/timeout preserved as exit 0.
    let stalled = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let stalled_url = format!(
        "http://127.0.0.1:{}/v1/trace",
        stalled.local_addr().unwrap().port()
    );
    let stall_task = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((stream, _)) = stalled.accept().await {
            held.push(stream);
            if held.len() >= 4 {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    });
    write_0600(&state.join("allowed_pairs"), b"patrolworks:tracepatrol\n");
    let mut stall_args = base_args.to_vec();
    let url_pos = stall_args.iter().position(|a| *a == "--url").unwrap() + 1;
    stall_args[url_pos] = stalled_url.as_str();
    stall_args.extend([
        "--state-dir",
        state.to_str().unwrap(),
        "--timeout-ms",
        "80",
        "--retries",
        "1",
    ]);
    let out = run_bin_env(&stall_args, event.as_bytes(), &[]);
    assert!(out.status.success(), "timeout must exit 0");
    assert!(query_rows(&running.state).is_empty());
    stall_task.abort();
    let _ = stall_task.await;

    // 7) 429/503 responses are retried bounded and skip with exit 0.
    for status in [429u16, 503u16] {
        let stub = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let stub_url = format!(
            "http://127.0.0.1:{}/v1/trace",
            stub.local_addr().unwrap().port()
        );
        let stub_task = tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = stub.accept().await {
                    let _ = stream
                        .write_all(
                            format!(
                                "HTTP/1.1 {status} Status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            )
                            .as_bytes(),
                        )
                        .await;
                }
            }
        });
        let mut args = base_args.to_vec();
        let url_pos = args.iter().position(|a| *a == "--url").unwrap() + 1;
        args[url_pos] = stub_url.as_str();
        args.extend(["--state-dir", state.to_str().unwrap(), "--retries", "1"]);
        let started = std::time::Instant::now();
        let out = run_bin_env(&args, event.as_bytes(), &[]);
        let elapsed = started.elapsed();
        assert!(out.status.success(), "HTTP {status} skip must exit 0");
        assert!(
            elapsed >= Duration::from_millis(80),
            "retry backoff missing: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "retry/backoff unbounded: {elapsed:?}"
        );
        let _ = stub_task.await;
    }

    // 8) Only usage/flag errors return non-zero (unknown flag, missing required flag, bad endpoint).
    for bad_args in [
        vec!["emit", "--bogus"],
        vec!["emit", "--state-dir", state.to_str().unwrap()],
        vec![
            "emit",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--url",
            "http://example.com/v1/trace",
        ],
    ] {
        let out = run_bin_env(&bad_args, b"", &[]);
        assert!(
            !out.status.success(),
            "usage error must be non-zero: {bad_args:?}"
        );
        assert!(!json_error_code(&out).is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn emit_read_deadline_is_total_per_attempt_against_slow_trickle() {
    let running = Running::start(DEFAULT_LIMITS, None).await;
    write_0600(&running.state.join("auth.token"), TOKEN.as_bytes());
    write_0600(
        &running.state.join("allowed_pairs"),
        b"patrolworks:tracepatrol\n",
    );
    let trickle = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let trickle_url = format!(
        "http://127.0.0.1:{}/v1/trace",
        trickle.local_addr().unwrap().port()
    );
    let trickle_task = tokio::spawn(async move {
        if let Ok((mut stream, _)) = trickle.accept().await {
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\n")
                .await;
            for _ in 0..100 {
                if stream.write_all(b"x").await.is_err() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(60)).await;
            }
        }
    });
    let started = std::time::Instant::now();
    let out = run_bin(
        &[
            "emit",
            "--state-dir",
            running.state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--url",
            &trickle_url,
            "--timeout-ms",
            "120",
            "--retries",
            "1",
        ],
        trace_log_event(None, 9300, json!({}))
            .to_string()
            .as_bytes(),
    );
    let elapsed = started.elapsed();
    assert!(out.status.success(), "slow trickle must skip exit 0");
    assert!(
        elapsed < Duration::from_secs(2),
        "emit read deadline renewed per read instead of total attempt: {elapsed:?}"
    );
    trickle_task.abort();
    let _ = trickle_task.await;
}
