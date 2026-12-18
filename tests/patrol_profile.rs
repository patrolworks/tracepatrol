//! R6.3.1 Patrol event profile (`patrol.v1`), typed idempotency conflict, capabilities,
//! preflight and sanitized counters. All fixtures are synthetic (`tests/fixtures/patrol-profile`).

mod common;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use common::*;
use tracepatrol::config::AllowConfig;
use tracepatrol::error::TraceError;
use tracepatrol::otlp::{serve, ServerConfig, DEFAULT_LIMITS};
use tracepatrol::profile::ProfileReason;
use tracepatrol::store::{Filters, Reader, Writer};
use tracepatrol::trace1::{normalize_json_line, normalize_value, IngestMode};

const TOKEN: &str = "localtoken0123456789abcdef";
const BIND: &str = "127.0.0.1";
const PAIR: (&str, &str) = ("patrolworks", "tracepatrol");
const PATROL_METRICS: [&str; 3] = [
    "patrol.card.duration_ms",
    "patrol.review.rework_count",
    "patrol.execution.count",
];

fn fixture_path(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/patrol-profile")
        .join(name)
}

fn fixture_lines(name: &str) -> Vec<Value> {
    std::fs::read_to_string(fixture_path(name))
        .unwrap()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn fixture_text(name: &str) -> String {
    std::fs::read_to_string(fixture_path(name)).unwrap()
}

fn allow(with_patrol_metrics: bool) -> AllowConfig {
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    config.add_pair("patrolworks:patrol").unwrap();
    for name in ["safe-tool", "safe-name", "safe-metric", "safe-model"] {
        config.allowed_names.insert(name.to_string());
    }
    config.allowed_sessions.insert("safe-session".to_string());
    if with_patrol_metrics {
        for name in PATROL_METRICS {
            config.allowed_names.insert(name.to_string());
        }
    }
    config
}

fn normalize(value: &Value) -> Result<tracepatrol::trace1::Event, TraceError> {
    normalize_value(value.clone(), &allow(true), IngestMode::Common, Some(PAIR))
}

fn ndjson(values: &[Value]) -> Vec<u8> {
    let mut out = Vec::new();
    for value in values {
        out.extend_from_slice(serde_json::to_string(value).unwrap().as_bytes());
        out.push(b'\n');
    }
    out
}

// ---------------------------------------------------------------- library probes

#[test]
fn p01_public_log_and_typed_attrs_accepted() {
    for name in ["log_public.jsonl", "stage_card_ref_run_id.jsonl"] {
        for line in fixture_lines(name) {
            let event = normalize(&line).expect("profile event accepted");
            let raw = line["attributes"].as_object().unwrap();
            assert_eq!(event.attributes.len(), raw.len(), "{name}: nothing dropped");
            assert_eq!(event.attributes["tracepatrol.profile"], json!("patrol.v1"));
            assert_eq!(event.attributes["tracepatrol.visibility"], json!("public"));
            assert!(event.attributes["tracepatrol.card_ref"]
                .as_str()
                .unwrap()
                .starts_with("cr-"));
        }
    }
    let typed = normalize(&fixture_lines("stage_card_ref_run_id.jsonl")[0]).unwrap();
    assert_eq!(typed.attributes["tracepatrol.issue"], json!(92));
    assert_eq!(typed.attributes["tracepatrol.stage"], json!("plan-review"));
    assert_eq!(typed.attributes["tracepatrol.token.type"], json!("output"));
}

#[test]
fn p02_metric_gauges_exact_names_units_no_temporality() {
    let lines = fixture_lines("metric_gauge.jsonl");
    assert_eq!(lines.len(), 3);
    for line in &lines {
        let event = normalize(line).expect("profile gauge accepted");
        assert_eq!(event.instrument.unwrap().as_str(), "gauge");
        assert!(event.temporality.is_none() && event.is_monotonic.is_none());
        let expected_unit = if event.metric_name.as_deref() == Some("patrol.card.duration_ms") {
            "ms"
        } else {
            "1"
        };
        assert_eq!(event.unit.unwrap().as_str(), expected_unit);
    }
    // allowed_names are exact entries: a profile metric not configured is a permanent rejection.
    let mut without = allow(false);
    without
        .allowed_names
        .insert("patrol.card.duration_ms".to_string());
    let rejected =
        normalize_value(lines[1].clone(), &without, IngestMode::Common, Some(PAIR)).unwrap_err();
    assert_eq!(
        rejected.profile_reason(),
        Some(ProfileReason::MetricInvalid)
    );
    // No wildcard: a prefix entry never admits a profile metric.
    let mut wildcard = allow(false);
    wildcard.allowed_names.insert("patrol.*".to_string());
    assert!(normalize_value(lines[0].clone(), &wildcard, IngestMode::Common, Some(PAIR)).is_err());
}

#[test]
fn p03_rejection_table_fixed_reason_no_generic_no_echo() {
    let cases = fixture_lines("rejections.jsonl");
    assert!(cases.len() >= 20);
    for case in cases {
        let expect = case["expect"].as_str().unwrap();
        let note = case["note"].as_str().unwrap();
        let line = serde_json::to_vec(&case["event"]).unwrap();
        let error = normalize_json_line(&line, &allow(true), IngestMode::Common, Some(PAIR))
            .expect_err(note);
        let reason = error
            .profile_reason()
            .unwrap_or_else(|| panic!("{note}: expected profile rejection, got {error:?}"));
        assert_eq!(reason.as_str(), expect, "{note}");
        assert_eq!(error.code(), "profile_rejected");
        // The message carries the fixed reason only, never an input value.
        assert_eq!(error.message(), format!("profile rejection: {expect}"));
    }
}

#[test]
fn p04_blind_public_canary_never_echoed() {
    let canary = random_canary("blindcanary");
    let event = json!({
        "schema": "trace/1", "project": "patrolworks", "repository": "tracepatrol",
        "kind": "log", "event_time": 5,
        "attributes": {
            "tracepatrol.profile": "patrol.v1",
            "tracepatrol.visibility": "blind_public",
            "tracepatrol.card_ref": "cr-0123456789abcdef0123456789abcdef",
            "tracepatrol.stage": "build",
            "patrol.candidate": canary
        }
    });
    let error = normalize(&event).unwrap_err();
    assert_eq!(error.profile_reason(), Some(ProfileReason::VisibilityBlind));
    assert!(!format!("{error} {error:?} {}", error.message()).contains(&canary));
}

#[test]
fn p05_legacy_hash_and_export_byte_identical_to_base_main() {
    let golden: Vec<Value> =
        serde_json::from_str(&fixture_text("legacy_golden.json")).expect("golden");
    let lines = fixture_lines("legacy_events.jsonl");
    assert_eq!(golden.len(), lines.len());
    for (line, expected) in lines.iter().zip(golden) {
        let event = normalize(line).expect("legacy generic path");
        assert_eq!(
            event.canonical_ingress_json().unwrap(),
            expected["canonical"].as_str().unwrap()
        );
        assert_eq!(
            event.ingress_hash().unwrap(),
            expected["hash"].as_str().unwrap()
        );
        let export = event
            .export_value("00000000000000000000000000000000", 1, 2)
            .unwrap();
        assert_eq!(
            serde_json::to_string(&export).unwrap(),
            expected["export_store0_seq1_obs2"].as_str().unwrap()
        );
    }
    // Standalone R6.2 run_id (no exclusive key) stays on the generic path.
    let standalone = normalize(&lines[1]).unwrap();
    assert_eq!(
        standalone.attributes["tracepatrol.run_id"],
        json!("00112233445566778899aabbccddeeff")
    );
    // And an invalid standalone run_id is still a dropped field (event accepted), as in R6.2.
    let mut invalid = lines[1].clone();
    invalid["attributes"]["tracepatrol.run_id"] = json!("bad");
    let event = normalize(&invalid).unwrap();
    assert!(!event.attributes.contains_key("tracepatrol.run_id"));
}

#[test]
fn p06_previously_dropped_keys_not_reclassified() {
    let raw = fixture_lines("legacy_dropped_key.jsonl")[0].clone();
    // Under R6.2 main these keys were dropped and the event accepted; now the raw line is a
    // profile event without profile/visibility and is rejected (never enriched or reclassified).
    let error = normalize(&raw).unwrap_err();
    assert_eq!(
        error.profile_reason(),
        Some(ProfileReason::VisibilityMissing)
    );
}

#[test]
fn p07_export_roundtrip_of_profile_events() {
    let dir = TestDir::new("profile-export");
    let state = dir.state_dir();
    create_state_dir(&state);
    let mut writer = Writer::open(&state).unwrap();
    let mut events = Vec::new();
    for name in ["log_public.jsonl", "metric_gauge.jsonl"] {
        for line in fixture_lines(name) {
            events.push(normalize(&line).unwrap());
        }
    }
    writer.ingest_batch(&events).unwrap();
    drop(writer);
    let reader = Reader::open(&state).unwrap();
    let rows = reader
        .query(0, None, &Filters::default(), 100, None)
        .unwrap();
    assert_eq!(rows.len(), 4);
    let store_id = reader.meta().unwrap().store_id;
    for row in rows {
        let export = row
            .event
            .export_value(&store_id, row.seq, row.observed_at)
            .unwrap();
        let back = normalize_value(export, &allow(true), IngestMode::FromExport, None)
            .expect("profile export re-ingests");
        assert_eq!(
            back.ingress_hash().unwrap(),
            row.event.ingress_hash().unwrap()
        );
    }
}

// ---------------------------------------------------------------- HTTP harness

struct Running {
    addr: std::net::SocketAddr,
    state: PathBuf,
    handle: tokio::task::JoinHandle<()>,
    _dir: TestDir,
}

impl Running {
    async fn start(with_patrol_metrics: bool) -> Self {
        Self::start_with(with_patrol_metrics, DEFAULT_LIMITS).await
    }

    async fn start_with(with_patrol_metrics: bool, limits: tracepatrol::otlp::Limits) -> Self {
        let dir = TestDir::new("profile-http");
        let state = dir.state_dir();
        create_state_dir(&state);
        let config = ServerConfig::new(
            state.clone(),
            allow(with_patrol_metrics),
            TOKEN.as_bytes().to_vec(),
            Some((PAIR.0.to_string(), PAIR.1.to_string())),
            limits,
            BIND.to_string(),
        );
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
            _dir: dir,
        }
    }

    fn rows(&self) -> usize {
        Reader::open(&self.state)
            .unwrap()
            .query(0, None, &Filters::default(), 1000, None)
            .unwrap()
            .len()
    }

    fn next_seq(&self) -> u64 {
        Reader::open(&self.state).unwrap().meta().unwrap().next_seq
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

struct Reply {
    status: u16,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("json body")
    }
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }
}

