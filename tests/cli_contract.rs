mod common;

use std::collections::BTreeMap;
use std::fs;

use common::*;
use tracepatrol::canonical::sha256_hex;
use tracepatrol::config::AllowConfig;
use tracepatrol::store::{Filters, Reader, Writer};
use tracepatrol::trace1::{normalize_json_line, IngestMode};

const EVENTS: &str = concat!(
    r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1,"id":"10000001"}"#,
    "\n",
    r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":2,"id":"10000002"}"#,
    "\n",
    r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":3,"id":"10000003"}"#,
    "\n"
);

fn snapshot_dir(state: &std::path::Path) -> BTreeMap<String, Vec<u8>> {
    let mut map = BTreeMap::new();
    for entry in fs::read_dir(state).unwrap().flatten() {
        let path = entry.path();
        if fs::symlink_metadata(&path).unwrap().is_file() {
            map.insert(
                entry.file_name().to_string_lossy().to_string(),
                fs::read(&path).unwrap(),
            );
        }
    }
    map
}

#[test]
fn config_file_only_pairs_and_readonly_commands_have_zero_side_effects() {
    let dir = TestDir::new("readonly");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["patrolworks:tracepatrol"]);
    let ingest = run_bin(
        &[
            "ingest",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
        ],
        EVENTS.as_bytes(),
    );
    assert!(
        ingest.status.success(),
        "{}",
        String::from_utf8_lossy(&ingest.stderr)
    );

    let before = snapshot_dir(&state);
    for (args, expect_stdout_nonempty) in [
        (vec!["query", "--state-dir", state.to_str().unwrap()], true),
        (vec!["tail", "--state-dir", state.to_str().unwrap()], true),
        (vec!["export", "--state-dir", state.to_str().unwrap()], true),
        (vec!["doctor", "--state-dir", state.to_str().unwrap()], true),
        (vec!["cursor", "--state-dir", state.to_str().unwrap()], true),
    ] {
        let out = run_bin(&args, b"");
        assert!(out.status.success());
        if expect_stdout_nonempty {
            assert!(!out.stdout.is_empty());
        }
        assert_outputs_clean("readonly", &out, &[]);
    }
    let after = snapshot_dir(&state);
    assert_eq!(
        before, after,
        "read-only commands must not modify or create state files"
    );

    // Missing state is not created by read-only commands.
    let missing = dir.path.join("never-created");
    let out = run_bin(&["doctor", "--state-dir", missing.to_str().unwrap()], b"");
    assert_eq!(error_code(&out), "not_found");
    assert!(!missing.exists());
}

#[test]
fn export_cli_pagination_cursor_prune_flags_and_usage_errors() {
    let dir = TestDir::new("cli-export");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["patrolworks:tracepatrol"]);
    assert!(run_bin(
        &[
            "ingest",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
        ],
        EVENTS.as_bytes(),
    )
    .status
    .success());

    let page1 = run_ok(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--limit",
            "2",
        ],
        b"",
    );
    let rows1 = json_lines(&page1);
    assert_eq!(rows1.len(), 2);
    assert_eq!(rows1[0]["store"]["seq"], 1);
    assert_eq!(rows1[1]["store"]["seq"], 2);
    let cursor_seq = rows1.last().unwrap()["store"]["seq"].as_u64().unwrap();
    let page2 = run_ok(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--cursor",
            &cursor_seq.to_string(),
            "--limit",
            "2",
        ],
        b"",
    );
    let rows2 = json_lines(&page2);
    assert_eq!(rows2.len(), 1);
    assert_eq!(rows2[0]["store"]["seq"], 3);

    // Prune must reject project/repository filters (global prefix-only prune).
    let filtered_prune = run_bin(
        &[
            "prune",
            "--state-dir",
            state.to_str().unwrap(),
            "--prefix-seq",
            "1",
            "--project",
            "patrolworks",
        ],
        b"",
    );
    assert_eq!(error_code(&filtered_prune), "usage");
    let filtered_prune2 = run_bin(
        &[
            "prune",
            "--state-dir",
            state.to_str().unwrap(),
            "--prefix-seq",
            "1",
            "--repository",
            "tracepatrol",
        ],
        b"",
    );
    assert_eq!(error_code(&filtered_prune2), "usage");

    // Max-bytes prune is prefix-only and respects dry-run; combined criteria intersect.
    let combined = json_line(
        run_ok(
            &[
                "prune",
                "--state-dir",
                state.to_str().unwrap(),
                "--older-than-seconds",
                "3600",
                "--max-bytes",
                "1",
                "--dry-run",
            ],
            b"",
        )
        .as_bytes(),
    );
    assert_eq!(combined["dry_run"], true);
    assert_eq!(combined["deleted"], 0);
    let dry = json_line(
        run_ok(
            &[
                "prune",
                "--state-dir",
                state.to_str().unwrap(),
                "--max-bytes",
                "1",
                "--dry-run",
            ],
            b"",
        )
        .as_bytes(),
    );
    assert_eq!(dry["dry_run"], true);
    assert_eq!(dry["deleted"], 3);
    let query = json_lines(&run_ok(
        &["query", "--state-dir", state.to_str().unwrap()],
        b"",
    ));
    assert_eq!(query.len(), 3);
    let actual = json_line(
        run_ok(
            &[
                "prune",
                "--state-dir",
                state.to_str().unwrap(),
                "--max-bytes",
                "1",
            ],
            b"",
        )
        .as_bytes(),
    );
    assert_eq!(actual["deleted"], 3);
    assert_eq!(actual["min_available_seq"], 4);
    assert_eq!(actual["last_pruned_seq"], 3);
    let expired = run_bin(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--cursor",
            "2",
        ],
        b"",
    );
    assert_eq!(error_code(&expired), "cursor_expired");
    let final_cursor = run_ok(
        &[
            "cursor",
            "--state-dir",
            state.to_str().unwrap(),
            "--seq",
            "3",
        ],
        b"",
    );
    assert_eq!(json_line(final_cursor.as_bytes())["seq"], 3);

    // Usage and typed errors remain sanitized JSON.
    let unknown = run_bin(&["nope"], b"");
    assert_eq!(error_code(&unknown), "usage");
    let version = run_ok(&["--version"], b"");
    assert!(version.starts_with("tracepatrol "));
    let help = run_ok(&["--help"], b"");
    assert!(help.contains("tracepatrol ingest"));
    assert!(help.contains("tail is a one-shot query"));
    assert!(help.contains("criteria intersect"));

    // Batch rejection includes the 1-based line index and never echoes the invalid value.
    let batch_bad = run_bin(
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
        b"{\"schema\":\"trace/1\",\"project\":\"patrolworks\",\"repository\":\"tracepatrol\",\"kind\":\"log\",\"event_time\":1}\n{\"schema\":\"trace/1\",\"project\":\"patrolworks\",\"repository\":\"tracepatrol\",\"kind\":\"badvalue-must-not-leak\",\"event_time\":2}\n",
    );
    assert_eq!(error_code(&batch_bad), "rejected");
    let batch_stderr = String::from_utf8_lossy(&batch_bad.stderr);
    assert!(batch_stderr.contains("line 2"));
    assert!(!batch_stderr.contains("badvalue-must-not-leak"));
}

