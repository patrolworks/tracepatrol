use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::types::Value as SqlValue;
use rusqlite::{
    params, params_from_iter, Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior,
};
use serde_json::Value;

use crate::canonical::sha256_hex;
use crate::error::TraceError;
use crate::fsutil::{
    ensure_private_file, set_file_0600, validate_managed_file, validate_state_dir, FILE_MODE,
};
use crate::trace1::{
    Actor, Cost, ErrorType, Event, Instrument, Kind, Outcome, Status, Temporality, Unit,
};

pub const APP_ID: i64 = 0x5452_5054;
pub const SCHEMA_VERSION: i64 = 1;
pub const WAL_BUDGET_BYTES: u64 = 64 * 1024 * 1024;
pub const DEFAULT_PAGE_LIMIT: usize = 200;
pub const MAX_PAGE_LIMIT: usize = 1000;
pub const BUSY_TIMEOUT_MS: u64 = 1500;

pub const SCHEMA_SQL: &str = r#"
CREATE TABLE schema_history (
  version INTEGER PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
CREATE TABLE store_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  store_id TEXT NOT NULL,
  next_seq INTEGER NOT NULL CHECK (next_seq >= 1),
  last_pruned_seq INTEGER NOT NULL CHECK (last_pruned_seq >= 0),
  min_available_seq INTEGER NOT NULL CHECK (min_available_seq >= 1)
);
CREATE TABLE repositories (
  repository TEXT PRIMARY KEY,
  project TEXT NOT NULL
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY CHECK (seq >= 1),
  project TEXT NOT NULL,
  repository TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('log', 'span', 'metric')),
  event_time INTEGER NOT NULL CHECK (event_time >= 0),
  observed_at INTEGER NOT NULL CHECK (observed_at >= 0),
  event_id TEXT NULL,
  ingress_hash TEXT NOT NULL,
  ingress_json TEXT NOT NULL,
  trace_id TEXT NULL,
  span_id TEXT NULL,
  parent_span_id TEXT NULL,
  harness TEXT NULL,
  actor TEXT NULL,
  terminal TEXT NULL,
  session_id TEXT NULL,
  service TEXT NULL,
  name TEXT NULL,
  status TEXT NULL,
  duration_ms INTEGER NULL CHECK (duration_ms >= 0),
  end_time INTEGER NULL CHECK (end_time >= 0),
  tokens_input INTEGER NULL CHECK (tokens_input >= 0),
  tokens_output INTEGER NULL CHECK (tokens_output >= 0),
  cost_amount TEXT NULL,
  cost_currency TEXT NULL,
  tool TEXT NULL,
  outcome TEXT NULL,
  error_type TEXT NULL,
  metric_name TEXT NULL,
  instrument TEXT NULL,
  temporality TEXT NULL,
  unit TEXT NULL,
  value TEXT NULL,
  is_monotonic INTEGER NULL,
  start_time_unix_nano INTEGER NULL CHECK (start_time_unix_nano >= 0),
  flags INTEGER NULL CHECK (flags >= 0),
  attributes_json TEXT NULL,
  links_json TEXT NULL
);
CREATE UNIQUE INDEX events_id_unique
  ON events(project, repository, event_id) WHERE event_id IS NOT NULL;
CREATE UNIQUE INDEX events_span_unique
  ON events(project, repository, trace_id, span_id) WHERE kind = 'span';
CREATE INDEX events_filter_idx ON events(seq, project, repository, kind);
CREATE INDEX events_observed_idx ON events(observed_at, seq);
CREATE INDEX events_repository_idx ON events(repository, project);
"#;

const EVENT_COLUMNS: &str = "seq, project, repository, kind, event_time, observed_at, event_id, ingress_hash, ingress_json, trace_id, span_id, parent_span_id, harness, actor, terminal, session_id, service, name, status, duration_ms, end_time, tokens_input, tokens_output, cost_amount, cost_currency, tool, outcome, error_type, metric_name, instrument, temporality, unit, value, is_monotonic, start_time_unix_nano, flags, attributes_json, links_json";

pub fn schema_checksum() -> String {
    sha256_hex(SCHEMA_SQL.as_bytes())
}

fn random_hex(bytes: usize) -> Result<String, TraceError> {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).map_err(|_| TraceError::Io)?;
    Ok(hex::encode(buffer))
}

fn now_ns() -> Result<u64, TraceError> {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| TraceError::Io)?;
    let nanos = duration.as_nanos();
    if nanos > i64::MAX as u128 {
        return Err(TraceError::Rejected("clock out of range"));
    }
    Ok(nanos as u64)
}

