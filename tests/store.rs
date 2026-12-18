mod common;

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
use std::process::{Command, Stdio};
use std::time::Duration;

use common::*;
use tracepatrol::config::AllowConfig;
use tracepatrol::error::TraceError;
use tracepatrol::store::{Filters, Reader, Writer};
use tracepatrol::trace1::{normalize_json_line, IngestMode};

const EVENT_ID_1: &str = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1,"id":"0102030405060708"}"#;

fn setup_state(state: &std::path::Path) {
    write_allowed_pairs(state, &["patrolworks:tracepatrol"]);
}

fn ingest_event(state: &std::path::Path, event: &str) -> std::process::Output {
    run_bin(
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
        event.as_bytes(),
    )
}

fn valid_decoded_event() -> tracepatrol::trace1::Event {
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    normalize_json_line(
        EVENT_ID_1.as_bytes(),
        &config,
        IngestMode::Common,
        Some(("patrolworks", "tracepatrol")),
    )
    .unwrap()
}

#[test]
fn writer_lock_second_writer_readers_ro_and_permissions() {
    let dir = TestDir::new("lock-perms");
    let state = dir.state_dir();
    setup_state(&state);
    let mut writer = Writer::open(&state).unwrap();
    let event = valid_decoded_event();
    writer.ingest_batch(std::slice::from_ref(&event)).unwrap();

    let state_meta = fs::symlink_metadata(&state).unwrap();
    assert_eq!(state_meta.permissions().mode() & 0o777, 0o700);
    for name in ["trace.db", "writer.lock", "trace.db-wal", "trace.db-shm"] {
        let path = state.join(name);
        if path.exists() {
            let meta = fs::symlink_metadata(&path).unwrap();
            assert_eq!(meta.permissions().mode() & 0o777, 0o600, "{name} mode");
            assert_eq!(meta.nlink(), 1, "{name} nlink");
        }
    }
    assert!(state.join("writer.lock").exists());

    assert!(matches!(Writer::open(&state), Err(TraceError::Locked)));
    let cli_ingest = ingest_event(&state, EVENT_ID_1);
    assert_eq!(error_code(&cli_ingest), "locked");
    let cli_prune = run_bin(
        &[
            "prune",
            "--state-dir",
            state.to_str().unwrap(),
            "--prefix-seq",
            "1",
        ],
        b"",
    );
    assert_eq!(error_code(&cli_prune), "locked");

    // Read-only reader and doctor work while the writer holds the lock.
    let reader = Reader::open(&state).unwrap();
    let meta = reader.meta().unwrap();
    let stored = reader
        .query(0, None, &Filters::default(), 10, None)
        .unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].seq, 1);
    let doctor =
        json_line(run_ok(&["doctor", "--state-dir", state.to_str().unwrap()], b"").as_bytes());
    assert_eq!(doctor["ok"], true);
    assert_eq!(doctor["writer_locked"], true);
    assert_eq!(doctor["store_id"], meta.store_id);
    assert_eq!(doctor["wal_budget_bytes"], 64 * 1024 * 1024);

    // Writer can ingest while a read-only reader exists; reader sees committed rows.
    let event2 = valid_decoded_event().with_changed_event_time(2);
    writer.ingest_batch(&[event2]).unwrap();
    let stored = reader
        .query(0, None, &Filters::default(), 10, None)
        .unwrap();
    assert_eq!(stored.len(), 2);
    drop(reader);
    drop(writer);

    // Lock file is never removed and a new writer can acquire after the previous one ends.
    assert!(state.join("writer.lock").exists());
    let writer2 = Writer::open(&state).unwrap();
    assert_eq!(writer2.meta().unwrap().next_seq, 3);
    drop(writer2);
}

trait EventExt {
    fn with_changed_event_time(self, event_time: u64) -> Self;
}

impl EventExt for tracepatrol::trace1::Event {
    fn with_changed_event_time(mut self, event_time: u64) -> Self {
        self.event_time = event_time;
        self.id = Some("0102030405060709".to_string());
        if let Some(duration) = self.duration_ms {
            self.end_time = Some(event_time + duration);
        }
        self
    }
}

