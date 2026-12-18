mod common;

use std::fs;

use common::*;
use tracepatrol::config::AllowConfig;
use tracepatrol::store::{Filters, Reader, Writer};
use tracepatrol::trace1::{normalize_json_line, IngestMode};

#[test]
fn scanner_positive_control_fixture_separate() {
    let canary_raw = random_canary("canarypositive");
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).unwrap();
    let canary = Canary::new("positive", canary_raw.into_bytes(), &key);
    for (kind, variant) in &canary.variants {
        let hits = scan_bytes("positive", variant, std::slice::from_ref(&canary));
        assert!(
            hits.iter().any(|hit| hit.ends_with(&format!(":{kind}"))),
            "scanner missed variant kind {kind}"
        );
    }
    assert!(scan_bytes(
        "clean",
        b"clean fixture without canaries",
        std::slice::from_ref(&canary)
    )
    .is_empty());
}

#[test]
fn canary_redaction_surfaces_db_wal_shm_export_stdout_stderr_and_rejected() {
    let dir = TestDir::new("canary-surfaces");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["patrolworks:tracepatrol"]);
    write_allowlists(&state, &["name safe-log"]);

    let raw_canary = random_canary("secretc");
    let mut hmac_key = [0u8; 32];
    getrandom::fill(&mut hmac_key).unwrap();
    let canary = Canary::new("canary", raw_canary.clone().into_bytes(), &hmac_key);
    let canaries = vec![canary.clone()];
    let variant = |kind: &str| -> String {
        let (_, bytes) = canary
            .variants
            .iter()
            .find(|(label, _)| *label == kind)
            .unwrap();
        String::from_utf8_lossy(bytes).to_string()
    };
    let line = serde_json::json!({
        "schema": "trace/1",
        "project": "patrolworks",
        "repository": "tracepatrol",
        "kind": "log",
        "event_time": 1000,
        "tokens": {"input": 1, "output": 2},
        "name": raw_canary,
        "session_id": raw_canary,
        "terminal": raw_canary,
        "prompt": raw_canary,
        "messages": [raw_canary],
        "body": variant("hex_lower"),
        "tool_args": variant("base64_pad"),
        "result": variant("percent_upper"),
        "opaque": variant("base64_unpadded"),
        "note": variant("sha256_lower"),
        "signature": variant("hmac_lower"),
        "attributes": {
            "token": raw_canary,
            "Authorization": variant("hex_lower"),
            "api-key": variant("base64_pad"),
            "gen_ai.prompt": raw_canary,
            "unknown": raw_canary,
            "tool.name": "safe-tool",
            "gen_ai.request.model": raw_canary,
            "gen_ai.usage.input_tokens": "3",
            "nested": {"inner": raw_canary},
            "list": [raw_canary]
        }
    })
    .to_string();

    let args = vec![
        "ingest",
        "--state-dir",
        state.to_str().unwrap(),
        "--project",
        "patrolworks",
        "--repository",
        "tracepatrol",
        "--allow-pair",
        "patrolworks:tracepatrol",
        "--allow-name",
        "safe-tool",
    ];
    assert_clean("argv", args.join(" ").as_bytes(), &canaries);
    let output = run_bin(&args, line.as_bytes());
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_outputs_clean("ingest", &output, &canaries);
    scan_state_dir("state-after-ingest", &state, &canaries);

    let query = run_bin(&["query", "--state-dir", state.to_str().unwrap()], b"");
    assert!(query.status.success());
    assert_outputs_clean("query", &query, &canaries);
    let rows = json_lines(&String::from_utf8_lossy(&query.stdout));
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["tokens"]["input"], 1);
    assert_eq!(rows[0]["attributes"]["gen_ai.usage.input_tokens"], 3);
    assert!(rows[0].get("name").is_none());
    assert!(rows[0].get("session_id").is_none());
    assert!(rows[0].get("terminal").is_none());

    let export = run_bin(&["export", "--state-dir", state.to_str().unwrap()], b"");
    assert!(export.status.success());
    assert_outputs_clean("export", &export, &canaries);

    // Live WAL/SHM/DB scan while the writer holds the lock and reader is read-only.
    let writer_dir = TestDir::new("canary-live");
    let writer_state = writer_dir.state_dir();
    write_allowed_pairs(&writer_state, &["patrolworks:tracepatrol"]);
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    config.allowed_names.insert("safe-tool".to_string());
    let event = normalize_json_line(
        line.as_bytes(),
        &config,
        IngestMode::Common,
        Some(("patrolworks", "tracepatrol")),
    )
    .unwrap();
    assert!(!event.canonical_ingress_json().unwrap().contains("secretc"));
    let mut writer = Writer::open(&writer_state).unwrap();
    writer.ingest_batch(std::slice::from_ref(&event)).unwrap();
    // New file write forces WAL activity while writer stays alive.
    writer.ingest_batch(std::slice::from_ref(&event)).unwrap();
    for name in ["trace.db", "trace.db-wal", "trace.db-shm", "writer.lock"] {
        let path = writer_state.join(name);
        assert!(path.exists(), "expected live state file {name}");
        assert_clean(name, &fs::read(&path).unwrap(), &canaries);
    }
    let reader = Reader::open(&writer_state).unwrap();
    let stored = reader
        .query(0, None, &Filters::default(), 10, None)
        .unwrap();
    assert_eq!(stored.len(), 2);
    for row in &stored {
        let value = row
            .event
            .export_value(&reader.meta().unwrap().store_id, row.seq, row.observed_at)
            .unwrap();
        assert_clean(
            "live.export",
            tracepatrol::canonical::canonical_json(&value)
                .unwrap()
                .as_bytes(),
            &canaries,
        );
    }
    drop(writer);
    scan_state_dir("state-after-writer", &writer_state, &canaries);

    // Rejected inputs containing the canary produce sanitized errors and zero persistence.
    let rejected_dir = TestDir::new("canary-rejected");
    let rejected_state = rejected_dir.state_dir();
    write_allowed_pairs(&rejected_state, &["patrolworks:tracepatrol"]);
    let bad_kind = serde_json::json!({
        "schema": "trace/1",
        "project": "patrolworks",
        "repository": "tracepatrol",
        "kind": format!("bad{raw_canary}"),
        "event_time": 1,
    })
    .to_string();
    let rejected = run_bin(
        &[
            "ingest",
            "--state-dir",
            rejected_state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
        ],
        bad_kind.as_bytes(),
    );
    assert!(!rejected.status.success());
    assert_outputs_clean("rejected", &rejected, &canaries);
    scan_state_dir("rejected-state", &rejected_state, &canaries);

    // Metric name outside allowlist is a permanent rejection with sanitized error and zero rows.
    let bad_metric = serde_json::json!({
        "schema": "trace/1",
        "project": "patrolworks",
        "repository": "tracepatrol",
        "kind": "metric",
        "event_time": 1,
        "metric_name": raw_canary,
        "instrument": "gauge",
        "value": "1",
    })
    .to_string();
    let rejected = run_bin(
        &[
            "ingest",
            "--state-dir",
            rejected_state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
        ],
        bad_metric.as_bytes(),
    );
    assert_eq!(error_code(&rejected), "rejected");
    assert_outputs_clean("metric-rejected", &rejected, &canaries);
    let doctor = run_bin(
        &["doctor", "--state-dir", rejected_state.to_str().unwrap()],
        b"",
    );
    assert!(!doctor.status.success());
    assert_outputs_clean("doctor-missing-db", &doctor, &canaries);
    assert_clean(
        "argv-self",
        std::env::args().collect::<Vec<_>>().join(" ").as_bytes(),
        &canaries,
    );
}