fn encode_uri_path(path: &Path) -> String {
    use std::os::unix::ffi::OsStrExt;
    let mut out = String::new();
    for byte in path.as_os_str().as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '/' | '-' | '_' | '.' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn db_path(state_dir: &Path) -> PathBuf {
    state_dir.join("trace.db")
}
fn wal_path(state_dir: &Path) -> PathBuf {
    state_dir.join("trace.db-wal")
}
fn shm_path(state_dir: &Path) -> PathBuf {
    state_dir.join("trace.db-shm")
}
fn lock_path(state_dir: &Path) -> PathBuf {
    state_dir.join("writer.lock")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreMeta {
    pub store_id: String,
    pub next_seq: u64,
    pub last_pruned_seq: u64,
    pub min_available_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredEvent {
    pub seq: u64,
    pub observed_at: u64,
    pub event: Event,
}

#[derive(Debug, Clone, Default)]
pub struct Filters {
    pub project: Option<String>,
    pub repository: Option<String>,
    pub kind: Option<Kind>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IngestSummary {
    pub accepted: usize,
    pub replayed: usize,
    pub merged: usize,
}

#[derive(Debug, Clone, Default)]
pub struct PruneOptions {
    pub older_than_seconds: Option<u64>,
    pub max_bytes: Option<u64>,
    pub prefix_seq: Option<u64>,
    pub dry_run: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PruneSummary {
    pub dry_run: bool,
    pub deleted: u64,
    pub deleted_bytes: u64,
    pub store_id: String,
    pub next_seq: u64,
    pub last_pruned_seq: u64,
    pub min_available_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoctorReport {
    pub ok: bool,
    pub schema_version: i64,
    pub store_id: String,
    pub next_seq: u64,
    pub last_pruned_seq: u64,
    pub min_available_seq: u64,
    pub wal_budget_bytes: u64,
    pub writer_locked: bool,
}

struct ExistingRow {
    seq: u64,
    ingress_hash: String,
    event: Event,
}

pub struct Reader {
    conn: Connection,
    _state_dir: PathBuf,
}

pub struct Writer {
    conn: Connection,
    lock: File,
    state_dir: PathBuf,
}

impl Writer {
    pub fn open(state_dir: &Path) -> Result<Self, TraceError> {
        validate_state_dir(state_dir, true)?;
        let lock_path = lock_path(state_dir);
        let lock_before = if validate_managed_file(&lock_path, false)? {
            Some(fs::symlink_metadata(&lock_path)?)
        } else {
            None
        };
        let lock_file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(FILE_MODE)
            .open(&lock_path)?;
        let lock_after = lock_file.metadata()?;
        let uid = crate::fsutil::current_uid()?;
        if !lock_after.is_file()
            || lock_after.file_type().is_symlink()
            || lock_after.permissions().mode() & 0o777 != FILE_MODE
            || lock_after.uid() != uid
            || lock_after.nlink() != 1
        {
            return Err(TraceError::Rejected("invalid writer lock file"));
        }
        if let Some(before) = lock_before {
            if before.dev() != lock_after.dev() || before.ino() != lock_after.ino() {
                return Err(TraceError::Rejected("writer lock file changed"));
            }
        } else {
            set_file_0600(&lock_path)?;
        }
        match lock_file.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Err(TraceError::Locked),
            Err(TryLockError::Error(error)) => return Err(error.into()),
        }

        let path = db_path(state_dir);
        let db_existed = ensure_private_file(&path, true)?;
        let wal_existed = validate_managed_file(&wal_path(state_dir), false)?;
        let shm_existed = validate_managed_file(&shm_path(state_dir), false)?;
        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS))?;
        if !db_existed {
            initialize_database(&conn)?;
        }
        validate_schema(&conn)?;
        configure_writer(&conn)?;

        for (sidecar, existed) in [
            (wal_path(state_dir), wal_existed),
            (shm_path(state_dir), shm_existed),
        ] {
            if crate::fsutil::path_exists_no_follow(&sidecar)? {
                if !existed {
                    set_file_0600(&sidecar)?;
                }
                validate_managed_file(&sidecar, true)?;
            }
        }
        Ok(Self {
            conn,
            lock: lock_file,
            state_dir: state_dir.to_path_buf(),
        })
    }

    pub fn meta(&self) -> Result<StoreMeta, TraceError> {
        load_meta(&self.conn)
    }

    fn wal_size(&self) -> Result<u64, TraceError> {
        match fs::symlink_metadata(wal_path(&self.state_dir)) {
            Ok(meta) => Ok(meta.len()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(0),
            Err(error) => Err(error.into()),
        }
    }

    fn check_wal_budget(&mut self) -> Result<(), TraceError> {
        if self.wal_size()? >= WAL_BUDGET_BYTES {
            let (busy, _log, _checkpointed): (i64, i64, i64) =
                self.conn
                    .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                    })?;
            let _ = busy;
            if self.wal_size()? >= WAL_BUDGET_BYTES {
                return Err(TraceError::StorageBusy);
            }
        }
        Ok(())
    }

    pub fn ingest_batch(&mut self, events: &[Event]) -> Result<IngestSummary, TraceError> {
        self.ingest_batch_with_deadline(events, None)
    }

    pub fn ingest_batch_with_deadline(
        &mut self,
        events: &[Event],
        deadline: Option<Instant>,
    ) -> Result<IngestSummary, TraceError> {
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err(TraceError::Timeout);
        }
        if events.is_empty() {
            return Ok(IngestSummary::default());
        }
        self.check_wal_budget()?;
        let observed_at = now_ns()?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut meta = load_meta(&tx)?;
        let mut summary = IngestSummary::default();
        let mut inserted_seqs: Vec<u64> = Vec::new();
        let mut touched_repositories: BTreeSet<(String, String)> = BTreeSet::new();
        for event in events {
            register_repository(&tx, &event.project, &event.repository)?;
            touched_repositories.insert((event.repository.clone(), event.project.clone()));
            let ingress_json = event.canonical_ingress_json()?;
            let ingress_hash = sha256_hex(ingress_json.as_bytes());
            let existing_by_span = if event.kind == Kind::Span {
                let trace = event
                    .trace_id
                    .as_deref()
                    .ok_or(TraceError::Rejected("span trace_id"))?;
                let span = event
                    .span_id
                    .as_deref()
                    .ok_or(TraceError::Rejected("span span_id"))?;
                query_existing(
                    &tx,
                    "WHERE project = ?1 AND repository = ?2 AND trace_id = ?3 AND span_id = ?4 AND kind = 'span'",
                    params![event.project, event.repository, trace, span],
                )?
            } else {
                None
            };
            let existing_by_id = if let Some(id) = &event.id {
                query_existing(
                    &tx,
                    "WHERE project = ?1 AND repository = ?2 AND event_id = ?3",
                    params![event.project, event.repository, id],
                )?
            } else {
                None
            };
            // A span replayed under the same stable `id` (same row) with a divergent payload or a
            // forbidden status transition is an idempotency conflict (typed on `/v1/trace`);
            // span conflicts without an id stay generic.
            let span_conflict = if existing_by_id.is_some() {
                crate::error::IDEMPOTENCY_SPAN_ID_MISMATCH
            } else {
                "span payload mismatch"
            };
            let status_conflict = if existing_by_id.is_some() {
                crate::error::IDEMPOTENCY_SPAN_ID_MISMATCH
            } else {
                "span status transition"
            };
            match (existing_by_span, existing_by_id) {
                (Some(span_row), Some(id_row)) if span_row.seq != id_row.seq => {
                    return Err(TraceError::Conflict(crate::error::IDEMPOTENCY_SPAN_ID_ROWS));
                }
                (Some(row), _) => {
                    if !event.validates_span_duration() {
                        return Err(TraceError::Rejected("span requires duration_ms"));
                    }
                    if row.ingress_hash == ingress_hash {
                        summary.replayed += 1;
                        continue;
                    }
                    let mut existing_without_status = row.event.clone();
                    existing_without_status.status = None;
                    let mut incoming_without_status = event.clone();
                    incoming_without_status.status = None;
                    if existing_without_status != incoming_without_status {
                        return Err(TraceError::Conflict(span_conflict));
                    }
                    if row.event.status == event.status {
                        summary.replayed += 1;
                        continue;
                    }
                    let allowed = matches!(
                        (row.event.status, event.status),
                        (
                            None | Some(Status::Unknown),
                            Some(Status::Ok) | Some(Status::Error)
                        )
                    );
                    if !allowed {
                        return Err(TraceError::Conflict(status_conflict));
                    }
                    let status_text = event
                        .status
                        .map(Status::as_str)
                        .ok_or(TraceError::Conflict("span status transition"))?;
                    tx.execute(
                        "UPDATE events SET status = ?1 WHERE seq = ?2",
                        params![status_text, row.seq as i64],
                    )?;
                    summary.merged += 1;
                }
                (None, Some(row)) => {
                    if event.kind == Kind::Span {
                        return Err(TraceError::Conflict(crate::error::IDEMPOTENCY_ID_REUSED));
                    }
                    if row.ingress_hash == ingress_hash {
                        summary.replayed += 1;
                        continue;
                    }
                    return Err(TraceError::Conflict(crate::error::IDEMPOTENCY_ID_MISMATCH));
                }
                (None, None) => {
                    if !event.validates_span_duration() {
                        return Err(TraceError::Rejected("span requires duration_ms"));
                    }
                    let seq = meta.next_seq;
                    if seq > i64::MAX as u64 {
                        return Err(TraceError::StorageFull);
                    }
                    insert_event(&tx, seq, observed_at, event, &ingress_hash, &ingress_json)?;
                    inserted_seqs.push(seq);
                    meta.next_seq = seq + 1;
                    // keep min_available_seq correct for an empty/partially pruned store
                    if inserted_seqs.len() == 1 && meta.min_available_seq > seq {
                        meta.min_available_seq = seq;
                    }
                    summary.accepted += 1;
                }
            }
        }
        tx.execute(
            "UPDATE store_meta SET next_seq = ?1, min_available_seq = ?2 WHERE id = 1",
            params![meta.next_seq as i64, meta.min_available_seq as i64],
        )?;
        validate_repository_invariants_for(&tx, &touched_repositories)?;
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err(TraceError::Timeout);
        }
        tx.commit()?;
        validate_repository_invariants_for(&self.conn, &touched_repositories)?;
        Ok(summary)
    }

    pub fn prune(&mut self, options: &PruneOptions) -> Result<PruneSummary, TraceError> {
        if options.older_than_seconds.is_none()
            && options.max_bytes.is_none()
            && options.prefix_seq.is_none()
        {
            return Err(TraceError::Usage("prune requires a criterion"));
        }
        self.check_wal_budget()?;
        let mut meta = self.meta()?;
        let now = now_ns()?;
        let mut rows_stmt = self.conn.prepare(
            "SELECT seq, observed_at, length(ingress_json) FROM events ORDER BY seq ASC",
        )?;
        let rows: Vec<(u64, u64, u64)> = rows_stmt
            .query_map([], |row| {
                let seq: i64 = row.get(0)?;
                let observed: i64 = row.get(1)?;
                let bytes: i64 = row.get(2)?;
                Ok((seq as u64, observed as u64, bytes as u64))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(rows_stmt);
        let total_bytes: u64 = rows.iter().map(|(_, _, bytes)| *bytes).sum();
        let mut cutoffs: Vec<u64> = Vec::new();
        if let Some(prefix) = options.prefix_seq {
            let max = rows
                .iter()
                .filter(|(seq, _, _)| *seq <= prefix)
                .map(|(seq, _, _)| *seq)
                .max()
                .unwrap_or(0);
            cutoffs.push(max);
        }
        if let Some(seconds) = options.older_than_seconds {
            let age_ns = seconds.saturating_mul(1_000_000_000);
            let cutoff_time = now.saturating_sub(age_ns);
            let mut candidate = 0u64;
            for (seq, observed, _) in &rows {
                if *observed <= cutoff_time {
                    candidate = *seq;
                } else {
                    break;
                }
            }
            cutoffs.push(candidate);
        }
        if let Some(max_bytes) = options.max_bytes {
            if total_bytes <= max_bytes {
                cutoffs.push(0);
            } else {
                let mut deleted = 0u64;
                let mut candidate = 0u64;
                for (seq, _, bytes) in &rows {
                    deleted = deleted.saturating_add(*bytes);
                    candidate = *seq;
                    if total_bytes.saturating_sub(deleted) <= max_bytes {
                        break;
                    }
                }
                cutoffs.push(candidate);
            }
        }
        let cutoff = cutoffs.into_iter().min().unwrap_or(0);
        let to_delete: Vec<&(u64, u64, u64)> =
            rows.iter().filter(|(seq, _, _)| *seq <= cutoff).collect();
        let deleted_bytes: u64 = to_delete.iter().map(|(_, _, bytes)| *bytes).sum();
        let deleted_count = to_delete.len() as u64;
        let max_deleted = to_delete.iter().map(|(seq, _, _)| *seq).max().unwrap_or(0);
        let projected_last = meta.last_pruned_seq.max(max_deleted);
        let projected_min = rows
            .iter()
            .map(|(seq, _, _)| *seq)
            .filter(|seq| *seq > cutoff)
            .min()
            .unwrap_or(meta.next_seq);
        if options.dry_run {
            return Ok(PruneSummary {
                dry_run: true,
                deleted: deleted_count,
                deleted_bytes,
                store_id: meta.store_id,
                next_seq: meta.next_seq,
                last_pruned_seq: projected_last,
                min_available_seq: projected_min,
            });
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute("DELETE FROM events WHERE seq <= ?1", params![cutoff as i64])?;
        if changed > 0 {
            meta.last_pruned_seq = meta.last_pruned_seq.max(max_deleted);
            let min_seq: Option<i64> =
                tx.query_row("SELECT MIN(seq) FROM events", [], |row| row.get(0))?;
            meta.min_available_seq = match min_seq {
                Some(value) if value > 0 => value as u64,
                _ => meta.next_seq,
            };
            tx.execute(
                "UPDATE store_meta SET last_pruned_seq = ?1, min_available_seq = ?2 WHERE id = 1",
                params![meta.last_pruned_seq as i64, meta.min_available_seq as i64],
            )?;
        }
        tx.commit()?;
        Ok(PruneSummary {
            dry_run: false,
            deleted: deleted_count,
            deleted_bytes,
            store_id: meta.store_id,
            next_seq: meta.next_seq,
            last_pruned_seq: meta.last_pruned_seq,
            min_available_seq: meta.min_available_seq,
        })
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        let _ = self.lock.unlock();
    }
}

impl Reader {
    pub fn open(state_dir: &Path) -> Result<Self, TraceError> {
        validate_state_dir(state_dir, false)?;
        let path = db_path(state_dir);
        validate_managed_file(&path, true)?;
        let wal_existed = validate_managed_file(&wal_path(state_dir), false)?;
        let shm_existed = validate_managed_file(&shm_path(state_dir), false)?;
        let conn = if !wal_existed && !shm_existed {
            // Static read-only snapshot: immutable avoids SQLite creating empty WAL/SHM
            // sidecars as a side effect of a query/tail/export/doctor open.
            let uri = format!("file:{}?mode=ro&immutable=1", encode_uri_path(&path));
            Connection::open_with_flags(
                &uri,
                OpenFlags::SQLITE_OPEN_READ_ONLY
                    | OpenFlags::SQLITE_OPEN_URI
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?
        } else {
            Connection::open_with_flags(
                &path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?
        };
        conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS))?;
        conn.execute_batch("PRAGMA query_only = ON;")?;
        validate_schema(&conn)?;
        if wal_existed {
            validate_managed_file(&wal_path(state_dir), true)?;
        }
        if shm_existed {
            validate_managed_file(&shm_path(state_dir), true)?;
        }
        Ok(Self {
            conn,
            _state_dir: state_dir.to_path_buf(),
        })
    }

    pub fn meta(&self) -> Result<StoreMeta, TraceError> {
        load_meta(&self.conn)
    }

    pub fn doctor(state_dir: &Path) -> Result<DoctorReport, TraceError> {
        let reader = Self::open(state_dir)?;
        let meta = reader.meta()?;
        let lock_file = lock_path(state_dir);
        let writer_locked = if validate_managed_file(&lock_file, false)? {
            match OpenOptions::new().read(true).write(true).open(&lock_file) {
                Ok(file) => match file.try_lock() {
                    Ok(()) => {
                        let _ = file.unlock();
                        false
                    }
                    Err(TryLockError::WouldBlock) => true,
                    Err(TryLockError::Error(error)) => return Err(error.into()),
                },
                Err(error) => return Err(error.into()),
            }
        } else {
            false
        };
        Ok(DoctorReport {
            ok: true,
            schema_version: SCHEMA_VERSION,
            store_id: meta.store_id,
            next_seq: meta.next_seq,
            last_pruned_seq: meta.last_pruned_seq,
            min_available_seq: meta.min_available_seq,
            wal_budget_bytes: WAL_BUDGET_BYTES,
            writer_locked,
        })
    }

    pub fn validate_cursor(
        &self,
        store_id: Option<&str>,
        cursor: Option<u64>,
    ) -> Result<(StoreMeta, Option<u64>), TraceError> {
        let meta = self.meta()?;
        if let Some(expected) = store_id {
            if expected != meta.store_id {
                return Err(TraceError::StoreIdMismatch);
            }
        }
        let validated = if let Some(seq) = cursor {
            if seq < meta.last_pruned_seq {
                return Err(TraceError::CursorExpired);
            }
            Some(seq)
        } else {
            None
        };
        Ok((meta, validated))
    }

    pub fn query(
        &self,
        cursor: u64,
        store_id: Option<&str>,
        filters: &Filters,
        limit: usize,
        high_water: Option<u64>,
    ) -> Result<Vec<StoredEvent>, TraceError> {
        if limit == 0 || limit > MAX_PAGE_LIMIT {
            return Err(TraceError::InvalidField("limit must be 1..=1000"));
        }
        validate_filters(filters)?;
        let meta = self.meta()?;
        if let Some(expected) = store_id {
            if expected != meta.store_id {
                return Err(TraceError::StoreIdMismatch);
            }
        }
        if cursor < meta.last_pruned_seq {
            return Err(TraceError::CursorExpired);
        }
        let high = high_water.unwrap_or(meta.next_seq.saturating_sub(1));
        let high = high.min(i64::MAX as u64);
        let cursor = cursor.min(i64::MAX as u64);
        let mut sql = format!("SELECT {EVENT_COLUMNS} FROM events WHERE seq > ?1 AND seq <= ?2");
        let mut params_vec: Vec<SqlValue> = vec![
            SqlValue::Integer(cursor as i64),
            SqlValue::Integer(high as i64),
        ];
        if let Some(project) = &filters.project {
            sql.push_str(" AND project = ?");
            params_vec.push(SqlValue::Text(project.clone()));
        }
        if let Some(repository) = &filters.repository {
            sql.push_str(" AND repository = ?");
            params_vec.push(SqlValue::Text(repository.clone()));
        }
        if let Some(kind) = filters.kind {
            sql.push_str(" AND kind = ?");
            params_vec.push(SqlValue::Text(kind.as_str().to_string()));
        }
        sql.push_str(" ORDER BY seq ASC LIMIT ?");
        params_vec.push(SqlValue::Integer(limit as i64));
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(params_vec.iter()), row_to_stored)?;
        let mut events = Vec::new();
        for row in rows {
            events.push(row?);
        }
        Ok(events)
    }
}

pub struct ExportSession {
    state_dir: PathBuf,
    filters: Filters,
    store_id: String,
    next_cursor: u64,
    high_water: u64,
    page_size: usize,
    page_deadline: Duration,
    finished: bool,
}

impl ExportSession {
    pub fn start(
        state_dir: &Path,
        filters: Filters,
        cursor: u64,
        expected_store_id: Option<&str>,
        page_size: usize,
    ) -> Result<Self, TraceError> {
        if page_size == 0 || page_size > MAX_PAGE_LIMIT {
            return Err(TraceError::InvalidField("page size must be 1..=1000"));
        }
        validate_filters(&filters)?;
        let reader = Reader::open(state_dir)?;
        let meta = reader.meta()?;
        if let Some(expected) = expected_store_id {
            if expected != meta.store_id {
                return Err(TraceError::StoreIdMismatch);
            }
        }
        if cursor < meta.last_pruned_seq {
            return Err(TraceError::CursorExpired);
        }
        let high_water = meta.next_seq.saturating_sub(1);
        Ok(Self {
            state_dir: state_dir.to_path_buf(),
            filters,
            store_id: meta.store_id,
            next_cursor: cursor,
            high_water,
            page_size,
            page_deadline: Duration::from_secs(30),
            finished: cursor >= high_water,
        })
    }

    pub fn with_page_deadline(mut self, deadline: Duration) -> Self {
        self.page_deadline = deadline;
        self
    }

    pub fn store_id(&self) -> &str {
        &self.store_id
    }

    pub fn high_water(&self) -> u64 {
        self.high_water
    }

    pub fn next_cursor(&self) -> u64 {
        self.next_cursor
    }

    pub fn is_finished(&self) -> bool {
        self.finished
    }

    pub fn next_page(&mut self) -> Result<Vec<StoredEvent>, TraceError> {
        let started = Instant::now();
        if self.finished {
            return Ok(Vec::new());
        }
        if started.elapsed() > self.page_deadline {
            return Err(TraceError::Timeout);
        }
        let reader = Reader::open(&self.state_dir)?;
        let meta = reader.meta()?;
        if meta.store_id != self.store_id {
            return Err(TraceError::StoreIdMismatch);
        }
        if self.next_cursor < meta.last_pruned_seq {
            return Err(TraceError::CursorExpired);
        }
        let events = reader.query(
            self.next_cursor,
            Some(&self.store_id),
            &self.filters,
            self.page_size,
            Some(self.high_water),
        )?;
        if started.elapsed() > self.page_deadline {
            return Err(TraceError::Timeout);
        }
        if let Some(last) = events.last() {
            self.next_cursor = self.next_cursor.max(last.seq);
        }
        if events.len() < self.page_size || self.next_cursor >= self.high_water {
            self.finished = true;
        }
        Ok(events)
    }
}

fn validate_filters(filters: &Filters) -> Result<(), TraceError> {
    if let Some(project) = &filters.project {
        crate::config::validate_slug(project)?;
    }
    if let Some(repository) = &filters.repository {
        crate::config::validate_slug(repository)?;
    }
    Ok(())
}

fn configure_writer(conn: &Connection) -> Result<(), TraceError> {
    let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(TraceError::Database);
    }
    conn.execute_batch(&format!(
        "PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA journal_size_limit = {}; PRAGMA wal_autocheckpoint = 1000;",
        WAL_BUDGET_BYTES
    ))?;
    let limit: i64 = conn.query_row("PRAGMA journal_size_limit", [], |row| row.get(0))?;
    if limit != WAL_BUDGET_BYTES as i64 {
        return Err(TraceError::Database);
    }
    Ok(())
}

fn initialize_database(conn: &Connection) -> Result<(), TraceError> {
    conn.execute_batch(&format!("PRAGMA application_id = {APP_ID};"))?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(SCHEMA_SQL)?;
    tx.execute(
        "INSERT INTO schema_history(version, checksum, applied_at) VALUES (?1, ?2, ?3)",
        params![
            SCHEMA_VERSION,
            schema_checksum(),
            now_ns()?.min(i64::MAX as u64) as i64
        ],
    )?;
    let store_id = random_hex(16)?;
    tx.execute(
        "INSERT INTO store_meta(id, store_id, next_seq, last_pruned_seq, min_available_seq) VALUES (1, ?1, 1, 0, 1)",
        params![store_id],
    )?;
    tx.commit()?;
    Ok(())
}

fn validate_schema(conn: &Connection) -> Result<(), TraceError> {
    let app_id: i64 = conn.query_row("PRAGMA application_id", [], |row| row.get(0))?;
    if app_id != APP_ID {
        return Err(TraceError::Rejected("unknown database application_id"));
    }
    let integrity: String = conn.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(TraceError::Database);
    }
    let mut stmt = conn.prepare("SELECT version, checksum FROM schema_history ORDER BY version")?;
    let rows: Vec<(i64, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    if rows.len() != 1 || rows[0].0 != SCHEMA_VERSION || rows[0].1 != schema_checksum() {
        return Err(TraceError::Rejected("unknown database schema"));
    }
    let _ = load_meta(conn)?;
    validate_repository_invariants(conn)?;
    Ok(())
}

fn register_repository(
    conn: &Connection,
    project: &str,
    repository: &str,
) -> Result<(), TraceError> {
    let owner: Option<String> = conn
        .query_row(
            "SELECT project FROM repositories WHERE repository = ?1",
            params![repository],
            |row| row.get(0),
        )
        .optional()?;
    match owner {
        Some(existing) if existing != project => Err(TraceError::Conflict(
            "repository belongs to another project",
        )),
        Some(_) => Ok(()),
        None => {
            let conflicting_event: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM events WHERE repository = ?1 AND project <> ?2 LIMIT 1",
                    params![repository, project],
                    |row| row.get(0),
                )
                .optional()?;
            if conflicting_event.is_some() {
                return Err(TraceError::Conflict(
                    "repository belongs to another project",
                ));
            }
            conn.execute(
                "INSERT INTO repositories(repository, project) VALUES (?1, ?2)",
                params![repository, project],
            )?;
            Ok(())
        }
    }
}