#[test]
fn export_cli_failure_keeps_existing_output_and_removes_temp() {
    let dir = TestDir::new("export-atomic");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["patrolworks:tracepatrol"]);
    let ingest = run_bin(
        &[
            "ingest",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
        ],
        EVENTS.as_bytes(),
    );
    assert!(ingest.status.success());
    let prune = run_ok(
        &[
            "prune",
            "--state-dir",
            state.to_str().unwrap(),
            "--prefix-seq",
            "2",
        ],
        b"",
    );
    assert_eq!(json_line(prune.as_bytes())["deleted"], 2);

    let existing = dir.path.join("existing.jsonl");
    write_0600(&existing, b"previous-complete-output\n");
    let failed = run_bin(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--cursor",
            "0",
            "--output",
            existing.to_str().unwrap(),
        ],
        b"",
    );
    assert_eq!(error_code(&failed), "cursor_expired");
    assert_eq!(fs::read(&existing).unwrap(), b"previous-complete-output\n");

    let fresh = dir.path.join("fresh.jsonl");
    let failed_new = run_bin(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--cursor",
            "0",
            "--output",
            fresh.to_str().unwrap(),
        ],
        b"",
    );
    assert_eq!(error_code(&failed_new), "cursor_expired");
    assert!(!fresh.exists());
    let leftovers: Vec<String> = fs::read_dir(&dir.path)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with(".tracepatrol-export-"))
        .collect();
    assert!(
        leftovers.is_empty(),
        "leftover temp files: {}",
        leftovers.len()
    );
}

#[test]
fn canonical_hash_excludes_writer_fields_and_export_roundtrip_preserves_hash() {
    let dir = TestDir::new("hash-writer");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["patrolworks:tracepatrol"]);
    let line = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":42,"id":"abcdef0123456789","attributes":{"http.request.method":"GET"}}"#;
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    let event = normalize_json_line(
        line.as_bytes(),
        &config,
        IngestMode::Common,
        Some(("patrolworks", "tracepatrol")),
    )
    .unwrap();
    let hash_before = event.ingress_hash().unwrap();

    let mut writer = Writer::open(&state).unwrap();
    writer.ingest_batch(&[event]).unwrap();
    drop(writer);
    let export = run_ok(&["export", "--state-dir", state.to_str().unwrap()], b"");
    let exported: serde_json::Value = serde_json::from_str(export.trim()).unwrap();
    let mut ingress = exported.clone();
    ingress.as_object_mut().unwrap().remove("store");
    let ingress_line = tracepatrol::canonical::canonical_json(&ingress).unwrap();
    let reingested = normalize_json_line(
        ingress_line.as_bytes(),
        &config,
        IngestMode::Common,
        Some(("patrolworks", "tracepatrol")),
    )
    .unwrap();
    assert_eq!(reingested.ingress_hash().unwrap(), hash_before);

    // Export JSON lines from two stores with different store ids/observed_at/seq still hash to
    // the same ingress hash after stripping store and using --from-export.
    let dir2 = TestDir::new("hash-writer2");
    let state2 = dir2.state_dir();
    write_allowed_pairs(&state2, &["patrolworks:tracepatrol"]);
    let import = run_bin(
        &[
            "ingest",
            "--state-dir",
            state2.to_str().unwrap(),
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--from-export",
        ],
        export.as_bytes(),
    );
    assert!(import.status.success());
    let exported2 = run_ok(&["export", "--state-dir", state2.to_str().unwrap()], b"");
    let value2: serde_json::Value = serde_json::from_str(exported2.trim()).unwrap();
    assert_ne!(value2["store"]["store_id"], exported["store"]["store_id"]);
    let mut ingress2 = value2.clone();
    ingress2.as_object_mut().unwrap().remove("store");
    assert_eq!(
        sha256_hex(
            tracepatrol::canonical::canonical_json(&ingress2)
                .unwrap()
                .as_bytes()
        ),
        hash_before
    );
    let reader = Reader::open(&state).unwrap();
    assert_eq!(
        reader
            .query(0, None, &Filters::default(), 10, None)
            .unwrap()
            .len(),
        1
    );
}