#[test]
fn fail_closed_symlink_hardlink_modes_alias_and_strange_db() {
    // State dir permissions and symlink.
    let dir_perms = TestDir::new("bad-state-mode");
    let state = dir_perms.state_dir();
    setup_state(&state);
    fs::set_permissions(&state, fs::Permissions::from_mode(0o755)).unwrap();
    let out = ingest_event(&state, EVENT_ID_1);
    assert_eq!(error_code(&out), "rejected");

    let dir_symlink = TestDir::new("state-symlink");
    let real = dir_symlink.path.join("real");
    create_state_dir(&real);
    let link = dir_symlink.path.join("state-link");
    symlink(&real, &link).unwrap();
    write_allowed_pairs(&real, &["patrolworks:tracepatrol"]);
    let out = run_bin(
        &[
            "ingest",
            "--state-dir",
            link.to_str().unwrap(),
            "--project",
            "patrolworks",
            "--repository",
            "tracepatrol",
            "--allow-pair",
            "patrolworks:tracepatrol",
        ],
        EVENT_ID_1.as_bytes(),
    );
    assert_eq!(error_code(&out), "rejected");

    // Lock file mode/symlink/hardlink.
    let dir_lock = TestDir::new("bad-lock");
    let state = dir_lock.state_dir();
    setup_state(&state);
    write_0600(&state.join("writer.lock"), b"");
    fs::set_permissions(state.join("writer.lock"), fs::Permissions::from_mode(0o644)).unwrap();
    assert!(matches!(Writer::open(&state), Err(TraceError::Rejected(_))));

    let dir_lock_symlink = TestDir::new("lock-symlink");
    let state = dir_lock_symlink.state_dir();
    setup_state(&state);
    let other = dir_lock_symlink.path.join("other-lock");
    write_0600(&other, b"");
    symlink(&other, state.join("writer.lock")).unwrap();
    assert!(matches!(Writer::open(&state), Err(TraceError::Rejected(_))));

    let dir_lock_hardlink = TestDir::new("lock-hardlink");
    let state = dir_lock_hardlink.state_dir();
    setup_state(&state);
    write_0600(&state.join("writer.lock"), b"");
    fs::hard_link(
        state.join("writer.lock"),
        dir_lock_hardlink.path.join("alias.lock"),
    )
    .unwrap();
    assert!(matches!(Writer::open(&state), Err(TraceError::Rejected(_))));

    // DB permissions/symlink/hardlink.
    let dir_db = TestDir::new("bad-db");
    let state = dir_db.state_dir();
    setup_state(&state);
    assert!(ingest_event(&state, EVENT_ID_1).status.success());
    fs::set_permissions(state.join("trace.db"), fs::Permissions::from_mode(0o644)).unwrap();
    assert!(matches!(Reader::open(&state), Err(TraceError::Rejected(_))));
    assert!(matches!(Writer::open(&state), Err(TraceError::Rejected(_))));
    fs::set_permissions(state.join("trace.db"), fs::Permissions::from_mode(0o600)).unwrap();

    let dir_db_link = TestDir::new("db-symlink");
    let state = dir_db_link.state_dir();
    setup_state(&state);
    assert!(ingest_event(&state, EVENT_ID_1).status.success());
    let db_moved = dir_db_link.path.join("moved.db");
    fs::rename(state.join("trace.db"), &db_moved).unwrap();
    symlink(&db_moved, state.join("trace.db")).unwrap();
    assert!(matches!(Reader::open(&state), Err(TraceError::Rejected(_))));

    let dir_db_hard = TestDir::new("db-hardlink");
    let state = dir_db_hard.state_dir();
    setup_state(&state);
    assert!(ingest_event(&state, EVENT_ID_1).status.success());
    fs::hard_link(state.join("trace.db"), dir_db_hard.path.join("db-alias")).unwrap();
    assert!(matches!(Reader::open(&state), Err(TraceError::Rejected(_))));

    // Sidecar permission validation while present.
    let dir_wal = TestDir::new("bad-sidecar");
    let state = dir_wal.state_dir();
    setup_state(&state);
    assert!(ingest_event(&state, EVENT_ID_1).status.success());
    write_0600(&state.join("trace.db-wal"), b"");
    fs::set_permissions(
        state.join("trace.db-wal"),
        fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    assert!(matches!(Reader::open(&state), Err(TraceError::Rejected(_))));

    // Strange/corrupt DB fails closed; an empty pre-existing DB is not initialized over.
    let dir_empty = TestDir::new("empty-db");
    let state = dir_empty.state_dir();
    setup_state(&state);
    write_0600(&state.join("trace.db"), b"");
    assert!(Writer::open(&state).is_err());
    assert!(Reader::open(&state).is_err());

    let dir_strange = TestDir::new("strange-db");
    let state = dir_strange.state_dir();
    setup_state(&state);
    assert!(ingest_event(&state, EVENT_ID_1).status.success());
    fs::write(state.join("trace.db"), b"not a sqlite database").unwrap();
    assert!(matches!(Reader::open(&state), Err(TraceError::Database)));
    let doctor = run_bin(&["doctor", "--state-dir", state.to_str().unwrap()], b"");
    assert_eq!(error_code(&doctor), "database_error");
    assert!(matches!(Writer::open(&state), Err(TraceError::Database)));

    // Wrong application_id and schema checksum fail closed.
    let dir_app = TestDir::new("wrong-app-id");
    let state = dir_app.state_dir();
    setup_state(&state);
    assert!(ingest_event(&state, EVENT_ID_1).status.success());
    {
        let conn = rusqlite::Connection::open(state.join("trace.db")).unwrap();
        conn.execute_batch("PRAGMA application_id = 12345;")
            .unwrap();
    }
    assert!(Reader::open(&state).is_err());
    assert!(Writer::open(&state).is_err());

    let dir_checksum = TestDir::new("wrong-checksum");
    let state = dir_checksum.state_dir();
    setup_state(&state);
    assert!(ingest_event(&state, EVENT_ID_1).status.success());
    {
        let conn = rusqlite::Connection::open(state.join("trace.db")).unwrap();
        conn.execute(
            "UPDATE schema_history SET checksum = '0000000000000000000000000000000000000000000000000000000000000000'",
            [],
        )
        .unwrap();
    }
    assert!(Reader::open(&state).is_err());
    assert!(Writer::open(&state).is_err());
}

#[test]
fn protected_destination_and_input_alias_rejected() {
    let dir = TestDir::new("dest-alias");
    let state = dir.state_dir();
    setup_state(&state);
    assert!(ingest_event(&state, EVENT_ID_1).status.success());

    let db = state.join("trace.db");
    let out_db = run_bin(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--output",
            db.to_str().unwrap(),
        ],
        b"",
    );
    assert_eq!(error_code(&out_db), "rejected");

    let out_state = run_bin(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--output",
            state.to_str().unwrap(),
        ],
        b"",
    );
    assert_eq!(error_code(&out_state), "rejected");

    let out_dotdot = format!("{}/../state/trace.db", state.display());
    let out_dotdot = run_bin(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--output",
            &out_dotdot,
        ],
        b"",
    );
    assert_eq!(error_code(&out_dotdot), "rejected");

    let symlink_out = dir.path.join("symlink-out");
    symlink(&db, &symlink_out).unwrap();
    let out_symlink = run_bin(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--output",
            symlink_out.to_str().unwrap(),
        ],
        b"",
    );
    assert_eq!(error_code(&out_symlink), "rejected");

    let lock_alias = dir.path.join("lock-alias");
    fs::hard_link(state.join("writer.lock"), &lock_alias).unwrap();
    let out_hardlink = run_bin(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--output",
            lock_alias.to_str().unwrap(),
        ],
        b"",
    );
    assert_eq!(error_code(&out_hardlink), "rejected");

    let config_path = run_bin(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--output",
            state.join("allowed_pairs").to_str().unwrap(),
        ],
        b"",
    );
    assert_eq!(error_code(&config_path), "rejected");

    // Exporting to a normal file works; output is 0600.
    let good_out = dir.path.join("export.jsonl");
    let out_ok = run_bin(
        &[
            "export",
            "--state-dir",
            state.to_str().unwrap(),
            "--output",
            good_out.to_str().unwrap(),
        ],
        b"",
    );
    assert!(
        out_ok.status.success(),
        "{}",
        String::from_utf8_lossy(&out_ok.stderr)
    );
    assert_eq!(
        fs::symlink_metadata(&good_out)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert_eq!(fs::read_to_string(&good_out).unwrap().lines().count(), 1);

    // Ingest input pointing at protected state files is rejected without reading them.
    let in_db = run_bin(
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
            db.to_str().unwrap(),
        ],
        b"",
    );
    assert_eq!(error_code(&in_db), "rejected");
    let in_lock_alias = run_bin(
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
            lock_alias.to_str().unwrap(),
        ],
        b"",
    );
    assert_eq!(error_code(&in_lock_alias), "rejected");
}