fn validate_repository_invariants_for(
    conn: &Connection,
    repositories: &BTreeSet<(String, String)>,
) -> Result<(), TraceError> {
    for (repository, project) in repositories {
        let distinct_projects: i64 = conn.query_row(
            "SELECT COUNT(DISTINCT project) FROM events WHERE repository = ?1",
            params![repository],
            |row| row.get(0),
        )?;
        if distinct_projects > 1 {
            return Err(TraceError::Database);
        }
        let wrong_project: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM events WHERE repository = ?1 AND project <> ?2 LIMIT 1",
                params![repository, project],
                |row| row.get(0),
            )
            .optional()?;
        if wrong_project.is_some() {
            return Err(TraceError::Database);
        }
        let owner: Option<String> = conn
            .query_row(
                "SELECT project FROM repositories WHERE repository = ?1",
                params![repository],
                |row| row.get(0),
            )
            .optional()?;
        if owner.as_deref() != Some(project.as_str()) {
            return Err(TraceError::Database);
        }
    }
    Ok(())
}

fn validate_repository_invariants(conn: &Connection) -> Result<(), TraceError> {
    let mixed_event_owner: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM events GROUP BY repository HAVING COUNT(DISTINCT project) > 1 LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if mixed_event_owner.is_some() {
        return Err(TraceError::Database);
    }
    let orphan_event: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM events e LEFT JOIN repositories r ON r.repository = e.repository AND r.project = e.project WHERE r.repository IS NULL LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if orphan_event.is_some() {
        return Err(TraceError::Database);
    }
    Ok(())
}

