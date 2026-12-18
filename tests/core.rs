mod common;

use std::time::Duration;

use common::*;
use tracepatrol::config::AllowConfig;
use tracepatrol::store::{ExportSession, Filters, PruneOptions, Reader, Writer, MAX_PAGE_LIMIT};
use tracepatrol::trace1::{normalize_json_line, Event, IngestMode};

fn config_for(pairs: &[(&str, &str)], names: &[&str]) -> AllowConfig {
    let mut config = AllowConfig::default();
    for (project, repository) in pairs {
        config.add_pair(&format!("{project}:{repository}")).unwrap();
    }
    for name in names {
        config.allowed_names.insert((*name).to_string());
    }
    config
}

fn event_from(line: &str, config: &AllowConfig) -> Event {
    normalize_json_line(
        line.as_bytes(),
        config,
        IngestMode::Common,
        Some(("patrolworks", "tracepatrol")),
    )
    .expect("normalize event")
}

const PAIR_FLAGS: &[&str] = &[
    "--project",
    "patrolworks",
    "--repository",
    "tracepatrol",
    "--allow-pair",
    "patrolworks:tracepatrol",
];

fn ingest_cli(state: &std::path::Path, stdin: &str, extra: &[&str]) -> std::process::Output {
    let mut args = vec!["ingest", "--state-dir", state.to_str().unwrap()];
    args.extend_from_slice(PAIR_FLAGS);
    args.extend_from_slice(extra);
    run_bin(&args, stdin.as_bytes())
}

#[test]
fn ingest_query_tail_export_roundtrip_and_filters() {
    let dir = TestDir::new("roundtrip");
    let state = dir.state_dir();
    let events = [
        r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1000,"id":"aa11","harness":"unknown-harness","actor":"operator","outcome":"ok","attributes":{"tool.name":"safe-tool","http.request.method":"GET","unknown":"drop"},"tokens":{"input":10,"output":20}}"#,
        r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"metric","event_time":2000,"metric_name":"m.one","instrument":"sum","temporality":"delta","is_monotonic":true,"start_time_unix_nano":1000,"flags":0,"value":"1.00","unit":"ms"}"#,
        r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"span","event_time":3000,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"bbbbbbbbbbbbbbbb","parent_span_id":"cccccccccccccccc","duration_ms":0,"status":"unknown","name":"safe-name","attributes":{"gen_ai.usage.input_tokens":5}}"#,
    ];
    let input = events.join("\n");
    let output = ingest_cli(
        &state,
        &input,
        &[
            "--allow-name",
            "safe-tool",
            "--allow-name",
            "m.one",
            "--allow-name",
            "safe-name",
        ],
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let summary = json_line(&output.stdout);
    assert_eq!(summary["accepted"], 3);
    assert_eq!(summary["next_seq"], 4);

    let query = run_ok(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--limit",
            "10",
        ],
        b"",
    );
    let rows = json_lines(&query);
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["store"]["seq"], 1);
    assert_eq!(rows[0]["harness"], "other");
    assert_eq!(rows[0]["attributes"]["http.request.method"], "GET");
    assert_eq!(rows[0]["tokens"]["input"], 10);
    assert_eq!(rows[1]["value"], "1");
    assert_eq!(rows[1]["flags"], 0);
    assert_eq!(rows[1]["instrument"], "sum");
    assert_eq!(rows[1]["is_monotonic"], true);
    assert_eq!(rows[2]["duration_ms"], 0);
    assert_eq!(rows[2]["end_time"], 3000);
    assert_eq!(rows[2]["status"], "unknown");

    let filtered = run_ok(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--kind",
            "metric",
        ],
        b"",
    );
    let rows = json_lines(&filtered);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["kind"], "metric");

    let tail = run_ok(
        &[
            "tail",
            "--state-dir",
            state.to_str().unwrap(),
            "--repository",
            "tracepatrol",
            "--limit",
            "2",
        ],
        b"",
    );
    assert_eq!(json_lines(&tail).len(), 2);

    let export = run_ok(&["export", "--state-dir", state.to_str().unwrap()], b"");
    let exported = json_lines(&export);
    assert_eq!(exported.len(), 3);
    assert_eq!(exported[0]["store"]["seq"], 1);
    assert!(!export.lines().any(|line| line.contains("drop")));

    // Round-trip export -> fresh store via --from-export.
    let dir2 = TestDir::new("roundtrip2");
    let state2 = dir2.state_dir();
    write_allowed_pairs(&state2, &["patrolworks:tracepatrol"]);
    let import = run_bin(
        &[
            "ingest",
            "--state-dir",
            state2.to_str().unwrap(),
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--allow-name",
            "safe-tool",
            "--allow-name",
            "m.one",
            "--allow-name",
            "safe-name",
            "--from-export",
        ],
        export.as_bytes(),
    );
    assert!(
        import.status.success(),
        "{}",
        String::from_utf8_lossy(&import.stderr)
    );
    let query2 = run_ok(&["query", "--state-dir", state2.to_str().unwrap()], b"");
    let rows2 = json_lines(&query2);
    assert_eq!(rows2.len(), 3);
    for (left, right) in exported.iter().zip(rows2.iter()) {
        let mut left_map = map_fields(left);
        let mut right_map = map_fields(right);
        left_map.remove("store");
        right_map.remove("store");
        assert_eq!(left_map, right_map);
    }

    // Common ingest rejects export writer envelope; from-export rejects missing store.
    let common_export = run_bin(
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
        export.lines().next().unwrap().as_bytes(),
    );
    assert_eq!(error_code(&common_export), "rejected");
    let missing_store = run_bin(
        &[
            "ingest",
            "--state-dir",
            state2.to_str().unwrap(),
            "--allow-pair",
            "patrolworks:tracepatrol",
            "--from-export",
        ],
        events[0].as_bytes(),
    );
    assert_eq!(error_code(&missing_store), "rejected");

    // Limit validation and read-only doctor/cursor.
    let too_many = run_bin(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--limit",
            &(MAX_PAGE_LIMIT + 1).to_string(),
        ],
        b"",
    );
    assert!(!too_many.status.success());
    let doctor =
        json_line(run_ok(&["doctor", "--state-dir", state.to_str().unwrap()], b"").as_bytes());
    assert_eq!(doctor["ok"], true);
    assert_eq!(doctor["schema_version"], 1);
    assert_eq!(doctor["next_seq"], 4);
    let cursor =
        json_line(run_ok(&["cursor", "--state-dir", state.to_str().unwrap()], b"").as_bytes());
    assert_eq!(cursor["seq"], 3);
    let store_id = cursor["store_id"].as_str().unwrap().to_string();
    let wrong_store = run_bin(
        &[
            "cursor",
            "--state-dir",
            state.to_str().unwrap(),
            "--store-id",
            "00000000000000000000000000000000",
            "--seq",
            "0",
        ],
        b"",
    );
    assert_eq!(error_code(&wrong_store), "store_id_mismatch");
    let ok_cursor = run_ok(
        &[
            "cursor",
            "--state-dir",
            state.to_str().unwrap(),
            "--store-id",
            &store_id,
            "--seq",
            "0",
        ],
        b"",
    );
    assert_eq!(json_line(ok_cursor.as_bytes())["seq"], 0);
}