#[test]
fn sigkill_child_helper() {
    let Some(state) = std::env::var_os("TRACEPATROL_TEST_SIGKILL_STATE") else {
        return;
    };
    let state = std::path::PathBuf::from(state);
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    let mut writer = Writer::open(&state).unwrap();
    let line = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1}"#;
    let event = normalize_json_line(
        line.as_bytes(),
        &config,
        IngestMode::Common,
        Some(("patrolworks", "tracepatrol")),
    )
    .unwrap();
    writer.ingest_batch(std::slice::from_ref(&event)).unwrap();
    println!("READY");
    let _ = std::io::stdout().flush();
    let mut index = 0u64;
    loop {
        let line = format!(
            r#"{{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":{},"id":"{:016x}"}}"#,
            10 + index,
            0x2000_0000_0000_0000u64 + index
        );
        let event = normalize_json_line(
            line.as_bytes(),
            &config,
            IngestMode::Common,
            Some(("patrolworks", "tracepatrol")),
        )
        .unwrap();
        let _ = writer.ingest_batch(&[event]);
        index += 1;
    }
}

#[test]
fn sigkill_while_writer_active_reopens_cleanly_and_never_reuses_seq() {
    let dir = TestDir::new("sigkill-writer");
    let state = dir.state_dir();
    setup_state(&state);
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "sigkill_child_helper", "--nocapture"])
        .env("TRACEPATROL_TEST_SIGKILL_STATE", &state)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line).unwrap();
        assert!(read > 0, "child died before READY");
        if line.trim() == "READY" {
            break;
        }
    }
    std::thread::sleep(Duration::from_millis(10));
    child.kill().unwrap();
    let status = child.wait().unwrap();
    #[cfg(unix)]
    assert!(status.code().is_none(), "expected SIGKILL termination");

    // Reopen cleanly, verify schema/integrity through Writer::open (quick_check + schema
    // checksum), and confirm seq never reuses existing values across the crash.
    let mut config = AllowConfig::default();
    config.add_pair("patrolworks:tracepatrol").unwrap();
    let reader = Reader::open(&state).unwrap();
    let before_meta = reader.meta().unwrap();
    let before = reader
        .query(0, None, &Filters::default(), 1000, None)
        .unwrap();
    assert!(!before.is_empty());
    let max_seq = before.iter().map(|event| event.seq).max().unwrap();
    assert_eq!(before_meta.next_seq, max_seq + 1);
    drop(reader);

    let mut writer = Writer::open(&state).unwrap();
    let line = format!(
        r#"{{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":999,"id":"{:016x}"}}"#,
        0x9999_0000_0000_0000u64
    );
    let event = normalize_json_line(
        line.as_bytes(),
        &config,
        IngestMode::Common,
        Some(("patrolworks", "tracepatrol")),
    )
    .unwrap();
    writer.ingest_batch(&[event]).unwrap();
    let meta = writer.meta().unwrap();
    assert_eq!(meta.next_seq, max_seq + 2);
    let reader = Reader::open(&state).unwrap();
    let after = reader
        .query(
            before_meta.next_seq - 1,
            None,
            &Filters::default(),
            10,
            None,
        )
        .unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].seq, max_seq + 1);
}