fn load_meta(conn: &Connection) -> Result<StoreMeta, TraceError> {
    let row = conn
        .query_row(
            "SELECT store_id, next_seq, last_pruned_seq, min_available_seq FROM store_meta WHERE id = 1",
            [],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?
        .ok_or(TraceError::Database)?;
    if row.1 < 1 || row.2 < 0 || row.3 < 1 {
        return Err(TraceError::Database);
    }
    let meta = StoreMeta {
        store_id: row.0,
        next_seq: row.1 as u64,
        last_pruned_seq: row.2 as u64,
        min_available_seq: row.3 as u64,
    };
    if meta.store_id.len() != 32
        || !meta.store_id.bytes().all(|b| b.is_ascii_hexdigit())
        || meta.last_pruned_seq >= meta.next_seq
        || meta.min_available_seq > meta.next_seq
    {
        return Err(TraceError::Database);
    }
    Ok(meta)
}

fn query_existing<P: rusqlite::Params>(
    conn: &Connection,
    where_clause: &str,
    params: P,
) -> Result<Option<ExistingRow>, TraceError> {
    let sql = format!("SELECT {EVENT_COLUMNS} FROM events {where_clause} LIMIT 2");
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params, |row| {
        let stored = row_to_stored(row)?;
        let ingress_hash: String = row.get(7)?;
        Ok(ExistingRow {
            seq: stored.seq,
            ingress_hash,
            event: stored.event,
        })
    })?;
    let first = rows.next().transpose()?;
    if rows.next().is_some() {
        return Err(TraceError::Database);
    }
    Ok(first)
}

