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
