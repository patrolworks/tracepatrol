mod common;

use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use common::*;
use serde_json::Value;
use tracepatrol::config::AllowConfig;
use tracepatrol::otlp::json as otlp_json;
use tracepatrol::otlp::model::{normalize_request, ContextLayer, Signal};
use tracepatrol::otlp::{serve, ServerConfig, DEFAULT_LIMITS};
use tracepatrol::store::{Filters, Reader};
use tracepatrol::trace1::{normalize_json_line, IngestMode};

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

struct TestServer {
    addr: SocketAddr,
    state: PathBuf,
    token: String,
    handle: tokio::task::JoinHandle<()>,
    _dir: TestDir,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

fn adapters_allow() -> AllowConfig {
    let mut allow = AllowConfig::default();
    allow.add_pair("patrolworks:tracepatrol").unwrap();
    for name in ["safe-model", "safe-tool", "claude_code.token.usage"] {
        allow.allowed_names.insert(name.to_string());
    }
    allow
}

async fn start_server() -> TestServer {
    let dir = TestDir::new("adapters");
    let state = dir.state_dir();
    create_state_dir(&state);
    let token = random_canary("synthetic-token-");
    write_0600(&state.join("auth.token"), token.as_bytes());
    let config = ServerConfig::new(
        state.clone(),
        adapters_allow(),
        token.as_bytes().to_vec(),
        None,
        DEFAULT_LIMITS,
        "127.0.0.1".to_string(),
    );
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = serve(listener, config).await;
    });
    tokio::time::sleep(Duration::from_millis(30)).await;
    TestServer {
        addr,
        state,
        token,
        handle,
        _dir: dir,
    }
}

fn rows(state: &std::path::Path) -> Vec<tracepatrol::store::StoredEvent> {
    Reader::open(state)
        .unwrap()
        .query(0, None, &Filters::default(), 1000, None)
        .unwrap()
}

fn script(name: &str) -> String {
    format!("{ROOT}/scripts/adapters/{name}")
}

fn read_fixture(name: &str) -> Value {
    let text = fs::read_to_string(format!("{ROOT}/tests/fixtures/adapters/{name}")).unwrap();
    serde_json::from_str(&text).unwrap()
}