#[allow(clippy::too_many_arguments)]
fn insert_event(
    conn: &Connection,
    seq: u64,
    observed_at: u64,
    event: &Event,
    ingress_hash: &str,
    ingress_json: &str,
) -> Result<(), TraceError> {
    let attributes_json = if event.attributes.is_empty() {
        None
    } else {
        let mut map = serde_json::Map::new();
        for (key, value) in &event.attributes {
            map.insert(key.clone(), value.clone());
        }
        Some(crate::canonical::canonical_json(&Value::Object(map))?)
    };
    let links_json = if event.links.is_empty() {
        None
    } else {
        Some(crate::canonical::canonical_json(&Value::Array(
            event
                .links
                .iter()
                .map(|link| Value::String(link.clone()))
                .collect(),
        ))?)
    };
    let (tokens_input, tokens_output) = match event.tokens {
        Some((input, output)) => (Some(input as i64), Some(output as i64)),
        None => (None, None),
    };
    let (cost_amount, cost_currency) = match &event.cost {
        Some(cost) => (Some(cost.amount.clone()), Some(cost.currency.clone())),
        None => (None, None),
    };
    conn.execute(
        "INSERT INTO events(seq, project, repository, kind, event_time, observed_at, event_id, ingress_hash, ingress_json, trace_id, span_id, parent_span_id, harness, actor, terminal, session_id, service, name, status, duration_ms, end_time, tokens_input, tokens_output, cost_amount, cost_currency, tool, outcome, error_type, metric_name, instrument, temporality, unit, value, is_monotonic, start_time_unix_nano, flags, attributes_json, links_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,?33,?34,?35,?36,?37,?38)",
        params![
            seq as i64,
            event.project,
            event.repository,
            event.kind.as_str(),
            event.event_time as i64,
            observed_at as i64,
            event.id,
            ingress_hash,
            ingress_json,
            event.trace_id,
            event.span_id,
            event.parent_span_id,
            event.harness,
            event.actor.map(Actor::as_str),
            event.terminal,
            event.session_id,
            event.service,
            event.name,
            event.status.map(Status::as_str),
            event.duration_ms.map(|value| value as i64),
            event.end_time.map(|value| value as i64),
            tokens_input,
            tokens_output,
            cost_amount,
            cost_currency,
            event.tool,
            event.outcome.map(Outcome::as_str),
            event.error_type.map(ErrorType::as_str),
            event.metric_name,
            event.instrument.map(Instrument::as_str),
            event.temporality.map(Temporality::as_str),
            event.unit.map(Unit::as_str),
            event.value,
            event.is_monotonic.map(|value| if value { 1i64 } else { 0i64 }),
            event.start_time_unix_nano.map(|value| value as i64),
            event.flags.map(|value| value as i64),
            attributes_json,
            links_json,
        ],
    )?;
    Ok(())
}