fn ingest_pair_event(
    state: &std::path::Path,
    project: &str,
    repository: &str,
    id: &str,
    allow_pair_flag: bool,
) -> std::process::Output {
    let line = format!(
        r#"{{"schema":"trace/1","project":"{project}","repository":"{repository}","kind":"log","event_time":1,"id":"{id}"}}"#
    );
    let pair = format!("{project}:{repository}");
    let mut args = vec![
        "ingest",
        "--state-dir",
        state.to_str().unwrap(),
        "--project",
        project,
        "--repository",
        repository,
    ];
    if allow_pair_flag {
        args.push("--allow-pair");
        args.push(&pair);
    }
    run_bin(&args, line.as_bytes())
}

#[test]
fn repository_owner_is_unique_across_invocations_config_edits_and_prune() {
    // A) Two CLI invocations using --allow-pair flags only: alpha:sharedrepo then beta:sharedrepo.
    let dir_flags = TestDir::new("repo-owner-flags");
    let state_flags = dir_flags.state_dir();
    let first = ingest_pair_event(&state_flags, "alpha", "sharedrepo", "11110001", true);
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    assert_eq!(json_line(&first.stdout)["accepted"], 1);
    let before_doctor = run_ok(
        &["doctor", "--state-dir", state_flags.to_str().unwrap()],
        b"",
    );
    let before_rows = json_lines(&run_ok(
        &["query", "--state-dir", state_flags.to_str().unwrap()],
        b"",
    ));
    assert_eq!(before_rows.len(), 1);
    assert_eq!(before_rows[0]["project"], "alpha");

    let conflict = ingest_pair_event(&state_flags, "beta", "sharedrepo", "22220002", true);
    assert!(
        !conflict.status.success(),
        "second project must be rejected"
    );
    assert_eq!(error_code(&conflict), "conflict");
    let stderr = String::from_utf8_lossy(&conflict.stderr);
    assert!(!stderr.contains("alpha"));
    assert!(!stderr.contains("beta"));
    assert!(!stderr.contains("sharedrepo"));
    let after_doctor = run_ok(
        &["doctor", "--state-dir", state_flags.to_str().unwrap()],
        b"",
    );
    assert_eq!(
        before_doctor, after_doctor,
        "conflict must have zero effect"
    );
    let after_rows = json_lines(&run_ok(
        &["query", "--state-dir", state_flags.to_str().unwrap()],
        b"",
    ));
    assert_eq!(after_rows.len(), 1);
    assert_eq!(after_rows[0]["project"], "alpha");

    // Same repository + same project remains allowed, including replay and new id.
    let replay = ingest_pair_event(&state_flags, "alpha", "sharedrepo", "11110001", true);
    assert!(replay.status.success());
    assert_eq!(json_line(&replay.stdout)["replayed"], 1);
    let same_project = ingest_pair_event(&state_flags, "alpha", "sharedrepo", "33330003", true);
    assert!(same_project.status.success());
    assert_eq!(json_line(&same_project.stdout)["accepted"], 1);
    let rows = json_lines(&run_ok(
        &["query", "--state-dir", state_flags.to_str().unwrap()],
        b"",
    ));
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["project"] == "alpha"));

    // B) Config file allowed_pairs edited between invocations.
    let dir_config = TestDir::new("repo-owner-config");
    let state_config = dir_config.state_dir();
    write_allowed_pairs(&state_config, &["alpha:sharedrepo"]);
    let first = ingest_pair_event(&state_config, "alpha", "sharedrepo", "aaaa0001", false);
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    write_allowed_pairs(&state_config, &["beta:sharedrepo"]);
    let conflict = ingest_pair_event(&state_config, "beta", "sharedrepo", "bbbb0002", false);
    assert!(!conflict.status.success());
    assert_eq!(error_code(&conflict), "conflict");
    let rows = json_lines(&run_ok(
        &["query", "--state-dir", state_config.to_str().unwrap()],
        b"",
    ));
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["project"], "alpha");

    // Registry survives prune: delete all events, then beta still conflicts, alpha still works.
    let prune = run_ok(
        &[
            "prune",
            "--state-dir",
            state_config.to_str().unwrap(),
            "--prefix-seq",
            "99",
        ],
        b"",
    );
    assert_eq!(json_line(prune.as_bytes())["deleted"], 1);
    let rows = json_lines(&run_ok(
        &[
            "query",
            "--state-dir",
            state_config.to_str().unwrap(),
            "--cursor",
            "1",
        ],
        b"",
    ));
    assert!(rows.is_empty());
    let conflict_after_prune =
        ingest_pair_event(&state_config, "beta", "sharedrepo", "bbbb0003", false);
    assert!(!conflict_after_prune.status.success());
    assert_eq!(error_code(&conflict_after_prune), "conflict");
    write_allowed_pairs(&state_config, &["alpha:sharedrepo"]);
    let allowed_after_prune =
        ingest_pair_event(&state_config, "alpha", "sharedrepo", "aaaa0004", false);
    assert!(
        allowed_after_prune.status.success(),
        "{}",
        String::from_utf8_lossy(&allowed_after_prune.stderr)
    );
    let rows = json_lines(&run_ok(
        &[
            "query",
            "--state-dir",
            state_config.to_str().unwrap(),
            "--cursor",
            "1",
        ],
        b"",
    ));
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["project"], "alpha");
}