async fn send(addr: std::net::SocketAddr, raw: Vec<u8>) -> Reply {
    let data = tokio::time::timeout(Duration::from_secs(10), async move {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(&raw).await.unwrap();
        let mut data = Vec::new();
        stream.read_to_end(&mut data).await.unwrap();
        data
    })
    .await
    .expect("request timed out");
    let split = data
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("headers");
    let head = String::from_utf8_lossy(&data[..split]).to_string();
    let mut lines = head.lines();
    let status = lines
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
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
        body: data[split + 4..].to_vec(),
    }
}

fn request(
    addr: std::net::SocketAddr,
    method: &str,
    target: &str,
    token: Option<&str>,
    extra: &[(&str, &str)],
    body: &[u8],
) -> Vec<u8> {
    let mut text = format!("{method} {target} HTTP/1.1\r\n");
    if !extra
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("host"))
    {
        text.push_str(&format!("Host: 127.0.0.1:{}\r\n", addr.port()));
    }
    text.push_str("Connection: close\r\n");
    if let Some(token) = token {
        text.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    for (name, value) in extra {
        text.push_str(&format!("{name}: {value}\r\n"));
    }
    if method == "POST" || !body.is_empty() {
        text.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    text.push_str("\r\n");
    let mut bytes = text.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

async fn post_trace(running: &Running, body: &[u8], extra: &[(&str, &str)]) -> Reply {
    let mut headers = vec![("Content-Type", "application/x-ndjson")];
    headers.extend_from_slice(extra);
    send(
        running.addr,
        request(
            running.addr,
            "POST",
            "/v1/trace",
            Some(TOKEN),
            &headers,
            body,
        ),
    )
    .await
}

async fn post_otlp(running: &Running, path: &str, body: &[u8]) -> Reply {
    send(
        running.addr,
        request(
            running.addr,
            "POST",
            path,
            Some(TOKEN),
            &[("Content-Type", "application/json")],
            body,
        ),
    )
    .await
}

async fn get(
    running: &Running,
    target: &str,
    token: Option<&str>,
    extra: &[(&str, &str)],
) -> Reply {
    send(
        running.addr,
        request(running.addr, "GET", target, token, extra, b""),
    )
    .await
}

async fn counters(running: &Running) -> Value {
    let reply = get(running, "/v1/profile/counters", None, &[]).await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    reply.json()["counters"].clone()
}

// ---------------------------------------------------------------- HTTP probes

#[tokio::test]
async fn p08_trace_accept_replay_duplicate_and_lost_ack() {
    let running = Running::start(true).await;
    let line = ndjson(&fixture_lines("replay_identical.jsonl"));
    let first = post_trace(&running, &line, &[]).await;
    assert_eq!(first.status, 200, "{}", first.text());
    assert_eq!(first.json(), json!({"accepted": 1, "duplicates": 0}));
    // Lost ack: the emitter retries the exact same bytes/id.
    let retry = post_trace(&running, &line, &[]).await;
    assert_eq!(retry.status, 200);
    assert_eq!(retry.json(), json!({"accepted": 0, "duplicates": 1}));
    assert_eq!(running.rows(), 1);
    let counters = counters(&running).await;
    assert_eq!(counters["accepted"], 1);
    assert_eq!(counters["duplicates"], 1);
    assert_eq!(counters["conflict_400"], 0);
}

#[tokio::test]
async fn p09_divergent_same_id_typed_conflict_atomic_no_echo() {
    let running = Running::start(true).await;
    let identical = fixture_lines("replay_identical.jsonl");
    let divergent = fixture_lines("replay_divergent.jsonl");
    assert_eq!(identical[0]["id"], divergent[0]["id"]);
    assert_eq!(
        post_trace(&running, &ndjson(&identical), &[]).await.status,
        200
    );
    let seq_before = running.next_seq();
    let conflict = post_trace(&running, &ndjson(&divergent), &[]).await;
    assert_eq!(conflict.status, 400);
    assert_eq!(
        conflict.headers.get("content-type").map(String::as_str),
        Some("application/json")
    );
    let body = conflict.json();
    assert_eq!(body["error"]["code"], "conflict");
    assert_eq!(body["code"], 3);
    let text = conflict.text();
    let id = divergent[0]["id"].as_str().unwrap();
    assert!(!text.contains(id) && !text.contains("spec-review") && !text.contains(TOKEN));
    assert_eq!(running.next_seq(), seq_before);
    assert_eq!(running.rows(), 1);
    // Mixed batch: 1 brand-new valid event + 1 conflicting line -> 400, zero persisted.
    let fresh = fixture_lines("log_public.jsonl");
    let batch = post_trace(
        &running,
        &ndjson(&[fresh[0].clone(), divergent[0].clone()]),
        &[],
    )
    .await;
    assert_eq!(batch.status, 400);
    assert_eq!(batch.json()["error"]["code"], "conflict");
    assert_eq!(running.rows(), 1, "atomic batch: valid line not persisted");
    assert_eq!(running.next_seq(), seq_before);
    assert_eq!(counters(&running).await["conflict_400"], 2);
    // Other 400s stay generic (no discriminator).
    let generic = post_trace(&running, b"{not json}\n", &[]).await;
    assert_eq!(generic.status, 400);
    assert!(generic.json().get("error").is_none());
}

#[tokio::test]
async fn p10_multi_metric_distinct_ids_and_old_replay() {
    let running = Running::start(true).await;
    let metrics = fixture_lines("metric_gauge.jsonl");
    let reply = post_trace(&running, &ndjson(&metrics), &[]).await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    assert_eq!(reply.json(), json!({"accepted": 3, "duplicates": 0}));
    // Legacy events (no exclusive keys) replay as duplicates with their old hashes.
    let legacy = ndjson(&fixture_lines("legacy_events.jsonl"));
    assert_eq!(
        post_trace(&running, &legacy, &[]).await.json(),
        json!({"accepted": 3, "duplicates": 0})
    );
    assert_eq!(
        post_trace(&running, &legacy, &[]).await.json(),
        json!({"accepted": 0, "duplicates": 3})
    );
}

#[tokio::test]
async fn p11_previously_dropped_key_replay_conflicts_not_enriched() {
    let running = Running::start(true).await;
    let golden: Vec<Value> =
        serde_json::from_str(&fixture_text("legacy_dropped_key_golden.json")).unwrap();
    // What an R6.2 store holds for the raw line (stage/card_ref dropped).
    let stored: Value = serde_json::from_str(golden[0]["canonical"].as_str().unwrap()).unwrap();
    assert_eq!(
        post_trace(&running, &ndjson(&[stored]), &[]).await.status,
        200
    );
    // Replaying the original raw line is a profile rejection (not a duplicate, not enriched).
    let raw = fixture_lines("legacy_dropped_key.jsonl");
    let reply = post_trace(&running, &ndjson(&raw), &[]).await;
    assert_eq!(reply.status, 400);
    assert!(reply.json().get("error").is_none());
    // Replaying the same id now as a complete profile event diverges -> typed conflict.
    let mut enriched = raw[0].clone();
    enriched["attributes"]["tracepatrol.profile"] = json!("patrol.v1");
    enriched["attributes"]["tracepatrol.visibility"] = json!("public");
    enriched["attributes"]["tracepatrol.run_id"] = json!("00112233445566778899aabbccddeeff");
    let conflict = post_trace(&running, &ndjson(&[enriched]), &[]).await;
    assert_eq!(conflict.status, 400);
    assert_eq!(conflict.json()["error"]["code"], "conflict");
    assert_eq!(running.rows(), 1);
    let counters = counters(&running).await;
    assert_eq!(counters["visibility_missing"], 1);
    assert_eq!(counters["conflict_400"], 1);
}

#[tokio::test]
async fn p12_http_profile_rejections_counted_no_generic_no_echo() {
    let running = Running::start(true).await;
    let cases = fixture_lines("rejections.jsonl");
    let mut expected: HashMap<String, u64> = HashMap::new();
    for case in &cases {
        let reply = post_trace(&running, &ndjson(&[case["event"].clone()]), &[]).await;
        assert_eq!(reply.status, 400, "{}", case["note"]);
        assert_eq!(
            reply.json(),
            json!({"code": 3, "message": "invalid trace event"}),
            "{}",
            case["note"]
        );
        *expected
            .entry(case["expect"].as_str().unwrap().to_string())
            .or_default() += 1;
    }
    assert_eq!(
        running.rows(),
        0,
        "nothing admitted through the generic path"
    );
    let counters = counters(&running).await;
    for (reason, count) in expected {
        assert_eq!(counters[reason.as_str()], count, "{reason}");
    }
    assert_eq!(counters["accepted"], 0);
}

#[tokio::test]
async fn p13_invalid_run_id_counted_before_context_and_header_card_forbidden() {
    let running = Running::start(true).await;
    let mut line = fixture_lines("log_public.jsonl")[0].clone();
    line["attributes"]["tracepatrol.run_id"] = json!("zz");
    let reply = post_trace(&running, &ndjson(&[line]), &[]).await;
    assert_eq!(reply.status, 400);
    // A raw card id injected by header into a profile event is forbidden, not silently kept.
    let clean = fixture_lines("log_public.jsonl");
    let header = post_trace(&running, &ndjson(&clean), &[("X-Tracepatrol-Card", "42")]).await;
    assert_eq!(header.status, 400);
    // An invalid run_id supplied by header is not silently dropped from a profile event.
    let header_run = post_trace(
        &running,
        &ndjson(&clean),
        &[("X-Tracepatrol-Run-Id", "nothex")],
    )
    .await;
    assert_eq!(header_run.status, 400);
    let snapshot = counters(&running).await;
    assert_eq!(snapshot["run_id_invalid"], 2);
    assert_eq!(snapshot["attr_forbidden"], 1);
    assert_eq!(running.rows(), 0);
    // run_id is required but may come from a valid header context source.
    let mut no_run = fixture_lines("log_public.jsonl")[0].clone();
    no_run["attributes"]
        .as_object_mut()
        .unwrap()
        .remove("tracepatrol.run_id");
    let missing = post_trace(&running, &ndjson(&[no_run.clone()]), &[]).await;
    assert_eq!(missing.status, 400);
    assert_eq!(counters(&running).await["run_id_invalid"], 3);
    let via_header = post_trace(
        &running,
        &ndjson(&[no_run]),
        &[("X-Tracepatrol-Run-Id", "ffeeddccbbaa99887766554433221100")],
    )
    .await;
    assert_eq!(via_header.status, 200, "{}", via_header.text());
    // Unknown header harness is never mapped to `other` for a profile event.
    let mut other = fixture_lines("log_public.jsonl")[0].clone();
    other["id"] = json!("dd00000000000000000000000000000d");
    other.as_object_mut().unwrap().remove("harness");
    let unknown = post_trace(
        &running,
        &ndjson(&[other.clone()]),
        &[("X-Tracepatrol-Harness", "mystery")],
    )
    .await;
    assert_eq!(unknown.status, 400);
    let known = post_trace(
        &running,
        &ndjson(&[other]),
        &[("X-Tracepatrol-Harness", "codex")],
    )
    .await;
    assert_eq!(known.status, 200, "{}", known.text());
    let bad_actor = post_trace(
        &running,
        &ndjson(&fixture_lines("replay_identical.jsonl")),
        &[("X-Tracepatrol-Actor", "robot")],
    )
    .await;
    assert_eq!(bad_actor.status, 400);
    assert_eq!(counters(&running).await["shape_invalid"], 2);
    assert_eq!(running.rows(), 2);
    // Legacy run_id standalone (and unknown legacy header harness) still accepted generically.
    let legacy = ndjson(&fixture_lines("legacy_events.jsonl")[1..2]);
    assert_eq!(post_trace(&running, &legacy, &[]).await.status, 200);
}

#[tokio::test]
async fn p14_otlp_profile_normalization_and_counters() {
    let running = Running::start(true).await;
    let logs = post_otlp(
        &running,
        "/v1/logs",
        fixture_text("otlp_logs.json").as_bytes(),
    )
    .await;
    assert_eq!(logs.status, 200, "{}", logs.text());
    assert_eq!(logs.json()["partialSuccess"]["rejectedLogRecords"], "4");
    let metrics = post_otlp(
        &running,
        "/v1/metrics",
        fixture_text("otlp_metrics.json").as_bytes(),
    )
    .await;
    assert_eq!(metrics.status, 200, "{}", metrics.text());
    assert_eq!(metrics.json()["partialSuccess"]["rejectedDataPoints"], "1");
    let rows = Reader::open(&running.state)
        .unwrap()
        .query(0, None, &Filters::default(), 100, None)
        .unwrap();
    assert_eq!(rows.len(), 2);
    let log = &rows[0].event;
    assert_eq!(log.harness.as_deref(), Some("codex"));
    assert_eq!(log.attributes["tracepatrol.stage"], json!("dispatch"));
    assert_eq!(log.attributes["tracepatrol.issue"], json!(92));
    assert_eq!(
        rows[1].event.metric_name.as_deref(),
        Some("patrol.card.duration_ms")
    );
    let counters = counters(&running).await;
    assert_eq!(counters["stage_invalid"], 1);
    assert_eq!(counters["run_id_invalid"], 1);
    assert_eq!(counters["visibility_blind"], 1);
    assert_eq!(counters["metric_invalid"], 1);
    assert_eq!(
        counters["shape_invalid"], 1,
        "invalid record actor not silently dropped"
    );
    assert_eq!(counters["accepted"], 2);
    // A profile key on the OTLP resource is not part of the shape: records are rejected.
    let mut doc: Value = serde_json::from_str(&fixture_text("otlp_logs.json")).unwrap();
    doc["resourceLogs"][0]["resource"]["attributes"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key": "tracepatrol.stage", "value": {"stringValue": "build"}}));
    let reply = post_otlp(&running, "/v1/logs", doc.to_string().as_bytes()).await;
    assert_eq!(reply.status, 400);
    assert_eq!(running.rows(), 2);
    // An invalid header run_id is not silently dropped from OTLP profile records either.
    let header_run = send(
        running.addr,
        request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            &[
                ("Content-Type", "application/json"),
                ("X-Tracepatrol-Run-Id", "nothex"),
            ],
            fixture_text("otlp_logs.json").as_bytes(),
        ),
    )
    .await;
    assert_eq!(header_run.status, 400, "{}", header_run.text());
    assert_eq!(running.rows(), 2);
}

#[tokio::test]
async fn p15_capabilities_static_and_health_preserved() {
    let running = Running::start(true).await;
    let caps = get(&running, "/capabilities", None, &[]).await;
    assert_eq!(caps.status, 200);
    assert_eq!(
        caps.json(),
        json!({
            "schema": "tracepatrol.capabilities/1",
            "service": "tracepatrol",
            "protocol": "trace/1",
            "schema_version": 1,
            "capabilities": [
                "trace.ingest.http.ndjson", "trace.query.export", "flow.stage.v1",
                "flow.card_ref.v1", "patrol.profile.v1"
            ]
        })
    );
    assert!(!caps.text().contains(TOKEN));
    let health = get(&running, "/healthz", None, &[]).await;
    assert_eq!(
        (health.status, health.body.as_slice()),
        (200, &b"{\"status\":\"ok\"}"[..])
    );
    let ready = get(&running, "/readyz", None, &[]).await;
    assert_eq!(
        (ready.status, ready.body.as_slice()),
        (200, &b"{\"status\":\"ready\"}"[..])
    );
    for target in ["/capabilities", "/v1/profile/counters"] {
        let host = get(&running, target, None, &[("Host", "example.com")]).await;
        assert_eq!(host.status, 403);
        let origin = get(&running, target, None, &[("Origin", "http://127.0.0.1")]).await;
        assert_eq!(origin.status, 403);
        let post = send(
            running.addr,
            request(running.addr, "POST", target, Some(TOKEN), &[], b""),
        )
        .await;
        assert_eq!(post.status, 405);
    }
}

#[tokio::test]
async fn p16_preflight_auth_read_only_no_echo() {
    let running = Running::start(true).await;
    let ok_target = "/v1/preflight?project=patrolworks&repository=tracepatrol";
    let seq_before = running.next_seq();
    let ok = get(&running, ok_target, Some(TOKEN), &[]).await;
    assert_eq!(ok.status, 200, "{}", ok.text());
    assert_eq!(
        ok.json(),
        json!({
            "ready": true, "profile": "patrol.v1",
            "capabilities": [
                "trace.ingest.http.ndjson", "trace.query.export", "flow.stage.v1",
                "flow.card_ref.v1", "patrol.profile.v1"
            ],
            "pair_allowed": true, "metric_names_allowed": true
        })
    );
    let missing_pair = get(
        &running,
        "/v1/preflight?project=patrolworks&repository=unknownrepo",
        Some(TOKEN),
        &[],
    )
    .await;
    assert_eq!(missing_pair.json()["pair_allowed"], false);
    assert_eq!(missing_pair.json()["ready"], false);
    assert!(!missing_pair.text().contains("unknownrepo"));
    let no_token = get(&running, ok_target, None, &[]).await;
    assert_eq!(no_token.status, 401);
    let wrong = get(&running, ok_target, Some("wrongtoken0123456789"), &[]).await;
    assert_eq!(wrong.status, 401);
    assert!(!wrong.text().contains("wrongtoken"));
    let origin = get(&running, ok_target, Some(TOKEN), &[("Origin", "http://x")]).await;
    assert_eq!(origin.status, 403);
    let host = get(&running, ok_target, Some(TOKEN), &[("Host", "localhost")]).await;
    assert_eq!(host.status, 403);
    for bad in [
        "/v1/preflight",
        "/v1/preflight?project=patrolworks",
        "/v1/preflight?project=patrolworks&repository=tracepatrol&x=1",
        "/v1/preflight?project=patrolworks&project=patrolworks&repository=tracepatrol",
        "/v1/preflight?project=Patrol%20works&repository=tracepatrol",
    ] {
        assert_eq!(
            get(&running, bad, Some(TOKEN), &[]).await.status,
            400,
            "{bad}"
        );
    }
    for reply in [&ok, &missing_pair, &no_token, &wrong, &origin, &host] {
        assert!(!reply.text().contains(TOKEN));
    }
    assert_eq!(running.next_seq(), seq_before, "preflight never writes");
    assert_eq!(running.rows(), 0);

    let unconfigured = Running::start(false).await;
    let reply = get(&unconfigured, ok_target, Some(TOKEN), &[]).await;
    assert_eq!(reply.json()["metric_names_allowed"], false);
    assert_eq!(reply.json()["ready"], false);
    assert_eq!(reply.json()["pair_allowed"], true);
}

#[tokio::test]
async fn p17_counters_fixed_schema_no_values() {
    let running = Running::start(true).await;
    let canary = random_canary("countercanary");
    let mut line = fixture_lines("log_public.jsonl")[0].clone();
    line["attributes"]["tracepatrol.stage"] = json!(canary.clone());
    assert_eq!(
        post_trace(&running, &ndjson(&[line]), &[]).await.status,
        400
    );
    let reply = get(&running, "/v1/profile/counters", None, &[]).await;
    assert_eq!(reply.status, 200);
    let body = reply.json();
    assert_eq!(body["schema"], "tracepatrol.profile_counters/1");
    let keys: Vec<&str> = body["counters"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    let mut expected = vec![
        "accepted",
        "attr_forbidden",
        "attr_unknown",
        "card_ref_invalid",
        "conflict_400",
        "duplicates",
        "metric_invalid",
        "profile_missing",
        "profile_unknown",
        "run_id_invalid",
        "shape_invalid",
        "stage_invalid",
        "visibility_blind",
        "visibility_missing",
        "visibility_unknown",
    ];
    expected.sort();
    assert_eq!(keys, expected);
    assert_eq!(body["counters"]["stage_invalid"], 1);
    assert_eq!(body.as_object().unwrap().len(), 2);
    let text = reply.text();
    assert!(!text.contains(&canary) && !text.contains(TOKEN) && !text.contains("patrolworks"));
}

// ---------------------------------------------------------------- r2 probes (codex r1 B1-B4)

fn otlp_scope_proto(scope_key: Option<(&str, &str)>, records: usize) -> Vec<u8> {
    use prost::Message;
    use tracepatrol::otlp::generated::opentelemetry::proto::collector::logs::v1::ExportLogsServiceRequest;
    use tracepatrol::otlp::generated::opentelemetry::proto::common::v1::{
        any_value, AnyValue, InstrumentationScope, KeyValue,
    };
    use tracepatrol::otlp::generated::opentelemetry::proto::logs::v1::{
        LogRecord, ResourceLogs, ScopeLogs,
    };
    use tracepatrol::otlp::generated::opentelemetry::proto::resource::v1::Resource;
    let kv = |key: &str, value: &str| KeyValue {
        key: key.to_string(),
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(value.to_string())),
        }),
        key_strindex: 0,
    };
    let record = |n: u64| LogRecord {
        time_unix_nano: 1_700_000_000_000_006_000 + n,
        attributes: vec![kv("tracepatrol.step", "build")],
        ..Default::default()
    };
    ExportLogsServiceRequest {
        resource_logs: vec![ResourceLogs {
            resource: Some(Resource {
                attributes: vec![
                    kv("tracepatrol.project", "patrolworks"),
                    kv("tracepatrol.repository", "tracepatrol"),
                ],
                ..Default::default()
            }),
            scope_logs: vec![
                ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "synthetic".into(),
                        attributes: scope_key
                            .map(|(key, value)| vec![kv(key, value)])
                            .unwrap_or_default(),
                        ..Default::default()
                    }),
                    log_records: (0..records as u64).map(record).collect(),
                    ..Default::default()
                },
                ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "legacy".into(),
                        ..Default::default()
                    }),
                    log_records: vec![record(100)],
                    ..Default::default()
                },
            ],
            ..Default::default()
        }],
    }
    .encode_to_vec()
}