#[test]
fn synthetic_fixtures_matrix_and_pipeline_mapping_pii_drop() {
    let manifest = read_fixture("matrix.json");
    assert_eq!(manifest["synthetic"], true);
    assert_eq!(manifest["captured_payload"], false);
    let docs = fs::read_to_string(format!("{ROOT}/docs/ADAPTERS.md")).unwrap();
    let entries = manifest["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 6);
    let harnesses: Vec<&str> = entries
        .iter()
        .map(|entry| entry["harness"].as_str().unwrap())
        .collect();
    for expected in ["claude-code", "codex", "grok", "opencode", "agy", "hc"] {
        assert!(harnesses.contains(&expected));
        assert!(docs.contains(expected), "docs matrix missing {expected}");
    }
    for entry in entries {
        let harness = entry["harness"].as_str().unwrap();
        let version = entry["version"].as_str().unwrap();
        assert!(
            docs.contains(version),
            "docs matrix missing version {version}"
        );
        assert!(
            !entry["mechanism"]
                .as_str()
                .unwrap()
                .to_ascii_lowercase()
                .contains("proxy"),
            "default adapter must not use token proxy"
        );
        assert!(entry["native_otlp_real"].as_str().unwrap().contains("N/A"));
        for fixture in entry["fixtures"].as_array().unwrap() {
            let fixture = fixture.as_str().unwrap();
            let data = read_fixture(fixture);
            assert_eq!(data["synthetic"], true);
            assert_eq!(data["harness"], harness);
            assert_eq!(data["version"], version);
        }
    }

    // Claude synthetic logs fixture through the same OTLP JSON -> trace/1 pipeline.
    let allow = adapters_allow();
    let logs_fixture = read_fixture("claude_logs.json");
    let payload = serde_json::to_vec(&logs_fixture["payload"]).unwrap();
    let decoded = otlp_json::decode(Signal::Logs, &payload, &DEFAULT_LIMITS).unwrap();
    let context = ContextLayer::new();
    let batch = normalize_request(decoded, &allow, None, None, &context).unwrap();
    assert_eq!(batch.events.len(), 2);
    let first = batch.events[0].canonical_ingress_json().unwrap();
    assert!(first.contains(r#""gen_ai.request.model":"safe-model""#));
    assert!(first.contains(r#""tracepatrol.token.type":"cache_read""#));
    assert!(first.contains(r#""tool.name":"safe-tool""#));
    for forbidden in [
        "synthetic-user",
        "synthetic-session",
        "synthetic-prompt",
        "synthetic-body",
        "user.email",
        "session.id",
        "gen_ai.prompt",
    ] {
        assert!(
            !first.contains(forbidden),
            "PII/content leaked: {forbidden}"
        );
    }
    let second = batch.events[1].canonical_ingress_json().unwrap();
    assert!(second.contains("safe-tool"));
    assert!(
        !second.contains("tracepatrol.token.type"),
        "unknown native token must drop"
    );
    assert!(!second.contains("unknown-native-token"));

    // Claude synthetic metrics fixture: exact claude_code.* allowlist mapping, no PII, no sum.
    let metrics_fixture = read_fixture("claude_metrics.json");
    let payload = serde_json::to_vec(&metrics_fixture["payload"]).unwrap();
    let decoded = otlp_json::decode(Signal::Metrics, &payload, &DEFAULT_LIMITS).unwrap();
    let batch = normalize_request(decoded, &allow, None, None, &context).unwrap();
    assert_eq!(batch.events.len(), 3);
    let mut values: Vec<String> = batch
        .events
        .iter()
        .map(|event| event.value.clone().unwrap())
        .collect();
    values.sort();
    assert_eq!(values, vec!["10", "20", "5"]);
    assert!(
        !values.contains(&"30".to_string()),
        "cumulative points must not be summed"
    );
    for (index, event) in batch.events.iter().enumerate() {
        let canonical = event.canonical_ingress_json().unwrap();
        assert!(canonical.contains(r#""metric_name":"claude_code.token.usage""#));
        assert!(canonical.contains(r#""gen_ai.request.model":"safe-model""#));
        assert!(!canonical.contains("synthetic-user"));
        assert!(!canonical.contains("synthetic-session"));
        assert!(!canonical.contains("user.email"));
        match index {
            0 => assert!(canonical.contains(r#""tracepatrol.token.type":"input""#)),
            1 => assert!(canonical.contains(r#""tracepatrol.token.type":"cache_read""#)),
            2 => assert!(!canonical.contains("tracepatrol.token.type")),
            _ => unreachable!(),
        }
    }

    // Flow fixtures for all wrapper-only harnesses normalize as trace/1 with correlation context.
    for harness in ["codex", "grok", "opencode", "agy", "hc"] {
        let data = read_fixture(&format!("flow_{harness}.json"));
        assert_eq!(data["synthetic"], true);
        let events = data["events"].as_array().unwrap();
        assert!(!events.is_empty());
        for event in events {
            let line = tracepatrol::canonical::canonical_json(event).unwrap();
            let normalized = normalize_json_line(
                line.as_bytes(),
                &allow,
                IngestMode::Common,
                Some(("patrolworks", "tracepatrol")),
            )
            .unwrap();
            assert_eq!(normalized.harness.as_deref(), Some(harness));
            assert_eq!(normalized.actor.map(|actor| actor.as_str()), Some("agent"));
            assert_eq!(
                normalized.outcome.map(|outcome| outcome.as_str()),
                Some("ok")
            );
            let canonical = normalized.canonical_ingress_json().unwrap();
            assert!(canonical.contains(r#""tracepatrol.card":7"#));
            assert!(canonical.contains(r#""tracepatrol.run_id""#));
            assert!(canonical.contains(r#""tracepatrol.step""#));
        }
    }
}

fn wrapper_command(wrapper: &str, args: &[&str], envs: &[(&str, &str)]) -> std::process::Output {
    let mut command = Command::new(script(wrapper));
    command.args(args);
    command.env("TRACEPATROL_BIN", env!("CARGO_BIN_EXE_tracepatrol"));
    command.env_remove("TRACEPATROL_RUN_ID");
    command.env_remove("TRACEPATROL_TOKEN");
    for (key, value) in envs {
        command.env(key, value);
    }
    command.output().expect("run wrapper")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrappers_sanitize_env_preserve_exit_code_and_emit_correlated_flow() {
    let server = start_server().await;
    let url = format!("http://127.0.0.1:{}/v1/trace", server.addr.port());
    let state = server.state.to_str().unwrap();
    let dir = TestDir::new("wrapper-child");
    let env_file = dir.path.join("child_env.txt");
    let child_script = dir.path.join("child.sh");
    write_0600(
        &child_script,
        b"#!/bin/sh\nprintf '%s|%s|%s|%s|%s|%s|%s|%s' \"${OTEL_LOG_USER_PROMPTS:-}\" \"${OTEL_LOG_TOOL_DETAILS:-}\" \"${OTEL_LOG_TOOL_CONTENT:-}\" \"${CLAUDE_CODE_ENABLE_TELEMETRY:-}\" \"${TRACEPATROL_TOKEN:-}\" \"${TRACEPATROL_RUN_ID:-}\" \"${OTEL_EXPORTER_OTLP_HEADERS:-}\" \"${OTEL_LOGS_EXPORTER:-}\" > \"$CHILD_ENV_FILE\"\nexit 3\n",
    );
    let env_canary = random_canary("envcanary");
    let header_canary = format!("Bearer {}", random_canary("headercanary"));
    let output = tokio::task::spawn_blocking({
        let url = url.clone();
        let state = state.to_string();
        let env_file = env_file.to_string_lossy().to_string();
        let child_script = child_script.to_string_lossy().to_string();
        let env_canary = env_canary.clone();
        let header_canary = header_canary.clone();
        move || {
            wrapper_command(
                "claude-wrapper.sh",
                &[
                    "--state-dir",
                    &state,
                    "--url",
                    &url,
                    "--project",
                    "patrolworks",
                    "--repository",
                    "tracepatrol",
                    "--allow-pair",
                    "patrolworks:tracepatrol",
                    "--step",
                    "test",
                    "--card",
                    "7",
                    "--",
                    "sh",
                    &child_script,
                ],
                &[
                    ("TRACEPATROL_TOKEN", &env_canary),
                    ("OTEL_EXPORTER_OTLP_HEADERS", &header_canary),
                    ("OTEL_LOGS_EXPORTER", "console"),
                    ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1"),
                    ("CHILD_ENV_FILE", &env_file),
                ],
            )
        }
    })
    .await
    .unwrap();
    assert_eq!(
        output.status.code(),
        Some(3),
        "child exit code must be preserved"
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stdout.contains(&server.token));
    assert!(!stderr.contains(&server.token));
    assert!(!stdout.contains(&env_canary));
    assert!(!stderr.contains(&env_canary));
    assert!(!stdout.contains(&header_canary));
    assert!(!stderr.contains(&header_canary));
    let child_env = fs::read_to_string(&env_file).unwrap();
    let parts: Vec<&str> = child_env.split('|').collect();
    assert_eq!(parts.len(), 8, "child env fields: {child_env}");
    assert_eq!(parts[0], "0");
    assert_eq!(parts[1], "0");
    assert_eq!(parts[2], "0");
    assert_eq!(parts[3], "0");
    assert_eq!(parts[4], "", "TRACEPATROL_TOKEN must not be inherited");
    assert_eq!(parts[5].len(), 32);
    assert!(parts[5]
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    assert_eq!(parts[6], "", "OTEL header overrides must be cleared");
    assert_eq!(parts[7], "", "OTEL exporter overrides must be cleared");
    let run_id = parts[5].to_string();
    let events = rows(&server.state);
    assert_eq!(events.len(), 2);
    for event in &events {
        let canonical = event.event.canonical_ingress_json().unwrap();
        assert_eq!(event.event.harness.as_deref(), Some("claude-code"));
        assert_eq!(event.event.actor.map(|a| a.as_str()), Some("agent"));
        assert!(event.event.attributes.contains_key("tracepatrol.card"));
        assert_eq!(
            event
                .event
                .attributes
                .get("tracepatrol.step")
                .and_then(Value::as_str),
            Some("test")
        );
        assert_eq!(
            event
                .event
                .attributes
                .get("tracepatrol.run_id")
                .and_then(Value::as_str),
            Some(run_id.as_str())
        );
        assert!(!canonical.contains(&server.token));
        assert!(!canonical.contains(&env_canary));
        assert!(!canonical.contains(&header_canary));
    }
    assert_eq!(events[0].event.outcome.map(|o| o.as_str()), Some("unknown"));
    assert_eq!(events[1].event.outcome.map(|o| o.as_str()), Some("error"));
    for store_file in ["trace.db", "trace.db-wal", "trace.db-shm"] {
        let path = server.state.join(store_file);
        if path.exists() {
            let bytes = fs::read(&path).unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains(&server.token));
            assert!(!String::from_utf8_lossy(&bytes).contains(&env_canary));
        }
    }

    // All harness wrappers emit event-only flow events with their harness and correlation.
    let harness_cases = [
        ("claude-wrapper.sh", "claude-code"),
        ("codex-wrapper.sh", "codex"),
        ("grok-wrapper.sh", "grok"),
        ("opencode-wrapper.sh", "opencode"),
        ("agy-wrapper.sh", "agy"),
        ("hc-flow.sh", "hc"),
    ];
    let caller_run = "0123456789abcdef0123456789abcdef";
    for (wrapper, expected_harness) in harness_cases {
        let output = tokio::task::spawn_blocking({
            let url = url.clone();
            let state = state.to_string();
            move || {
                wrapper_command(
                    wrapper,
                    &[
                        "--state-dir",
                        &state,
                        "--url",
                        &url,
                        "--project",
                        "patrolworks",
                        "--repository",
                        "tracepatrol",
                        "--allow-pair",
                        "patrolworks:tracepatrol",
                        "--step",
                        "dispatch",
                        "--run-id",
                        caller_run,
                        "--event-only",
                    ],
                    &[],
                )
            }
        })
        .await
        .unwrap();
        assert!(output.status.success(), "{wrapper} failed");
        let events = rows(&server.state);
        let last = events.last().unwrap();
        assert_eq!(last.event.harness.as_deref(), Some(expected_harness));
        assert_eq!(
            last.event
                .attributes
                .get("tracepatrol.run_id")
                .and_then(Value::as_str),
            Some(caller_run)
        );
    }
    assert_eq!(rows(&server.state).len(), 8);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn claude_headers_helper_reads_0600_file_only_and_never_env_argv() {
    let dir = TestDir::new("claude-helper");
    let state = dir.state_dir();
    create_state_dir(&state);
    let token = random_canary("filetoken");
    let env_canary = random_canary("envtoken");
    write_0600(&state.join("auth.token"), token.as_bytes());
    let helper = script("claude-otel-headers.sh");
    let output = tokio::task::spawn_blocking({
        let helper = helper.clone();
        let state = state.to_string_lossy().to_string();
        let env_canary = env_canary.clone();
        move || {
            Command::new(&helper)
                .args(["--state-dir", &state])
                .env("TRACEPATROL_TOKEN", &env_canary)
                .output()
                .unwrap()
        }
    })
    .await
    .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: Value = serde_json::from_str(stdout.trim()).unwrap();
    let expected = format!("Bearer {token}");
    assert!(
        parsed["Authorization"].as_str() == Some(expected.as_str()),
        "helper must read the 0600 file token"
    );
    assert!(!stdout.contains(&env_canary));
    assert!(!String::from_utf8_lossy(&output.stderr).contains(&token));
    assert!(!String::from_utf8_lossy(&output.stderr).contains(&env_canary));

    fs::set_permissions(
        state.join("auth.token"),
        std::os::unix::fs::PermissionsExt::from_mode(0o644),
    )
    .unwrap();
    let output = Command::new(&helper)
        .args(["--state-dir", state.to_str().unwrap()])
        .env("TRACEPATROL_TOKEN", &env_canary)
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "loose token mode must be rejected"
    );
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("rejected"));
    assert!(!stderr.contains(&token));
    assert!(!stderr.contains(&env_canary));

    // Restore valid mode, then test JSON injection charset rejection.
    write_0600(&state.join("auth.token"), b"bad\"token, \"x\":\"y\"");
    let output = Command::new(&helper)
        .args(["--state-dir", state.to_str().unwrap()])
        .env("TRACEPATROL_TOKEN", &env_canary)
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "non [A-Za-z0-9_-] token must be rejected"
    );
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("rejected"));
    assert!(!stderr.contains(&env_canary));
    assert!(!stderr.contains("bad"));

    // Symlinked auth.token must be rejected even if target is 0600 regular.
    let symlink_dir = TestDir::new("claude-helper-symlink");
    let symlink_state = symlink_dir.state_dir();
    create_state_dir(&symlink_state);
    let target = symlink_state.join("real.token");
    write_0600(&target, token.as_bytes());
    std::os::unix::fs::symlink(&target, symlink_state.join("auth.token")).unwrap();
    let output = Command::new(&helper)
        .args(["--state-dir", symlink_state.to_str().unwrap()])
        .env("TRACEPATROL_TOKEN", &env_canary)
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "symlink auth.token must be rejected"
    );
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("rejected"));
    assert!(!stderr.contains(&token));
    assert!(!stderr.contains(&env_canary));

    fs::remove_file(state.join("auth.token")).unwrap();
    let output = Command::new(&helper)
        .args(["--state-dir", state.to_str().unwrap()])
        .env("TRACEPATROL_TOKEN", &env_canary)
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("not_found"));
    assert!(!String::from_utf8_lossy(&output.stderr).contains(&env_canary));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn emit_total_wall_clock_cap_bounds_max_retries_and_timeout() {
    let server = start_server().await;
    let stall = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let stall_addr = stall.local_addr().unwrap();
    let stall_task = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((stream, _)) = stall.accept().await {
            held.push(stream);
            if held.len() >= 12 {
                break;
            }
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    });
    let url = format!("http://127.0.0.1:{}/v1/trace", stall_addr.port());
    let state = server.state.to_string_lossy().to_string();
    let event = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1000}"#;
    let started = std::time::Instant::now();
    let output = tokio::task::spawn_blocking(move || {
        let args = [
            "emit",
            "--state-dir",
            &state,
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--url",
            &url,
            "--timeout-ms",
            "5000",
            "--retries",
            "5",
            "--total-timeout-ms",
            "150",
        ];
        run_bin_env(&args, event.as_bytes(), &[])
    })
    .await
    .unwrap();
    let elapsed = started.elapsed();
    assert!(output.status.success(), "emit must skip exit 0 at wall cap");
    assert!(
        elapsed < Duration::from_secs(2),
        "total wall-clock cap not enforced: {elapsed:?}"
    );
    assert!(!String::from_utf8_lossy(&output.stdout).contains(&server.token));
    stall_task.abort();
    let _ = stall_task.await;
}

#[test]
fn adapter_static_safety_and_template_checks() {
    let output = Command::new("bash")
        .arg(format!("{ROOT}/scripts/ci/check-adapters.sh"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "check-adapters failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let claude = fs::read_to_string(format!(
        "{ROOT}/scripts/adapters/templates/claude.env.example"
    ))
    .unwrap();
    assert!(claude.contains("OTEL_LOG_USER_PROMPTS=0"));
    assert!(claude.contains("OTEL_LOG_TOOL_DETAILS=0"));
    assert!(claude.contains("OTEL_LOG_TOOL_CONTENT=0"));
    let codex = fs::read_to_string(format!(
        "{ROOT}/scripts/adapters/templates/codex-config.example.toml"
    ))
    .unwrap();
    assert!(codex.contains("log_guardian_assessments = false"));
    assert!(codex.contains("log_user_prompt = false"));
    assert!(codex.contains("max_bytes = 0"));
    let grok = fs::read_to_string(format!(
        "{ROOT}/scripts/adapters/templates/grok.env.example"
    ))
    .unwrap();
    assert!(grok.contains("GROK_EXTERNAL_OTEL=1"));
    assert!(grok.contains("OTEL_LOGS_EXPORTER=otlp"));
    assert!(grok.contains("OTEL_METRICS_EXPORTER=otlp"));
    assert!(grok.contains("http/protobuf"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrapper_run_id_precedence_nested_env_invalid_and_duplicate_flags() {
    let server = start_server().await;
    let url = format!("http://127.0.0.1:{}/v1/trace", server.addr.port());
    let state = server.state.to_string_lossy().to_string();
    let valid_env_run = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let valid_flag_run = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // Nested wrapper: outer generates a run_id, child hc-flow inherits env run_id -> same run.
    let nested = tokio::task::spawn_blocking({
        let url = url.clone();
        let state = state.clone();
        move || {
            let inner = format!(
                "{} --state-dir '{}' --url '{}' --project patrolworks --repository tracepatrol --allow-pair patrolworks:tracepatrol --step dispatch --event-only",
                script("hc-flow.sh"), state, url
            );
            wrapper_command(
                "claude-wrapper.sh",
                &[
                    "--state-dir", &state, "--url", &url,
                    "--project", "patrolworks", "--repository", "tracepatrol",
                    "--allow-pair", "patrolworks:tracepatrol",
                    "--step", "test", "--", "sh", "-c", &inner,
                ],
                &[],
            )
        }
    })
    .await
    .unwrap();
    assert!(nested.status.success(), "nested wrapper failed");
    let events = rows(&server.state);
    assert_eq!(events.len(), 3);
    let run_ids: std::collections::BTreeSet<String> = events
        .iter()
        .map(|event| {
            event
                .event
                .attributes
                .get("tracepatrol.run_id")
                .and_then(Value::as_str)
                .unwrap()
                .to_string()
        })
        .collect();
    assert_eq!(run_ids.len(), 1, "nested wrappers must share one run_id");
    let nested_run = run_ids.into_iter().next().unwrap();

    // Event-only inherits valid TRACEPATROL_RUN_ID env when no --run-id flag.
    let inherited = tokio::task::spawn_blocking({
        let url = url.clone();
        let state = state.clone();
        move || {
            wrapper_command(
                "hc-flow.sh",
                &[
                    "--state-dir",
                    &state,
                    "--url",
                    &url,
                    "--project",
                    "patrolworks",
                    "--repository",
                    "tracepatrol",
                    "--allow-pair",
                    "patrolworks:tracepatrol",
                    "--step",
                    "dispatch",
                    "--event-only",
                ],
                &[("TRACEPATROL_RUN_ID", valid_env_run)],
            )
        }
    })
    .await
    .unwrap();
    assert!(inherited.status.success());
    let events = rows(&server.state);
    assert_eq!(
        events
            .last()
            .unwrap()
            .event
            .attributes
            .get("tracepatrol.run_id")
            .and_then(Value::as_str),
        Some(valid_env_run)
    );

    // Valid --run-id wins over valid inherited env.
    let overridden = tokio::task::spawn_blocking({
        let url = url.clone();
        let state = state.clone();
        move || {
            wrapper_command(
                "hc-flow.sh",
                &[
                    "--state-dir",
                    &state,
                    "--url",
                    &url,
                    "--project",
                    "patrolworks",
                    "--repository",
                    "tracepatrol",
                    "--allow-pair",
                    "patrolworks:tracepatrol",
                    "--step",
                    "dispatch",
                    "--run-id",
                    valid_flag_run,
                    "--event-only",
                ],
                &[("TRACEPATROL_RUN_ID", valid_env_run)],
            )
        }
    })
    .await
    .unwrap();
    assert!(overridden.status.success());
    let events = rows(&server.state);
    assert_eq!(
        events
            .last()
            .unwrap()
            .event
            .attributes
            .get("tracepatrol.run_id")
            .and_then(Value::as_str),
        Some(valid_flag_run)
    );

    // Invalid env and no flag -> fresh 32hex run_id not equal to invalid env.
    let invalid = tokio::task::spawn_blocking({
        let url = url.clone();
        let state = state.clone();
        move || {
            wrapper_command(
                "hc-flow.sh",
                &[
                    "--state-dir",
                    &state,
                    "--url",
                    &url,
                    "--project",
                    "patrolworks",
                    "--repository",
                    "tracepatrol",
                    "--allow-pair",
                    "patrolworks:tracepatrol",
                    "--step",
                    "dispatch",
                    "--event-only",
                ],
                &[("TRACEPATROL_RUN_ID", "INVALID-RUN")],
            )
        }
    })
    .await
    .unwrap();
    assert!(invalid.status.success());
    let events = rows(&server.state);
    let generated = events
        .last()
        .unwrap()
        .event
        .attributes
        .get("tracepatrol.run_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_string();
    assert_eq!(generated.len(), 32);
    assert_ne!(generated, "INVALID-RUN");
    assert_ne!(generated, nested_run);

    // Caller --harness override repeated against pinned harness wrapper -> usage error.
    let before_conflict = rows(&server.state).len();
    let conflict = tokio::task::spawn_blocking({
        let url = url.clone();
        let state = state.clone();
        move || {
            wrapper_command(
                "claude-wrapper.sh",
                &[
                    "--state-dir",
                    &state,
                    "--url",
                    &url,
                    "--project",
                    "patrolworks",
                    "--repository",
                    "tracepatrol",
                    "--allow-pair",
                    "patrolworks:tracepatrol",
                    "--step",
                    "test",
                    "--harness",
                    "codex",
                    "--event-only",
                ],
                &[],
            )
        }
    })
    .await
    .unwrap();
    assert!(
        !conflict.status.success(),
        "repeated --harness must be rejected"
    );
    assert_eq!(rows(&server.state).len(), before_conflict);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrapper_forwards_sigterm_waits_child_and_emits_error_end() {
    let server = start_server().await;
    let url = format!("http://127.0.0.1:{}/v1/trace", server.addr.port());
    let state = server.state.to_string_lossy().to_string();
    let dir = TestDir::new("wrapper-sigterm");
    let child_script = dir.path.join("child.sh");
    let pid_file = dir.path.join("child.pid");
    write_0600(
        &child_script,
        format!(
            "#!/bin/sh\necho $$ > '{}'\nexec sleep 30\n",
            pid_file.display()
        )
        .as_bytes(),
    );
    let result = tokio::task::spawn_blocking({
        let url = url.clone();
        let state = state.clone();
        let child_script = child_script.to_string_lossy().to_string();
        let pid_file = pid_file.to_string_lossy().to_string();
        move || {
            let mut command = Command::new(script("opencode-wrapper.sh"));
            command
                .args([
                    "--state-dir",
                    &state,
                    "--url",
                    &url,
                    "--project",
                    "patrolworks",
                    "--repository",
                    "tracepatrol",
                    "--allow-pair",
                    "patrolworks:tracepatrol",
                    "--step",
                    "test",
                    "--",
                    "sh",
                    &child_script,
                ])
                .env("TRACEPATROL_BIN", env!("CARGO_BIN_EXE_tracepatrol"))
                .env_remove("TRACEPATROL_RUN_ID")
                .env_remove("TRACEPATROL_TOKEN")
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            let mut wrapper = command.spawn().expect("spawn wrapper");
            let wrapper_pid = wrapper.id();
            let mut child_pid = None;
            for _ in 0..100 {
                if let Ok(text) = fs::read_to_string(&pid_file) {
                    if let Ok(pid) = text.trim().parse::<u32>() {
                        child_pid = Some(pid);
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let child_pid = child_pid.expect("child did not start");
            let _ = Command::new("kill")
                .args(["-TERM", &wrapper_pid.to_string()])
                .stderr(std::process::Stdio::null())
                .status();
            let mut wrapper_status = None;
            for _ in 0..150 {
                if let Ok(Some(status)) = wrapper.try_wait() {
                    wrapper_status = Some(status);
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let wrapper_status = wrapper_status.expect("wrapper did not exit after SIGTERM");
            // Ensure no orphan remains regardless of assertion outcome.
            let child_alive = Command::new("kill")
                .args(["-0", &child_pid.to_string()])
                .stderr(std::process::Stdio::null())
                .status()
                .map(|status| status.success())
                .unwrap_or(false);
            if child_alive {
                let _ = Command::new("kill")
                    .args(["-KILL", &child_pid.to_string()])
                    .stderr(std::process::Stdio::null())
                    .status();
            }
            (wrapper_status, child_alive)
        }
    })
    .await
    .unwrap();
    assert!(!result.1, "wrapper left orphan child after SIGTERM");
    assert_eq!(
        result.0.code(),
        Some(143),
        "wrapper should exit with forwarded child TERM status"
    );
    let events = rows(&server.state);
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].event.outcome.map(|o| o.as_str()), Some("unknown"));
    assert_eq!(events[1].event.outcome.map(|o| o.as_str()), Some("error"));
    let run_a = events[0]
        .event
        .attributes
        .get("tracepatrol.run_id")
        .and_then(Value::as_str);
    let run_b = events[1]
        .event
        .attributes
        .get("tracepatrol.run_id")
        .and_then(Value::as_str);
    assert!(run_a.is_some());
    assert_eq!(run_a, run_b);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrapper_sigint_to_process_group_kills_child_and_reraises_sigint() {
    use std::os::unix::process::ExitStatusExt;
    let server = start_server().await;
    let url = format!("http://127.0.0.1:{}/v1/trace", server.addr.port());
    let state = server.state.to_string_lossy().to_string();
    let dir = TestDir::new("wrapper-sigint");
    let child_script = dir.path.join("child.sh");
    let pid_file = dir.path.join("child.pid");
    write_0600(
        &child_script,
        format!(
            "#!/bin/sh\necho $$ > '{}'\nexec sleep 31\n",
            pid_file.display()
        )
        .as_bytes(),
    );
    let result = tokio::task::spawn_blocking({
        let url = url.clone();
        let state = state.clone();
        let child_script = child_script.to_string_lossy().to_string();
        let pid_file = pid_file.to_string_lossy().to_string();
        move || {
            // Start wrapper in a new session/process group so SIGINT hits wrapper + child (Ctrl-C).
            let mut command = Command::new("python3");
            command
                .args([
                    "-c",
                    "import os,signal,sys; os.setsid(); signal.signal(signal.SIGINT, signal.SIG_DFL); signal.signal(signal.SIGQUIT, signal.SIG_DFL); os.execv(sys.argv[1], sys.argv[1:])",
                    &script("hc-flow.sh"),
                    "--state-dir",
                    &state,
                    "--url",
                    &url,
                    "--project",
                    "patrolworks",
                    "--repository",
                    "tracepatrol",
                    "--allow-pair",
                    "patrolworks:tracepatrol",
                    "--step",
                    "test",
                    "--",
                    "sh",
                    &child_script,
                ])
                .env("TRACEPATROL_BIN", env!("CARGO_BIN_EXE_tracepatrol"))
                .env_remove("TRACEPATROL_RUN_ID")
                .env_remove("TRACEPATROL_TOKEN")
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            let mut wrapper = command.spawn().expect("spawn wrapper");
            let wrapper_pid = wrapper.id();
            let mut child_pid = None;
            for _ in 0..100 {
                if let Ok(text) = fs::read_to_string(&pid_file) {
                    if let Ok(pid) = text.trim().parse::<u32>() {
                        child_pid = Some(pid);
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let child_pid = child_pid.expect("child did not start");
            let _ = Command::new("kill")
                .args(["-INT", &format!("-{wrapper_pid}")])
                .stderr(std::process::Stdio::null())
                .status();
            let mut wrapper_status = None;
            for _ in 0..150 {
                if let Ok(Some(status)) = wrapper.try_wait() {
                    wrapper_status = Some(status);
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let timed_out = wrapper_status.is_none();
            if timed_out {
                let _ = Command::new("kill")
                    .args(["-KILL", &format!("-{wrapper_pid}")])
                    .stderr(std::process::Stdio::null())
                    .status();
                let _ = wrapper.kill();
                wrapper_status = wrapper.wait().ok();
            }
            let child_alive = Command::new("kill")
                .args(["-0", &child_pid.to_string()])
                .stderr(std::process::Stdio::null())
                .status()
                .map(|status| status.success())
                .unwrap_or(false);
            if child_alive {
                let _ = Command::new("kill")
                    .args(["-KILL", &child_pid.to_string()])
                    .stderr(std::process::Stdio::null())
                    .status();
            }
            (wrapper_status, child_alive, timed_out)
        }
    })
    .await
    .unwrap();
    assert!(
        !result.2,
        "wrapper hung instead of exiting quickly after SIGINT"
    );
    assert!(!result.1, "wrapper left orphan child after SIGINT");
    let wrapper_status = result.0.expect("wrapper status");
    assert_eq!(
        wrapper_status.signal(),
        Some(2),
        "wrapper should terminate by SIGINT (rc -2), got {:?}",
        wrapper_status
    );
    let events = rows(&server.state);
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].event.outcome.map(|o| o.as_str()), Some("unknown"));
    assert_eq!(events[1].event.outcome.map(|o| o.as_str()), Some("error"));
    let run_a = events[0]
        .event
        .attributes
        .get("tracepatrol.run_id")
        .and_then(Value::as_str);
    let run_b = events[1]
        .event
        .attributes
        .get("tracepatrol.run_id")
        .and_then(Value::as_str);
    assert!(run_a.is_some());
    assert_eq!(run_a, run_b);
}