#[test]
fn cli_uses_effective_uid_regardless_of_home_directory() {
    let expected_uid = tracepatrol::fsutil::current_uid().unwrap();
    // Prefer HOME directories owned by another uid (root-owned on non-root CI), including "/".
    let mut homes: Vec<String> = ["/", "/private/var/root", "/root"]
        .into_iter()
        .filter(|home| {
            fs::metadata(home)
                .map(|meta| meta.uid() != expected_uid)
                .unwrap_or(false)
        })
        .map(str::to_string)
        .collect();
    if homes.is_empty() {
        homes.push("/".to_string());
    }
    let dir = TestDir::new("home-independent-uid");
    let line = r#"{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1,"id":"f00d0001"}"#;
    for (index, home) in homes.iter().enumerate() {
        let state = dir.path.join(format!("state-{index}"));
        let output = run_bin_env(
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
            line.as_bytes(),
            &[("HOME", home.as_str())],
        );
        assert!(
            output.status.success(),
            "ingest with HOME={home} must use the real process uid: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(json_line(&output.stdout)["accepted"], 1);
        let state_meta = fs::symlink_metadata(&state).unwrap();
        assert_eq!(state_meta.uid(), expected_uid);
        assert_eq!(state_meta.permissions().mode() & 0o777, 0o700);
        let db_meta = fs::symlink_metadata(state.join("trace.db")).unwrap();
        assert_eq!(db_meta.uid(), expected_uid);
        assert_eq!(db_meta.permissions().mode() & 0o777, 0o600);
        let query = run_bin_env(
            &["query", "--state-dir", state.to_str().unwrap()],
            b"",
            &[("HOME", home.as_str())],
        );
        assert!(
            query.status.success(),
            "query with HOME={home} must use the real process uid: {}",
            String::from_utf8_lossy(&query.stderr)
        );
        assert_eq!(json_lines(&String::from_utf8_lossy(&query.stdout)).len(), 1);
    }
}

#[test]
fn tampered_repository_invariants_fail_closed_on_read_query_and_export() {
    let dir = TestDir::new("tampered-repo-invariant");
    let state = dir.state_dir();
    write_allowed_pairs(&state, &["alpha:sharedrepo"]);
    let ingest = ingest_pair_event(&state, "alpha", "sharedrepo", "77770001", false);
    assert!(ingest.status.success());

    // Tamper the persisted owner registry so an existing event has no matching owner.
    {
        let conn = rusqlite::Connection::open(state.join("trace.db")).unwrap();
        conn.execute(
            "UPDATE repositories SET project = 'beta' WHERE repository = 'sharedrepo'",
            [],
        )
        .unwrap();
    }
    assert!(matches!(Reader::open(&state), Err(TraceError::Database)));
    assert!(matches!(Writer::open(&state), Err(TraceError::Database)));
    let query = run_bin(&["query", "--state-dir", state.to_str().unwrap()], b"");
    assert_eq!(error_code(&query), "database_error");
    let export = run_bin(&["export", "--state-dir", state.to_str().unwrap()], b"");
    assert_eq!(error_code(&export), "database_error");
    let doctor = run_bin(&["doctor", "--state-dir", state.to_str().unwrap()], b"");
    assert_eq!(error_code(&doctor), "database_error");

    // Tamper event ownership instead: repository appears under alpha in registry but beta in events.
    {
        let conn = rusqlite::Connection::open(state.join("trace.db")).unwrap();
        conn.execute(
            "UPDATE repositories SET project = 'alpha' WHERE repository = 'sharedrepo'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE events SET project = 'beta' WHERE repository = 'sharedrepo'",
            [],
        )
        .unwrap();
    }
    assert!(matches!(Reader::open(&state), Err(TraceError::Database)));
    assert!(matches!(Writer::open(&state), Err(TraceError::Database)));
    let query = run_bin(&["query", "--state-dir", state.to_str().unwrap()], b"");
    assert_eq!(error_code(&query), "database_error");
    let export = run_bin(&["export", "--state-dir", state.to_str().unwrap()], b"");
    assert_eq!(error_code(&export), "database_error");
}