#[tokio::test]
async fn p18_otlp_scope_exclusive_key_rejects_records_json_and_protobuf() {
    let running = Running::start(true).await;
    // JSON: blind key on the instrumentation scope; the record itself has no exclusive key.
    let reply = post_otlp(
        &running,
        "/v1/logs",
        fixture_text("otlp_scope_blind.json").as_bytes(),
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    assert_eq!(reply.json()["partialSuccess"]["rejectedLogRecords"], "1");
    assert_eq!(running.rows(), 1, "only the legacy-scope record is stored");
    // Protobuf: same bypass attempt, 2 records under the flagged scope.
    let body = otlp_scope_proto(Some(("tracepatrol.visibility", "blind_public")), 2);
    let proto = send(
        running.addr,
        request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            &[("Content-Type", "application/x-protobuf")],
            &body,
        ),
    )
    .await;
    assert_eq!(proto.status, 200);
    assert_eq!(running.rows(), 2);
    // Control: a scope without exclusive keys keeps the legacy path intact.
    let control = otlp_scope_proto(None, 2);
    let control_reply = send(
        running.addr,
        request(
            running.addr,
            "POST",
            "/v1/logs",
            Some(TOKEN),
            &[("Content-Type", "application/x-protobuf")],
            &control,
        ),
    )
    .await;
    assert_eq!(control_reply.status, 200);
    assert_eq!(running.rows(), 5);
    assert_eq!(counters(&running).await["shape_invalid"], 3);
}