#[test]
fn idempotency_span_dedup_merge_conflicts_and_scope() {
    let dir = TestDir::new("idempotency");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["patrolworks:patrol", "patrolworks:tracepatrol"]);

    let log = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":10,"id":"11112222"}"#;
    let log_variant = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":11,"id":"11112222"}"#;
    let out = ingest_cli(&state, log, &[]);
    assert!(out.status.success());
    assert_eq!(json_line(&out.stdout)["accepted"], 1);
    let out = ingest_cli(&state, log, &[]);
    assert_eq!(json_line(&out.stdout)["replayed"], 1);
    let conflict = ingest_cli(&state, log_variant, &[]);
    assert_eq!(error_code(&conflict), "conflict");
    let query = run_ok(&["query", "--state-dir", state.to_str().unwrap()], b"");
    assert_eq!(json_lines(&query).len(), 1);

    // Same id under another allowed pair is a distinct idempotency scope.
    let other_pair = r#"{"schema":"trace/1","project":"patrolworks","repository":"patrol","kind":"log","event_time":10,"id":"11112222"}"#;
    let out = run_bin(
        &[
            "ingest",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "patrol",
            "--allow-pair",
            "patrolworks:patrol",
        ],
        other_pair.as_bytes(),
    );
    assert!(out.status.success());
    let by_repo = run_ok(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "patrol",
        ],
        b"",
    );
    assert_eq!(json_lines(&by_repo).len(), 1);
    assert_eq!(json_lines(&by_repo)[0]["repository"], "patrol");

    // Span without duration is a permanent rejection with zero rows.
    let span_missing_duration = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"span","event_time":100,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"bbbbbbbbbbbbbbbb"}"#;
    let out = ingest_cli(&state, span_missing_duration, &[]);
    assert_eq!(error_code(&out), "rejected");
    let count_before = json_lines(&run_ok(
        &["query", "--state-dir", state.to_str().unwrap()],
        b"",
    ))
    .len();
    assert_eq!(count_before, 2);

    // Span duration=0 accepted; replay is no-op; unknown->ok merges status without new seq;
    // replay of original after merge is no-op and never regresses status.
    let span_v1 = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"span","event_time":100,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"dddddddddddddddd","duration_ms":0,"status":"unknown","name":"safe-span"}"#;
    let span_v2 = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"span","event_time":100,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"dddddddddddddddd","duration_ms":0,"status":"ok","name":"safe-span"}"#;
    let out = ingest_cli(&state, span_v1, &["--allow-name", "safe-span"]);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(json_line(&out.stdout)["accepted"], 1);
    let out = ingest_cli(&state, span_v1, &["--allow-name", "safe-span"]);
    assert_eq!(json_line(&out.stdout)["replayed"], 1);
    let meta_before_merge = Reader::open(&state).unwrap().meta().unwrap();
    let out = ingest_cli(&state, span_v2, &["--allow-name", "safe-span"]);
    assert_eq!(json_line(&out.stdout)["merged"], 1);
    assert_eq!(json_line(&out.stdout)["accepted"], 0);
    assert_eq!(
        Reader::open(&state).unwrap().meta().unwrap(),
        meta_before_merge
    );
    let query = run_ok(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--kind",
            "span",
        ],
        b"",
    );
    let rows = json_lines(&query);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["status"], "ok");
    assert_eq!(rows[0]["store"]["seq"], 3);
    let out = ingest_cli(&state, span_v1, &["--allow-name", "safe-span"]);
    assert_eq!(json_line(&out.stdout)["replayed"], 1);
    let rows = json_lines(&run_ok(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--kind",
            "span",
        ],
        b"",
    ));
    assert_eq!(rows[0]["status"], "ok");
    assert_eq!(rows[0]["store"]["seq"], 3);

    // Terminal status cannot change; unknown->cancelled is a conflict.
    let span_error = span_v2.replace("\"status\":\"ok\"", "\"status\":\"error\"");
    let out = ingest_cli(&state, &span_error, &["--allow-name", "safe-span"]);
    assert_eq!(error_code(&out), "conflict");
    let span_unknown = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"span","event_time":200,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"eeeeeeeeeeeeeeee","duration_ms":1,"status":"unknown"}"#;
    let span_cancelled = span_unknown.replace("\"status\":\"unknown\"", "\"status\":\"cancelled\"");
    let out = ingest_cli(&state, span_unknown, &[]);
    assert!(out.status.success());
    let out = ingest_cli(&state, &span_cancelled, &[]);
    assert_eq!(error_code(&out), "conflict");

    // Diverging duration/parent/name conflicts; identity scoped by project/repository.
    let span_div = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"span","event_time":100,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"dddddddddddddddd","duration_ms":1,"status":"ok","name":"safe-span"}"#;
    let out = ingest_cli(&state, span_div, &["--allow-name", "safe-span"]);
    assert_eq!(error_code(&out), "conflict");
    let span_parent = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"span","event_time":100,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"dddddddddddddddd","parent_span_id":"ffffffffffffffff","duration_ms":0,"status":"unknown","name":"safe-span"}"#;
    let out = ingest_cli(&state, span_parent, &["--allow-name", "safe-span"]);
    assert_eq!(error_code(&out), "conflict");
    let span_same_id_other_pair = r#"{"schema":"trace/1","project":"patrolworks","repository":"patrol","kind":"span","event_time":100,"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"dddddddddddddddd","duration_ms":0,"status":"unknown","name":"safe-span"}"#;
    let out = run_bin(
        &[
            "ingest",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "patrol",
            "--allow-pair",
            "patrolworks:patrol",
            "--allow-name",
            "safe-span",
        ],
        span_same_id_other_pair.as_bytes(),
    );
    assert!(out.status.success());

    // Logs without stable id are at-least-once.
    let log_no_id = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":5}"#;
    assert!(ingest_cli(&state, log_no_id, &[]).status.success());
    assert!(ingest_cli(&state, log_no_id, &[]).status.success());
    let all = json_lines(&run_ok(
        &["query", "--state-dir", state.to_str().unwrap()],
        b"",
    ));
    assert_eq!(
        all.iter()
            .filter(|row| row.get("id").is_none() && row["kind"] == "log")
            .count(),
        2
    );
}