fn row_to_stored(row: &Row<'_>) -> rusqlite::Result<StoredEvent> {
    let seq: i64 = row.get(0)?;
    let project: String = row.get(1)?;
    let repository: String = row.get(2)?;
    let kind_text: String = row.get(3)?;
    let event_time: i64 = row.get(4)?;
    let observed_at: i64 = row.get(5)?;
    let event_id: Option<String> = row.get(6)?;
    let _ingress_hash: String = row.get(7)?;
    let _ingress_json: String = row.get(8)?;
    let trace_id: Option<String> = row.get(9)?;
    let span_id: Option<String> = row.get(10)?;
    let parent_span_id: Option<String> = row.get(11)?;
    let harness: Option<String> = row.get(12)?;
    let actor: Option<String> = row.get(13)?;
    let terminal: Option<String> = row.get(14)?;
    let session_id: Option<String> = row.get(15)?;
    let service: Option<String> = row.get(16)?;
    let name: Option<String> = row.get(17)?;
    let status: Option<String> = row.get(18)?;
    let duration_ms: Option<i64> = row.get(19)?;
    let end_time: Option<i64> = row.get(20)?;
    let tokens_input: Option<i64> = row.get(21)?;
    let tokens_output: Option<i64> = row.get(22)?;
    let cost_amount: Option<String> = row.get(23)?;
    let cost_currency: Option<String> = row.get(24)?;
    let tool: Option<String> = row.get(25)?;
    let outcome: Option<String> = row.get(26)?;
    let error_type: Option<String> = row.get(27)?;
    let metric_name: Option<String> = row.get(28)?;
    let instrument: Option<String> = row.get(29)?;
    let temporality: Option<String> = row.get(30)?;
    let unit: Option<String> = row.get(31)?;
    let value: Option<String> = row.get(32)?;
    let is_monotonic: Option<i64> = row.get(33)?;
    let start_time_unix_nano: Option<i64> = row.get(34)?;
    let flags: Option<i64> = row.get(35)?;
    let attributes_json: Option<String> = row.get(36)?;
    let links_json: Option<String> = row.get(37)?;

    let kind = match kind_text.as_str() {
        "log" => Kind::Log,
        "span" => Kind::Span,
        "metric" => Kind::Metric,
        _ => {
            return Err(rusqlite::Error::InvalidColumnType(
                3,
                "kind".into(),
                rusqlite::types::Type::Text,
            ))
        }
    };
    let actor = match actor.as_deref() {
        Some("operator") => Some(Actor::Operator),
        Some("agent") => Some(Actor::Agent),
        Some("harness") => Some(Actor::Harness),
        Some("system") => Some(Actor::System),
        Some(_) => None,
        None => None,
    };
    let outcome = match outcome.as_deref() {
        Some("ok") => Some(Outcome::Ok),
        Some("error") => Some(Outcome::Error),
        Some("cancelled") => Some(Outcome::Cancelled),
        Some("unknown") => Some(Outcome::Unknown),
        _ => None,
    };
    let error_type = match error_type.as_deref() {
        Some("timeout") => Some(ErrorType::Timeout),
        Some("auth") => Some(ErrorType::Auth),
        Some("rate_limit") => Some(ErrorType::RateLimit),
        Some("tool") => Some(ErrorType::Tool),
        Some("parse") => Some(ErrorType::Parse),
        Some("internal") => Some(ErrorType::Internal),
        Some("unknown") => Some(ErrorType::Unknown),
        _ => None,
    };
    let status = match status.as_deref() {
        Some("unknown") => Some(Status::Unknown),
        Some("ok") => Some(Status::Ok),
        Some("error") => Some(Status::Error),
        Some("cancelled") => Some(Status::Cancelled),
        _ => None,
    };
    let instrument = match instrument.as_deref() {
        Some("gauge") => Some(Instrument::Gauge),
        Some("sum") => Some(Instrument::Sum),
        _ => None,
    };
    let temporality = match temporality.as_deref() {
        Some("delta") => Some(Temporality::Delta),
        Some("cumulative") => Some(Temporality::Cumulative),
        _ => None,
    };
    let unit = match unit.as_deref() {
        Some("ms") => Some(Unit::Ms),
        Some("s") => Some(Unit::S),
        Some("By") => Some(Unit::By),
        Some("1") => Some(Unit::One),
        Some("{token}") => Some(Unit::Token),
        Some("{request}") => Some(Unit::Request),
        _ => None,
    };
    let tokens = match (tokens_input, tokens_output) {
        (Some(input), Some(output)) => Some((input as u64, output as u64)),
        _ => None,
    };
    let cost = match (cost_amount, cost_currency) {
        (Some(amount), Some(currency)) => Some(Cost { amount, currency }),
        _ => None,
    };
    let mut attributes = BTreeMap::new();
    if let Some(text) = attributes_json {
        let value: Value = serde_json::from_str(&text).map_err(|_| {
            rusqlite::Error::InvalidColumnType(
                36,
                "attributes_json".into(),
                rusqlite::types::Type::Text,
            )
        })?;
        if let Value::Object(map) = value {
            for (key, value) in map {
                attributes.insert(key, value);
            }
        }
    }
    let links = match links_json {
        Some(text) => {
            let value: Value = serde_json::from_str(&text).map_err(|_| {
                rusqlite::Error::InvalidColumnType(
                    37,
                    "links_json".into(),
                    rusqlite::types::Type::Text,
                )
            })?;
            match value {
                Value::Array(items) => items
                    .into_iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect(),
                _ => Vec::new(),
            }
        }
        None => Vec::new(),
    };
    let event = Event {
        project,
        repository,
        kind,
        event_time: event_time as u64,
        id: event_id,
        trace_id,
        span_id,
        parent_span_id,
        harness,
        actor,
        terminal,
        session_id,
        service,
        name,
        status,
        duration_ms: duration_ms.map(|value| value as u64),
        end_time: end_time.map(|value| value as u64),
        tokens,
        cost,
        tool,
        outcome,
        error_type,
        metric_name,
        instrument,
        temporality,
        unit,
        value,
        is_monotonic: is_monotonic.map(|value| value != 0),
        start_time_unix_nano: start_time_unix_nano.map(|value| value as u64),
        flags: flags.map(|value| value as u32),
        attributes,
        links,
    };
    Ok(StoredEvent {
        seq: seq as u64,
        observed_at: observed_at as u64,
        event,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AllowConfig;
    use crate::trace1::{normalize_json_line, IngestMode};
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    fn temp_state(label: &str) -> (PathBuf, std::path::PathBuf) {
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).unwrap();
        let base = std::env::temp_dir().join(format!(
            "tracepatrol-store-unit-{label}-{}-{}",
            std::process::id(),
            hex::encode(random)
        ));
        let _ = fs::remove_dir_all(&base);
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(&base).unwrap();
        let state = base.join("state");
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(&state).unwrap();
        let pairs = state.join("allowed_pairs");
        fs::write(&pairs, b"patrolworks:tracepatrol\n").unwrap();
        fs::set_permissions(&pairs, fs::Permissions::from_mode(0o600)).unwrap();
        (base, state)
    }

    fn unit_event(time: u64, id: &str) -> Event {
        let mut config = AllowConfig::default();
        config.add_pair("patrolworks:tracepatrol").unwrap();
        let line = format!(
            r#"{{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":{time},"id":"{id}"}}"#
        );
        normalize_json_line(
            line.as_bytes(),
            &config,
            IngestMode::Common,
            Some(("patrolworks", "tracepatrol")),
        )
        .unwrap()
    }

    #[test]
    fn wal_budget_constant_and_pragma_craved() {
        assert_eq!(WAL_BUDGET_BYTES, 64 * 1024 * 1024);
        let (base, state) = temp_state("wal");
        let mut writer = Writer::open(&state).unwrap();
        let limit: i64 = writer
            .conn
            .query_row("PRAGMA journal_size_limit", [], |row| row.get(0))
            .unwrap();
        assert_eq!(limit, WAL_BUDGET_BYTES as i64);
        let sync: i64 = writer
            .conn
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        assert_eq!(sync, 2, "synchronous=FULL");
        let journal: String = writer
            .conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal.to_ascii_lowercase(), "wal");
        let _ = writer.ingest_batch(&[unit_event(1, "01020304")]);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn db_full_rolls_back_without_partial_effect() {
        let (base, state) = temp_state("full");
        let mut writer = Writer::open(&state).unwrap();
        let event = unit_event(100, "01020304");
        writer.ingest_batch(std::slice::from_ref(&event)).unwrap();
        let before_meta = writer.meta().unwrap();
        let page_count: i64 = writer
            .conn
            .query_row("PRAGMA page_count", [], |row| row.get(0))
            .unwrap();
        writer
            .conn
            .execute_batch(&format!("PRAGMA max_page_count = {page_count};"))
            .unwrap();
        writer
            .conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .unwrap();
        // Huge id/event time? Use an event with large canonical JSON via attributes is bounded;
        // instead remove a free page margin by setting max_page_count to current and insert;
        // if SQLite can reuse WAL without growing DB pages, loop with distinct rows until one
        // requires DB growth and fails.
        let mut failed = false;
        let mut inserted = 0u64;
        for index in 0..200u64 {
            let mut e = unit_event(1000 + index, &format!("bad{:032x}", index + 1));
            e.event_time = 1000 + index;
            match writer.ingest_batch(&[e]) {
                Ok(_) => inserted += 1,
                Err(TraceError::StorageFull) => {
                    failed = true;
                    break;
                }
                Err(other) => panic!("unexpected error: {other:?}"),
            }
        }
        assert!(
            failed,
            "DB full condition was not reached; test must exercise DiskFull"
        );
        let after_meta = writer.meta().unwrap();
        let reader = Reader::open(&state).unwrap();
        let rows = reader
            .query(0, None, &Filters::default(), 1000, None)
            .unwrap();
        assert_eq!(rows.len() as u64, 1 + inserted);
        // The failed batch was atomic: next_seq matches exactly accepted rows + 1.
        assert_eq!(after_meta.next_seq, 2 + inserted);
        assert_eq!(before_meta.next_seq, 2);
        let _ = fs::remove_dir_all(&base);
    }
}