#[tokio::test]
async fn p19_otlp_resource_and_header_harness_exact_for_profile() {
    let running = Running::start(true).await;
    let mut doc: Value = serde_json::from_str(&fixture_text("otlp_logs.json")).unwrap();
    for attr in doc["resourceLogs"][0]["resource"]["attributes"]
        .as_array_mut()
        .unwrap()
    {
        if attr["key"] == "tracepatrol.harness" {
            attr["value"] = json!({"stringValue": "mystery"});
        }
    }
    let reply = post_otlp(&running, "/v1/logs", doc.to_string().as_bytes()).await;
    assert_eq!(reply.status, 400, "every profile record rejected");
    assert_eq!(running.rows(), 0);
    // Header harness/actor checks use a resource WITHOUT harness (no resource/header conflict).
    let mut no_harness: Value = serde_json::from_str(&fixture_text("otlp_logs.json")).unwrap();
    no_harness["resourceLogs"][0]["resource"]["attributes"]
        .as_array_mut()
        .unwrap()
        .retain(|attr| attr["key"] != "tracepatrol.harness");
    for (name, value) in [
        ("X-Tracepatrol-Harness", "mystery"),
        ("X-Tracepatrol-Actor", "robot"),
    ] {
        let header = send(
            running.addr,
            request(
                running.addr,
                "POST",
                "/v1/logs",
                Some(TOKEN),
                &[("Content-Type", "application/json"), (name, value)],
                no_harness.to_string().as_bytes(),
            ),
        )
        .await;
        assert_eq!(header.status, 400, "{name}: {}", header.text());
        assert_eq!(running.rows(), 0);
    }
    // OTLP resource run_id is an accepted source for the required run_id.
    let ok = post_otlp(
        &running,
        "/v1/logs",
        fixture_text("otlp_logs.json").as_bytes(),
    )
    .await;
    assert_eq!(ok.status, 200);
    let rows = Reader::open(&running.state)
        .unwrap()
        .query(0, None, &Filters::default(), 10, None)
        .unwrap();
    assert_eq!(
        rows[0].event.attributes["tracepatrol.run_id"],
        json!("00112233445566778899aabbccddeeff")
    );
}