#[test]
fn project_repository_pair_and_allowlist_boundary_drop_or_reject() {
    let dir = TestDir::new("pair-redaction");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["patrolworks:tracepatrol", "patrolworks:patrol"]);
    let raw_canary = random_canary("pairc");
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).unwrap();
    let canary = Canary::new("paircanary", raw_canary.clone().into_bytes(), &key);
    let canaries = vec![canary];

    // Pair outside allowed_pairs -> rejected zero and sanitized.
    let bad_pair = serde_json::json!({
        "schema": "trace/1",
        "project": "patrolworks",
        "repository": raw_canary,
        "kind": "log",
        "event_time": 1,
    })
    .to_string();
    let rejected = run_bin(
        &[
            "ingest",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            &raw_canary,
            "--allow-pair",
            "patrolworks:tracepatrol",
        ],
        bad_pair.as_bytes(),
    );
    assert_eq!(error_code(&rejected), "rejected");
    assert_outputs_clean("pair-rejected", &rejected, &canaries);

    // Missing flags common ingest -> usage error zero.
    let missing = run_bin(
        &[
            "ingest",
            "--state-dir",
            state.to_str().unwrap(),
            "--allow-pair",
            "patrolworks:tracepatrol",
        ],
        r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1}"#.as_bytes(),
    );
    assert_eq!(error_code(&missing), "usage");

    // Allowed key with a value outside its named allowlist is dropped before hash/DB.
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    config.add_pair("patrolworks:patrol").unwrap();
    config.allowed_names.insert("allowed-model".to_string());
    let line = serde_json::json!({
        "schema": "trace/1",
        "project": "patrolworks",
        "repository": "tracepatrol",
        "kind": "log",
        "event_time": 1,
        "name": raw_canary,
        "tool": raw_canary,
        "session_id": raw_canary,
        "terminal": raw_canary,
        "attributes": {
            "gen_ai.request.model": raw_canary,
            "tool.name": raw_canary,
            "http.route": raw_canary,
            "tracepatrol.project": raw_canary,
            "tracepatrol.repository": raw_canary,
            "tracepatrol.session_id": raw_canary,
            "tracepatrol.terminal": raw_canary,
            "tool.outcome": "ok",
            "http.request.method": "GET"
        }
    })
    .to_string();
    let event = normalize_json_line(
        line.as_bytes(),
        &config,
        IngestMode::Common,
        Some(("patrolworks", "tracepatrol")),
    )
    .unwrap();
    let canonical = event.canonical_ingress_json().unwrap();
    assert_clean("canonical", canonical.as_bytes(), &canaries);
    assert!(canonical.contains("tool.outcome"));
    assert!(canonical.contains("http.request.method"));
}

#[test]
fn duplicate_repository_config_and_allowlist_file_permissions_rejected() {
    let dir = TestDir::new("config-security");
    let state = dir.state_dir();
    create_state_dir(&state);
    write_0600(
        &state.join("allowed_pairs"),
        b"patrolworks:tracepatrol\nother:tracepatrol\n",
    );
    let output = run_bin(
        &[
            "ingest",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
        ],
        b"",
    );
    assert_eq!(error_code(&output), "invalid_config");

    fs::set_permissions(
        state.join("allowed_pairs"),
        std::os::unix::fs::PermissionsExt::from_mode(0o644),
    )
    .unwrap();
    let output = run_bin(
        &[
            "ingest",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
        ],
        b"",
    );
    assert_eq!(error_code(&output), "rejected");
}