fn build_events(count: usize) -> Vec<Event> {
    build_events_range(0, count)
}

fn build_events_range(start: usize, count: usize) -> Vec<Event> {
    let config = config_for(&[("patrolworks", "tracepatrol")], &[]);
    (start..start + count)
        .map(|index| {
            let line = format!(
                r#"{{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":{},"id":"{:08x}"}}"#,
                100 + index,
                0x1000_0000 + index as u64
            );
            event_from(&line, &config)
        })
        .collect()
}

#[test]
fn cursor_prune_export_session_contract() {
    let dir = TestDir::new("cursor-prune");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["patrolworks:tracepatrol"]);
    let mut writer = Writer::open(&state).unwrap();
    let events = build_events(5);
    let summary = writer.ingest_batch(&events).unwrap();
    assert_eq!(summary.accepted, 5);
    assert_eq!(writer.meta().unwrap().next_seq, 6);

    let reader = Reader::open(&state).unwrap();
    assert_eq!(reader.meta().unwrap().last_pruned_seq, 0);
    assert_eq!(
        reader
            .query(0, None, &Filters::default(), 10, None)
            .unwrap()
            .len(),
        5
    );
    let store_id = reader.meta().unwrap().store_id.clone();

    // Dry-run prune has no effect.
    let dry = writer
        .prune(&PruneOptions {
            prefix_seq: Some(2),
            dry_run: true,
            ..Default::default()
        })
        .unwrap();
    assert!(dry.dry_run);
    assert_eq!(dry.deleted, 2);
    assert_eq!(writer.meta().unwrap().last_pruned_seq, 0);
    assert_eq!(
        reader
            .query(0, None, &Filters::default(), 10, None)
            .unwrap()
            .len(),
        5
    );

    // Multiple criteria intersect: age excludes everything while max_bytes would delete all,
    // so the combined conservative cutoff deletes nothing.
    let combined_dry = writer
        .prune(&PruneOptions {
            older_than_seconds: Some(3600),
            max_bytes: Some(1),
            dry_run: true,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(combined_dry.deleted, 0);
    assert_eq!(writer.meta().unwrap().last_pruned_seq, 0);

    // Prune prefix 2: cursor 0/1 expired; cursor 2 valid and reads seq > 2.
    let pruned = writer
        .prune(&PruneOptions {
            prefix_seq: Some(2),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(pruned.deleted, 2);
    assert_eq!(pruned.last_pruned_seq, 2);
    assert_eq!(pruned.min_available_seq, 3);
    let reader = Reader::open(&state).unwrap();
    assert!(matches!(
        reader.query(1, None, &Filters::default(), 10, None),
        Err(tracepatrol::error::TraceError::CursorExpired)
    ));
    assert!(reader
        .query(0, None, &Filters::default(), 10, None)
        .is_err());
    let remaining = reader
        .query(2, None, &Filters::default(), 10, None)
        .unwrap();
    assert_eq!(remaining.len(), 3);
    assert_eq!(remaining[0].seq, 3);
    let cli_expired = run_bin(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--cursor",
            "1",
        ],
        b"",
    );
    assert_eq!(error_code(&cli_expired), "cursor_expired");
    assert!(run_bin(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--cursor",
            "2"
        ],
        b""
    )
    .status
    .success());

    // Prune total: cursor == last_pruned_seq is valid; cursor < last_pruned_seq expires;
    // seq is never reused and DB empty keeps min_available_seq == next_seq.
    let total = writer
        .prune(&PruneOptions {
            prefix_seq: Some(99),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(total.deleted, 3);
    assert_eq!(total.last_pruned_seq, 5);
    assert_eq!(total.min_available_seq, 6);
    assert_eq!(total.next_seq, 6);
    let reader = Reader::open(&state).unwrap();
    assert!(reader
        .query(4, None, &Filters::default(), 10, None)
        .is_err());
    assert_eq!(
        reader
            .query(5, None, &Filters::default(), 10, None)
            .unwrap()
            .len(),
        0
    );
    assert!(reader.validate_cursor(Some(&store_id), Some(5)).is_ok());
    assert!(reader.validate_cursor(Some(&store_id), Some(4)).is_err());

    // Insert after total prune assigns seq 6 (never reuses 1..=5).
    let next = writer.ingest_batch(&build_events(1)).unwrap();
    assert_eq!(next.accepted, 1);
    let meta = writer.meta().unwrap();
    assert_eq!(meta.next_seq, 7);
    assert_eq!(meta.last_pruned_seq, 5);
    assert_eq!(meta.min_available_seq, 6);
    let rows = reader
        .query(5, None, &Filters::default(), 10, None)
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].seq, 6);
    let events2 = writer.ingest_batch(&build_events_range(10, 3)).unwrap();
    assert_eq!(events2.accepted, 3);
    let total_bytes = {
        let reader = Reader::open(&state).unwrap();
        reader
            .query(5, None, &Filters::default(), 100, None)
            .unwrap()
            .len()
    };
    assert_eq!(total_bytes, 4);
    let before = writer.meta().unwrap();
    let size_dry = writer
        .prune(&PruneOptions {
            max_bytes: Some(1),
            dry_run: true,
            ..Default::default()
        })
        .unwrap();
    assert!(size_dry.deleted >= 1);
    assert_eq!(writer.meta().unwrap(), before);

    // Export session: fixed initial high-water H excludes later insertions.
    let dir2 = TestDir::new("export-session");
    let state2 = dir2.state_dir();
    write_allowed_pairs(&state2, &["patrolworks:tracepatrol"]);
    let mut writer2 = Writer::open(&state2).unwrap();
    writer2.ingest_batch(&build_events(3)).unwrap();
    let mut session = ExportSession::start(&state2, Filters::default(), 0, None, 1).unwrap();
    let mut session_big = ExportSession::start(&state2, Filters::default(), 0, None, 10).unwrap();
    assert_eq!(session.high_water(), 3);
    assert_eq!(session_big.high_water(), 3);
    let page1 = session.next_page().unwrap();
    assert_eq!(page1[0].seq, 1);
    writer2.ingest_batch(&build_events_range(10, 1)).unwrap(); // seq 4 after H fixed
    let page2 = session.next_page().unwrap();
    assert_eq!(page2[0].seq, 2);
    let page3 = session.next_page().unwrap();
    assert_eq!(page3[0].seq, 3);
    assert!(session.is_finished());
    assert!(session.next_page().unwrap().is_empty());
    let big_page = session_big.next_page().unwrap();
    assert_eq!(
        big_page.len(),
        3,
        "initial high-water H must exclude later seq 4"
    );
    assert_eq!(big_page.last().unwrap().seq, 3);
    assert!(session_big.is_finished());
    // New session sees seq 4.
    let mut session2 = ExportSession::start(&state2, Filters::default(), 3, None, 10).unwrap();
    let page = session2.next_page().unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].seq, 4);

    // Cursor expired between pages: consume seq1, prune prefix2 -> cursor1 expired.
    let dir3 = TestDir::new("export-expire");
    let state3 = dir3.state_dir();
    write_allowed_pairs(&state3, &["patrolworks:tracepatrol"]);
    let mut writer3 = Writer::open(&state3).unwrap();
    writer3.ingest_batch(&build_events(4)).unwrap();
    let mut session3 = ExportSession::start(&state3, Filters::default(), 0, None, 1).unwrap();
    assert_eq!(session3.next_page().unwrap()[0].seq, 1);
    writer3
        .prune(&PruneOptions {
            prefix_seq: Some(2),
            ..Default::default()
        })
        .unwrap();
    assert!(matches!(
        session3.next_page(),
        Err(tracepatrol::error::TraceError::CursorExpired)
    ));
    // Prune exactly up to cursor (seq1) leaves cursor == last_pruned_seq valid.
    let dir4 = TestDir::new("export-cursor-eq-pruned");
    let state4 = dir4.state_dir();
    write_allowed_pairs(&state4, &["patrolworks:tracepatrol"]);
    let mut writer4 = Writer::open(&state4).unwrap();
    writer4.ingest_batch(&build_events(3)).unwrap();
    let mut session4 = ExportSession::start(&state4, Filters::default(), 0, None, 1).unwrap();
    assert_eq!(session4.next_page().unwrap()[0].seq, 1);
    writer4
        .prune(&PruneOptions {
            prefix_seq: Some(1),
            ..Default::default()
        })
        .unwrap();
    let page = session4.next_page().unwrap();
    assert_eq!(page[0].seq, 2);

    // Store id mismatch and page deadline error (never a partial page).
    let wrong = ExportSession::start(
        &state3,
        Filters::default(),
        0,
        Some("00000000000000000000000000000000"),
        10,
    );
    assert!(matches!(
        wrong,
        Err(tracepatrol::error::TraceError::StoreIdMismatch)
    ));
    let mut deadline_session = ExportSession::start(&state2, Filters::default(), 0, None, 2)
        .unwrap()
        .with_page_deadline(Duration::ZERO);
    assert!(matches!(
        deadline_session.next_page(),
        Err(tracepatrol::error::TraceError::Timeout)
    ));

    // Empty DB: cursor 0 valid, last cursor 0, high-water 0; age prune no-op.
    let dir5 = TestDir::new("empty-state");
    let state5 = dir5.state_dir();
    write_allowed_pairs(&state5, &["patrolworks:tracepatrol"]);
    let mut writer5 = Writer::open(&state5).unwrap();
    let reader5 = Reader::open(&state5).unwrap();
    assert!(reader5.validate_cursor(None, Some(0)).is_ok());
    assert_eq!(
        reader5
            .query(0, None, &Filters::default(), 10, None)
            .unwrap()
            .len(),
        0
    );
    let summary = writer5
        .prune(&PruneOptions {
            older_than_seconds: Some(0),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(summary.deleted, 0);
    assert_eq!(writer5.meta().unwrap().next_seq, 1);
}

#[test]
fn metric_schema_validation_and_canonical_hash_inputs() {
    let dir = TestDir::new("metric-schema");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["patrolworks:tracepatrol"]);
    let base = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"metric","event_time":1000,"metric_name":"m.gauge","instrument":"gauge","value":"1.0","unit":"unknown-unit"}"#;
    let out = ingest_cli(&state, base, &["--allow-name", "m.gauge"]);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let rows = json_lines(&run_ok(
        &["query", "--state-dir", state.to_str().unwrap()],
        b"",
    ));
    assert_eq!(rows[0]["value"], "1");
    assert!(rows[0].get("unit").is_none());
    assert_eq!(rows[0]["flags"], 0);

    let mut config = config_for(&[("patrolworks", "tracepatrol")], &["m.gauge", "m.sum"]);
    config.allowed_names.insert("m.gauge".to_string());
    config.allowed_names.insert("m.sum".to_string());
    let pair = Some(("patrolworks", "tracepatrol"));
    let normalize =
        |line: &str| normalize_json_line(line.as_bytes(), &config, IngestMode::Common, pair);
    assert!(normalize(&base.replace(
        "\"instrument\":\"gauge\"",
        "\"instrument\":\"gauge\",\"temporality\":\"delta\""
    ))
    .is_err());
    assert!(normalize(&base.replace(
        "\"instrument\":\"gauge\"",
        "\"instrument\":\"gauge\",\"is_monotonic\":true"
    ))
    .is_err());
    assert!(normalize(&base.replace("m.gauge", "not.allowed")).is_err());
    assert!(
        normalize(&base.replace("\"instrument\":\"gauge\"", "\"instrument\":\"sum\"")).is_err()
    );
    assert!(normalize(&base.replace(
        "\"instrument\":\"gauge\"",
        "\"instrument\":\"sum\",\"temporality\":\"delta\""
    ))
    .is_err());
    let sum = base.replace(
        "\"instrument\":\"gauge\"",
        "\"instrument\":\"sum\",\"temporality\":\"delta\",\"is_monotonic\":false",
    );
    assert!(normalize(&sum).is_ok());
    assert!(normalize(&sum.replace("\"value\":\"1.0\"", "\"value\":\"1e-7\"")).is_ok());
    assert!(normalize(&sum.replace("\"value\":\"1.0\"", "\"value\":\"-1\"")).is_err());
    assert!(normalize(&sum.replace("\"value\":\"1.0\"", "\"value\":\"NaN\"")).is_err());
    assert!(normalize(&sum.replace("\"value\":\"1.0\"", "\"value\":\"1.2.3\"")).is_err());
    assert!(
        normalize(&sum.replace("\"event_time\":1000", "\"event_time\":9223372036854775808"))
            .is_err()
    );
    assert!(normalize(&sum.replace("\"event_time\":1000", "\"event_time\":-1")).is_err());
    assert!(normalize(&sum.replace("\"event_time\":1000", "\"event_time\":1.5")).is_err());
    assert!(
        normalize(&sum.replace("\"event_time\":1000", "\"event_time\":9223372036854775807"))
            .is_ok()
    );
    // start_time 0 normalizes absent; > event_time rejected.
    let start_zero = sum.replace(
        "\"event_time\":1000",
        "\"event_time\":1000,\"start_time_unix_nano\":0",
    );
    assert!(normalize(&start_zero).is_ok());
    assert!(normalize(&sum.replace(
        "\"event_time\":1000",
        "\"event_time\":1000,\"start_time_unix_nano\":1001"
    ))
    .is_err());
    // flags range u32.
    assert!(normalize(&sum.replace(
        "\"value\":\"1.0\"",
        "\"value\":\"1.0\",\"flags\":4294967295"
    ))
    .is_ok());
    assert!(normalize(&sum.replace(
        "\"value\":\"1.0\"",
        "\"value\":\"1.0\",\"flags\":4294967296"
    ))
    .is_err());
    // flags/is_monotonic/start_time are part of the canonical hash: divergence conflicts.
    let metric_dir = TestDir::new("metric-hash");
    let metric_state = metric_dir.state_dir();
    write_allowed_pairs(&metric_state, &["patrolworks:tracepatrol"]);
    let metric_one = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"metric","event_time":100,"id":"1111222233334444","metric_name":"m.sum","instrument":"sum","temporality":"delta","is_monotonic":true,"start_time_unix_nano":50,"flags":0,"value":"1"}"#;
    let out = ingest_cli(&metric_state, metric_one, &["--allow-name", "m.sum"]);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    for variant in [
        metric_one.replace("\"flags\":0", "\"flags\":1"),
        metric_one.replace("\"is_monotonic\":true", "\"is_monotonic\":false"),
        metric_one.replace("\"start_time_unix_nano\":50", "\"start_time_unix_nano\":51"),
    ] {
        let out = ingest_cli(&metric_state, &variant, &["--allow-name", "m.sum"]);
        assert_eq!(error_code(&out), "conflict");
    }
    // tokens range i64 and cost canonical.
    let token_line = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1,"tokens":{"input":1,"output":2},"cost":{"amount":"1.500","currency":"USD"}}"#;
    let event = normalize(token_line).unwrap();
    let json = event.canonical_ingress_json().unwrap();
    assert!(json.contains("\"amount\":\"1.5\""));
    assert!(json.contains("\"currency\":\"USD\""));
    assert!(
        normalize(&token_line.replace("\"input\":1", "\"input\":9223372036854775808")).is_err()
    );
    assert!(
        normalize(&token_line.replace("\"currency\":\"USD\"", "\"currency\":\"usd\"")).is_err()
    );
    // metric field on log rejected
    assert!(normalize(r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1,"metric_name":"m.gauge"}"#).is_err());
    // JSON strict policy
    assert!(matches!(
        normalize(r#"{"schema":"trace/1","schema":"trace/1"}"#),
        Err(tracepatrol::error::TraceError::InvalidJson)
    ));
    assert!(normalize(r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1,"x":NaN}"#).is_err());
    assert!(normalize("{\"schema\":\"trace/1\",\"project\":\"patrolworks\",\"repository\":\"tracepatrol\",\"kind\":\"log\",\"event_time\":1,\"x\":\"bad\u{0001}\"}").is_err());
    // Writer fields in common and export envelope rules.
    assert!(normalize(&format!("{}{}", sum.trim_end_matches('}'), ",\"seq\":1}")).is_err());
    assert!(normalize(&format!(
        "{}{}",
        sum.trim_end_matches('}'),
        ",\"observed_at\":1}"
    ))
    .is_err());
    assert!(normalize(&format!(
        "{}{}",
        sum.trim_end_matches('}'),
        ",\"store_id\":\"x\"}"
    ))
    .is_err());
    assert!(normalize(&format!("{}{}", sum.trim_end_matches('}'), ",\"store\":{\"store_id\":\"00000000000000000000000000000000\",\"seq\":1,\"observed_at\":1}}")).is_err());
}

#[test]
fn attributes_allowlists_and_links_and_ids() {
    let mut config = config_for(
        &[("patrolworks", "tracepatrol")],
        &[
            "safe-name",
            "safe-tool",
            "safe-model",
            "safe-route",
            "gen_ai.client.token.usage",
        ],
    );
    config.allowed_sessions.insert("session-public".to_string());
    config
        .allowed_terminals
        .insert("terminal-public".to_string());
    let pair = Some(("patrolworks", "tracepatrol"));
    let line = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"span","event_time":100,"trace_id":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","span_id":"bbbbbbbbbbbbbbbb","parent_span_id":"cccccccccccccccc","duration_ms":5,"name":"safe-name","service":"safe-name","tool":"safe-tool","session_id":"session-public","terminal":"terminal-public","actor":"agent","outcome":"unknown","error_type":"timeout","attributes":{"gen_ai.request.model":"safe-model","gen_ai.response.model":"outside","gen_ai.usage.input_tokens":"12","gen_ai.usage.cost":"0.10","gen_ai.request.temperature":"0.2","http.request.method":"POST","http.route":"safe-route","http.response.status_code":200,"db.system":"safe-tool","db.operation.name":"safe-tool","db.namespace":"safe-tool","tool.name":"safe-tool","tool.outcome":"ok","error.type":"auth","gen_ai.error.type":"rate_limit","gen_ai.operation.name":"safe-tool","gen_ai.provider.name":"safe-tool","tracepatrol.project":"patrolworks","tracepatrol.repository":"tracepatrol","tracepatrol.session_id":"session-public","tracepatrol.terminal":"terminal-public","unknown.key":"drop-me","nested":{"a":1},"arr":[1]},"links":[{"trace_id":"dddddddddddddddddddddddddddddddd","span_id":"eeeeeeeeeeeeeeee"},"ffffffffffffffff"]}"#;
    let event = normalize_json_line(line.as_bytes(), &config, IngestMode::Common, pair).unwrap();
    let json = event.canonical_ingress_json().unwrap();
    assert!(json.contains("\"trace_id\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\""));
    assert!(json.contains("\"span_id\":\"bbbbbbbbbbbbbbbb\""));
    assert!(!json.contains("outside"));
    assert!(!json.contains("temperature"));
    assert!(!json.contains("drop-me"));
    assert!(!json.contains("nested"));
    assert!(json.contains("gen_ai.usage.input_tokens"));
    assert!(json.contains("\"value\":\"0.1\"") || json.contains("\"gen_ai.usage.cost\":\"0.1\""));
    assert!(json.contains("dddddddddddddddddddddddddddddddd:eeeeeeeeeeeeeeee"));
    assert!(json.contains("ffffffffffffffff"));
    // session/terminal omitted without allowlist.
    let no_lists = config_for(&[("patrolworks", "tracepatrol")], &[]);
    let mut limited = serde_json::from_str::<serde_json::Value>(line).unwrap();
    limited["session_id"] = serde_json::Value::String("not-allowed".into());
    limited["terminal"] = serde_json::Value::String("not-allowed".into());
    let event = normalize_json_line(
        serde_json::to_string(&limited).unwrap().as_bytes(),
        &no_lists,
        IngestMode::Common,
        pair,
    )
    .unwrap();
    assert!(event.session_id.is_none());
    assert!(event.terminal.is_none());
}

#[test]
fn filters_scope_by_project_repository_and_kind() {
    let dir = TestDir::new("filters-scope");
    let state = dir.state_dir();
    write_allowed_pairs(
        &state,
        &[
            "patrolworks:tracepatrol",
            "patrolworks:patrol",
            "other:otherrepo",
        ],
    );
    let events = [
        r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1,"id":"a1000001"}"#,
        r#"{"schema":"trace/1","project":"patrolworks","repository":"patrol","kind":"log","event_time":2,"id":"a1000002"}"#,
        r#"{"schema":"trace/1","project":"other","repository":"otherrepo","kind":"log","event_time":3,"id":"a1000003"}"#,
    ];
    for line in events {
        let value: serde_json::Value = serde_json::from_str(line).unwrap();
        let output = run_bin(
            &[
                "ingest",
                "--state-dir",
                state.to_str().unwrap(),
                "--project",
                value["project"].as_str().unwrap(),
                "--repository",
                value["repository"].as_str().unwrap(),
                "--allow-pair",
                &format!(
                    "{}:{}",
                    value["project"].as_str().unwrap(),
                    value["repository"].as_str().unwrap()
                ),
            ],
            line.as_bytes(),
        );
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let by_project = run_ok(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "patrolworks",
        ],
        b"",
    );
    assert_eq!(json_lines(&by_project).len(), 2);
    let by_repository = run_ok(
        &[
            "query",
            "--state-dir",
            state.to_str().unwrap(),
            "--repository",
            "patrol",
        ],
        b"",
    );
    assert_eq!(json_lines(&by_repository).len(), 1);
    assert_eq!(json_lines(&by_repository)[0]["project"], "patrolworks");
    let by_both = run_ok(
        &[
            "tail",
            "--state-dir",
            state.to_str().unwrap(),
            "--project",
            "other",
            "--repository",
            "otherrepo",
        ],
        b"",
    );
    assert_eq!(json_lines(&by_both).len(), 1);
    let by_kind = run_ok(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--kind",
            "span",
        ],
        b"",
    );
    assert!(by_kind.trim().is_empty());
}

#[test]
fn allowlist_fields_with_wrong_types_are_dropped_not_persisted() {
    let mut config = config_for(
        &[("patrolworks", "tracepatrol")],
        &["safe-name", "safe-tool", "safe-service"],
    );
    config.allowed_sessions.insert("session-public".to_string());
    config
        .allowed_terminals
        .insert("terminal-public".to_string());
    let pair = Some(("patrolworks", "tracepatrol"));
    let line = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":7,"id":"beef0001","name":{"nested":"drop"},"tool":123,"service":false,"session_id":["x"],"terminal":null,"unit":42}"#;
    let event = normalize_json_line(line.as_bytes(), &config, IngestMode::Common, pair).unwrap();
    assert!(event.name.is_none());
    assert!(event.tool.is_none());
    assert!(event.service.is_none());
    assert!(event.session_id.is_none());
    assert!(event.terminal.is_none());
    assert!(event.unit.is_none());
    let canonical = event.canonical_ingress_json().unwrap();
    assert!(!canonical.contains("nested"));
    assert!(!canonical.contains("safe-service"));
}