fn span(id: Option<&str>, duration: u64, status: Option<&str>) -> Value {
    let mut value = json!({
        "schema": "trace/1", "project": "patrolworks", "repository": "tracepatrol",
        "kind": "span", "event_time": 1_700_000_000_000_007_000u64,
        "trace_id": "0123456789abcdef0123456789abcdef", "span_id": "0123456789abcdef",
        "duration_ms": duration
    });
    if let Some(id) = id {
        value["id"] = json!(id);
    }
    if let Some(status) = status {
        value["status"] = json!(status);
    }
    value
}

#[tokio::test]
async fn p20_span_same_id_divergent_typed_conflict_merge_preserved() {
    let running = Running::start(true).await;
    let id = "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";
    assert_eq!(
        post_trace(&running, &ndjson(&[span(Some(id), 10, None)]), &[])
            .await
            .status,
        200
    );
    // Identical replay -> duplicate.
    assert_eq!(
        post_trace(&running, &ndjson(&[span(Some(id), 10, None)]), &[])
            .await
            .json(),
        json!({"accepted": 0, "duplicates": 1})
    );
    // Allowed monotone merge (unset -> ok) under the same id stays accepted.
    assert_eq!(
        post_trace(&running, &ndjson(&[span(Some(id), 10, Some("ok"))]), &[])
            .await
            .json(),
        json!({"accepted": 1, "duplicates": 0})
    );
    let seq = running.next_seq();
    // Same id + same span identity, divergent duration -> typed conflict, zero effect.
    let divergent = post_trace(&running, &ndjson(&[span(Some(id), 11, Some("ok"))]), &[]).await;
    assert_eq!(divergent.status, 400);
    assert_eq!(divergent.json()["error"]["code"], "conflict");
    assert!(!divergent.text().contains(id));
    // Forbidden status transition under the same id -> typed conflict.
    let regress = post_trace(&running, &ndjson(&[span(Some(id), 10, Some("error"))]), &[]).await;
    assert_eq!(regress.json()["error"]["code"], "conflict");
    // Atomic batch: fresh log + span conflict -> nothing persisted.
    let fresh = fixture_lines("log_public.jsonl");
    let batch = post_trace(
        &running,
        &ndjson(&[fresh[0].clone(), span(Some(id), 12, Some("ok"))]),
        &[],
    )
    .await;
    assert_eq!(batch.json()["error"]["code"], "conflict");
    assert_eq!(running.next_seq(), seq);
    assert_eq!(running.rows(), 1);
    // Span conflict WITHOUT id stays generic (no discriminator).
    let no_id = post_trace(&running, &ndjson(&[span(None, 99, Some("ok"))]), &[]).await;
    assert_eq!(no_id.status, 400);
    assert!(no_id.json().get("error").is_none());
    assert_eq!(counters(&running).await["conflict_400"], 3);
}

#[tokio::test]
async fn p21_new_gets_honor_lowered_response_cap_health_unchanged() {
    let mut limits = DEFAULT_LIMITS;
    limits.max_response_bytes = 64;
    let running = Running::start_with(true, limits).await;
    assert_eq!(get(&running, "/capabilities", None, &[]).await.status, 503);
    assert_eq!(
        get(&running, "/v1/profile/counters", None, &[])
            .await
            .status,
        503
    );
    let preflight = get(
        &running,
        "/v1/preflight?project=patrolworks&repository=tracepatrol",
        Some(TOKEN),
        &[],
    )
    .await;
    assert_eq!(preflight.status, 503);
    let health = get(&running, "/healthz", None, &[]).await;
    assert_eq!(
        (health.status, health.body.as_slice()),
        (200, &b"{\"status\":\"ok\"}"[..])
    );
}
