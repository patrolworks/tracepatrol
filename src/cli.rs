use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

use crate::canonical::canonical_json;
use crate::config::{AllowConfig, CliAllowFlags};
use crate::error::TraceError;
use crate::fsutil::FILE_MODE;
use crate::ingest::normalize_batch;
use crate::store::{
    DoctorReport, ExportSession, Filters, PruneOptions, Reader, Writer, DEFAULT_PAGE_LIMIT,
    MAX_PAGE_LIMIT,
};
use crate::trace1::{IngestMode, Kind};

const USAGE: &str = "\
tracepatrol — standalone local trace/1 telemetry store

USAGE:
  tracepatrol ingest --state-dir DIR --project P --repository R [--allow-pair P:R]... \\
      [--allow-session ID]... [--allow-terminal ID]... [--allow-name NAME]... \\
      [--from-export] [FILE|-]
  tracepatrol query --state-dir DIR [--project P] [--repository R] [--kind log|span|metric] \\
      [--cursor SEQ] [--store-id ID] [--limit N]
  tracepatrol tail  --state-dir DIR [--project P] [--repository R] [--kind log|span|metric] \\
      [--cursor SEQ] [--store-id ID] [--limit N]
  tracepatrol export --state-dir DIR [--project P] [--repository R] [--kind log|span|metric] \\
      [--cursor SEQ] [--store-id ID] [--limit N] [--output FILE]
  tracepatrol prune --state-dir DIR [--older-than-seconds N] [--max-bytes N] [--prefix-seq N] \\
      [--dry-run]
  tracepatrol cursor --state-dir DIR [--store-id ID] [--seq SEQ]
  tracepatrol doctor --state-dir DIR
  tracepatrol token --state-dir DIR [--rotate]
  tracepatrol emit --state-dir DIR --project P --repository R [--allow-pair P:R]... \\
      [--url http://127.0.0.1:4318/v1/trace] [--timeout-ms N] [--retries N] \\
      [--total-timeout-ms N]
      [--harness H] [--actor A] [--outcome O] [--run-id 32hex] [--card N] [--issue N] \\
      [--pr N] [--step S] [--token-type T] [FILE|-]
  tracepatrol serve --state-dir DIR [--bind 127.0.0.1|::1] [--port 4318] \\
      [--allow-pair P:R]... [--allow-session ID]... [--allow-terminal ID]... \\
      [--allow-name NAME]... [--default-project P --default-repository R] \\
      [--max-header-bytes N] [--max-wire-bytes N] [--max-uncompressed-bytes N] \\
      [--max-active N] [--max-queued N] [--max-connections N] [--max-budget-bytes N] [--deadline-ms N] \\
      [--max-records N] [--max-attrs N] [--max-string-bytes N] [--max-depth N] \\
      [--max-response-bytes N]
  tracepatrol --version | --help

Defaults: --state-dir $HOME/.local/share/tracepatrol; query/tail/export limit 200 (max 1000).
tail is a one-shot query (no follow); pass --cursor SEQ to resume after the last consumed seq.
Prune is global and prefix-only by seq; filters apply only to query/tail/export. Multiple prune
criteria intersect: prune deletes no more than the smallest cutoff of any criterion supplied.
emit skips missing/unreadable local state/token/allowlist or disallowed pair with sanitized typed
error on stderr and exit code 0; only usage/flag errors (unknown/missing/invalid flags) exit non-zero.
emit preserves a valid caller hex/UUID id or generates a CSPRNG 32-hex id before attempt 1; retries
use bounded per-attempt deadline/backoff under a total wall-clock cap (--total-timeout-ms,
default 5000). Pilot must pass explicit non-4318 --port/--url.
";

pub fn run(args: Vec<String>) -> Result<(), TraceError> {
    let mut iter = args.into_iter();
    let Some(command) = iter.next() else {
        return Err(TraceError::Usage("missing command"));
    };
    let rest: Vec<String> = expand_equals(iter.collect());
    match command.as_str() {
        "--help" | "-h" | "help" => {
            print!("{USAGE}");
            Ok(())
        }
        "--version" | "-V" => {
            println!("tracepatrol {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "ingest" => cmd_ingest(rest),
        "query" => cmd_query_or_tail(rest, false),
        "tail" => cmd_query_or_tail(rest, true),
        "export" => cmd_export(rest),
        "prune" => cmd_prune(rest),
        "cursor" => cmd_cursor(rest),
        "doctor" => cmd_doctor(rest),
        "token" => cmd_token(rest),
        "serve" => cmd_serve(rest),
        "emit" => cmd_emit(rest),
        _ => Err(TraceError::Usage("unknown command")),
    }
}

fn expand_equals(args: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for arg in args {
        if arg.starts_with("--") && arg.contains('=') {
            if let Some((key, value)) = arg.split_once('=') {
                out.push(key.to_string());
                out.push(value.to_string());
                continue;
            }
        }
        out.push(arg);
    }
    out
}

struct OptionParser {
    args: Vec<String>,
    index: usize,
}

impl OptionParser {
    fn new(args: Vec<String>) -> Self {
        Self { args, index: 0 }
    }

    fn next(&mut self) -> Result<Option<String>, TraceError> {
        if self.index >= self.args.len() {
            return Ok(None);
        }
        let arg = self.args[self.index].clone();
        self.index += 1;
        Ok(Some(arg))
    }

    fn value(&mut self, _name: &str) -> Result<String, TraceError> {
        let value = self
            .next()?
            .ok_or(TraceError::Usage("missing option value"))?;
        if value.is_empty() {
            Err(TraceError::Usage("empty option value"))
        } else {
            Ok(value)
        }
    }
}

fn parse_state_dir(value: Option<String>) -> PathBuf {
    if let Some(path) = value {
        return PathBuf::from(path);
    }
    let home = std::env::var_os("HOME").unwrap_or_else(|| ".".into());
    PathBuf::from(home).join(".local/share/tracepatrol")
}

fn parse_u64_value(value: &str, field: &'static str) -> Result<u64, TraceError> {
    value
        .parse::<u64>()
        .map_err(|_| TraceError::InvalidField(field))
}

fn parse_usize_limit(value: Option<String>, default: usize) -> Result<usize, TraceError> {
    let limit = match value {
        Some(raw) => parse_u64_value(&raw, "limit")? as usize,
        None => default,
    };
    if limit == 0 || limit > MAX_PAGE_LIMIT {
        return Err(TraceError::Usage("limit must be 1..=1000"));
    }
    Ok(limit)
}

fn parse_kind(value: Option<String>) -> Result<Option<Kind>, TraceError> {
    match value {
        None => Ok(None),
        Some(text) => match text.as_str() {
            "log" => Ok(Some(Kind::Log)),
            "span" => Ok(Some(Kind::Span)),
            "metric" => Ok(Some(Kind::Metric)),
            _ => Err(TraceError::Usage("kind must be log|span|metric")),
        },
    }
}

fn parse_filters(
    project: Option<String>,
    repository: Option<String>,
    kind_text: Option<String>,
) -> Result<Filters, TraceError> {
    if let Some(value) = &project {
        crate::config::validate_slug(value)?;
    }
    if let Some(value) = &repository {
        crate::config::validate_slug(value)?;
    }
    Ok(Filters {
        project,
        repository,
        kind: parse_kind(kind_text)?,
    })
}

#[derive(Default)]
struct QueryFlags {
    state_dir: Option<String>,
    project: Option<String>,
    repository: Option<String>,
    kind: Option<String>,
    cursor: Option<String>,
    store_id: Option<String>,
    limit: Option<String>,
    output: Option<String>,
}

fn parse_query_flags(args: Vec<String>, allow_output: bool) -> Result<QueryFlags, TraceError> {
    let mut flags = QueryFlags::default();
    let mut parser = OptionParser::new(args);
    while let Some(arg) = parser.next()? {
        match arg.as_str() {
            "--state-dir" => flags.state_dir = Some(parser.value("--state-dir")?),
            "--project" => flags.project = Some(parser.value("--project")?),
            "--repository" => flags.repository = Some(parser.value("--repository")?),
            "--kind" => flags.kind = Some(parser.value("--kind")?),
            "--cursor" => flags.cursor = Some(parser.value("--cursor")?),
            "--store-id" => flags.store_id = Some(parser.value("--store-id")?),
            "--limit" => flags.limit = Some(parser.value("--limit")?),
            "--output" if allow_output => flags.output = Some(parser.value("--output")?),
            _ => return Err(TraceError::Usage("unknown option")),
        }
    }
    Ok(flags)
}

fn print_events(events: &[crate::store::StoredEvent], store_id: &str) -> Result<(), TraceError> {
    let stdout = io::stdout();
    let mut lock = stdout.lock();
    for stored in events {
        let value = stored
            .event
            .export_value(store_id, stored.seq, stored.observed_at)?;
        let line = canonical_json(&value)?;
        writeln!(lock, "{line}").map_err(|_| TraceError::Io)?;
    }
    Ok(())
}

fn cmd_ingest(args: Vec<String>) -> Result<(), TraceError> {
    let mut state_dir: Option<String> = None;
    let mut project: Option<String> = None;
    let mut repository: Option<String> = None;
    let mut flags = CliAllowFlags::default();
    let mut from_export = false;
    let mut input_path: Option<String> = None;
    let mut parser = OptionParser::new(args);
    while let Some(arg) = parser.next()? {
        match arg.as_str() {
            "--state-dir" => state_dir = Some(parser.value("--state-dir")?),
            "--project" => project = Some(parser.value("--project")?),
            "--repository" => repository = Some(parser.value("--repository")?),
            "--allow-pair" => flags.pairs.push(parser.value("--allow-pair")?),
            "--allow-session" => flags.sessions.push(parser.value("--allow-session")?),
            "--allow-terminal" => flags.terminals.push(parser.value("--allow-terminal")?),
            "--allow-name" => flags.names.push(parser.value("--allow-name")?),
            "--from-export" => from_export = true,
            other if other.starts_with('-') && other != "-" => {
                return Err(TraceError::Usage("unknown option"))
            }
            other => {
                if input_path.is_some() {
                    return Err(TraceError::Usage("too many input files"));
                }
                input_path = Some(other.to_string());
            }
        }
    }
    let state_dir = parse_state_dir(state_dir);
    let config = AllowConfig::load(&state_dir, &flags, true)?;
    let pair = match (project.as_deref(), repository.as_deref()) {
        (Some(p), Some(r)) => {
            crate::config::validate_slug(p)?;
            crate::config::validate_slug(r)?;
            Some((p, r))
        }
        (None, None) if from_export => None,
        (None, None) => return Err(TraceError::Usage("--project and --repository are required")),
        _ => {
            return Err(TraceError::Usage(
                "--project and --repository must be provided together",
            ))
        }
    };
    let input = read_input(input_path.as_deref(), &state_dir)?;
    let mode = if from_export {
        IngestMode::FromExport
    } else {
        IngestMode::Common
    };
    let events = normalize_batch(&input, &config, mode, pair)?;
    let mut writer = Writer::open(&state_dir)?;
    let summary = writer.ingest_batch(&events)?;
    let meta = writer.meta()?;
    let output = json!({
        "accepted": summary.accepted,
        "replayed": summary.replayed,
        "merged": summary.merged,
        "store_id": meta.store_id,
        "next_seq": meta.next_seq,
    });
    println!("{}", canonical_json(&output)?);
    Ok(())
}

fn read_input(path: Option<&str>, state_dir: &Path) -> Result<Vec<u8>, TraceError> {
    match path {
        None | Some("-") => {
            let mut buffer = Vec::new();
            io::stdin()
                .read_to_end(&mut buffer)
                .map_err(|_| TraceError::Io)?;
            Ok(buffer)
        }
        Some(raw) => {
            let path = Path::new(raw);
            ensure_not_protected(path, state_dir)?;
            let meta = fs::symlink_metadata(path)?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(TraceError::Rejected("input must be a regular file"));
            }
            fs::read(path).map_err(|_| TraceError::Io)
        }
    }
}

fn cmd_query_or_tail(args: Vec<String>, _tail: bool) -> Result<(), TraceError> {
    let flags = parse_query_flags(args, false)?;
    let state_dir = parse_state_dir(flags.state_dir);
    let filters = parse_filters(flags.project, flags.repository, flags.kind)?;
    let cursor = match flags.cursor {
        Some(raw) => parse_u64_value(&raw, "cursor")?,
        None => 0,
    };
    let limit = parse_usize_limit(flags.limit, DEFAULT_PAGE_LIMIT)?;
    let reader = Reader::open(&state_dir)?;
    let meta = reader.meta()?;
    let events = reader.query(cursor, flags.store_id.as_deref(), &filters, limit, None)?;
    print_events(&events, &meta.store_id)
}

fn cmd_export(args: Vec<String>) -> Result<(), TraceError> {
    let flags = parse_query_flags(args, true)?;
    let state_dir = parse_state_dir(flags.state_dir);
    let filters = parse_filters(flags.project, flags.repository, flags.kind)?;
    let cursor = match flags.cursor {
        Some(raw) => parse_u64_value(&raw, "cursor")?,
        None => 0,
    };
    let requested_limit = match flags.limit {
        Some(raw) => {
            let value = parse_u64_value(&raw, "limit")? as usize;
            if value == 0 || value > MAX_PAGE_LIMIT {
                return Err(TraceError::Usage("limit must be 1..=1000"));
            }
            Some(value)
        }
        None => None,
    };
    let page_size = requested_limit.unwrap_or(DEFAULT_PAGE_LIMIT);
    let mut session = ExportSession::start(
        &state_dir,
        filters,
        cursor,
        flags.store_id.as_deref(),
        page_size,
    )?;
    let store_id = session.store_id().to_string();
    if let Some(raw) = &flags.output {
        let path = Path::new(raw);
        ensure_not_protected(path, &state_dir)?;
        write_export_atomic(path, |file| {
            let mut emitted = 0usize;
            loop {
                let page = session.next_page()?;
                if page.is_empty() {
                    break;
                }
                for stored in &page {
                    let value =
                        stored
                            .event
                            .export_value(&store_id, stored.seq, stored.observed_at)?;
                    let line = canonical_json(&value)?;
                    writeln!(file, "{line}").map_err(|_| TraceError::Io)?;
                    emitted += 1;
                }
                if requested_limit.is_some_and(|limit| emitted >= limit) {
                    break;
                }
                if session.is_finished() {
                    break;
                }
            }
            Ok(())
        })?;
    } else {
        let mut emitted = 0usize;
        loop {
            let page = session.next_page()?;
            if page.is_empty() {
                break;
            }
            print_events(&page, &store_id)?;
            emitted += page.len();
            if requested_limit.is_some_and(|limit| emitted >= limit) {
                break;
            }
            if session.is_finished() {
                break;
            }
        }
    }
    Ok(())
}

fn write_export_atomic<F>(path: &Path, write_body: F) -> Result<(), TraceError>
where
    F: FnOnce(&mut fs::File) -> Result<(), TraceError>,
{
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(TraceError::Rejected("output must be a regular file"));
            }
            if meta.nlink() != 1 {
                return Err(TraceError::Rejected("output must not be hardlinked"));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err(TraceError::Io),
    }
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut nonce = [0u8; 8];
    getrandom::fill(&mut nonce).map_err(|_| TraceError::Io)?;
    let temp_path = parent.join(format!(
        ".tracepatrol-export-{}-{}.tmp",
        std::process::id(),
        hex::encode(nonce)
    ));
    let write_result = (|| -> Result<(), TraceError> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(FILE_MODE)
            .open(&temp_path)
            .map_err(|_| TraceError::Io)?;
        let mut permissions = file.metadata().map_err(|_| TraceError::Io)?.permissions();
        permissions.set_mode(FILE_MODE);
        file.set_permissions(permissions)
            .map_err(|_| TraceError::Io)?;
        write_body(&mut file)?;
        file.flush().map_err(|_| TraceError::Io)?;
        drop(file);
        fs::rename(&temp_path, path).map_err(|_| TraceError::Io)?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    write_result
}

fn cmd_prune(args: Vec<String>) -> Result<(), TraceError> {
    let mut state_dir: Option<String> = None;
    let mut options = PruneOptions::default();
    let mut parser = OptionParser::new(args);
    while let Some(arg) = parser.next()? {
        match arg.as_str() {
            "--state-dir" => state_dir = Some(parser.value("--state-dir")?),
            "--older-than-seconds" => {
                options.older_than_seconds = Some(parse_u64_value(
                    &parser.value("--older-than-seconds")?,
                    "older_than_seconds",
                )?)
            }
            "--max-bytes" => {
                options.max_bytes =
                    Some(parse_u64_value(&parser.value("--max-bytes")?, "max_bytes")?)
            }
            "--prefix-seq" | "--before-seq" => {
                options.prefix_seq = Some(parse_u64_value(
                    &parser.value("--prefix-seq")?,
                    "prefix_seq",
                )?)
            }
            "--dry-run" => options.dry_run = true,
            _ => return Err(TraceError::Usage("unknown option")),
        }
    }
    let state_dir = parse_state_dir(state_dir);
    let mut writer = Writer::open(&state_dir)?;
    let summary = writer.prune(&options)?;
    let output = json!({
        "dry_run": summary.dry_run,
        "deleted": summary.deleted,
        "deleted_bytes": summary.deleted_bytes,
        "store_id": summary.store_id,
        "next_seq": summary.next_seq,
        "last_pruned_seq": summary.last_pruned_seq,
        "min_available_seq": summary.min_available_seq,
    });
    println!("{}", canonical_json(&output)?);
    Ok(())
}

fn cmd_cursor(args: Vec<String>) -> Result<(), TraceError> {
    let mut state_dir: Option<String> = None;
    let mut store_id: Option<String> = None;
    let mut seq: Option<String> = None;
    let mut parser = OptionParser::new(args);
    while let Some(arg) = parser.next()? {
        match arg.as_str() {
            "--state-dir" => state_dir = Some(parser.value("--state-dir")?),
            "--store-id" => store_id = Some(parser.value("--store-id")?),
            "--seq" => seq = Some(parser.value("--seq")?),
            _ => return Err(TraceError::Usage("unknown option")),
        }
    }
    let state_dir = parse_state_dir(state_dir);
    let reader = Reader::open(&state_dir)?;
    let seq_value = match seq {
        Some(raw) => Some(parse_u64_value(&raw, "seq")?),
        None => None,
    };
    let (meta, validated) = reader.validate_cursor(store_id.as_deref(), seq_value)?;
    let current = validated.unwrap_or_else(|| meta.next_seq.saturating_sub(1));
    let output = json!({
        "store_id": meta.store_id,
        "seq": current,
        "next_seq": meta.next_seq,
        "last_pruned_seq": meta.last_pruned_seq,
        "min_available_seq": meta.min_available_seq,
    });
    println!("{}", canonical_json(&output)?);
    Ok(())
}

fn cmd_doctor(args: Vec<String>) -> Result<(), TraceError> {
    let mut state_dir: Option<String> = None;
    let mut parser = OptionParser::new(args);
    while let Some(arg) = parser.next()? {
        match arg.as_str() {
            "--state-dir" => state_dir = Some(parser.value("--state-dir")?),
            _ => return Err(TraceError::Usage("unknown option")),
        }
    }
    let state_dir = parse_state_dir(state_dir);
    let report = Reader::doctor(&state_dir)?;
    let output = doctor_json(&report);
    println!("{}", canonical_json(&output)?);
    Ok(())
}

fn doctor_json(report: &DoctorReport) -> Value {
    json!({
        "ok": report.ok,
        "schema_version": report.schema_version,
        "store_id": report.store_id,
        "next_seq": report.next_seq,
        "last_pruned_seq": report.last_pruned_seq,
        "min_available_seq": report.min_available_seq,
        "wal_budget_bytes": report.wal_budget_bytes,
        "writer_locked": report.writer_locked,
    })
}

fn protected_paths(state_dir: &Path) -> Vec<PathBuf> {
    vec![
        state_dir.to_path_buf(),
        state_dir.join("trace.db"),
        state_dir.join("trace.db-wal"),
        state_dir.join("trace.db-shm"),
        state_dir.join("writer.lock"),
        state_dir.join("allowed_pairs"),
        state_dir.join("allowlists"),
    ]
}

fn ensure_not_protected(target: &Path, state_dir: &Path) -> Result<(), TraceError> {
    let canonical_state = fs::canonicalize(state_dir).unwrap_or_else(|_| state_dir.to_path_buf());
    let canonical_target = fs::canonicalize(target).unwrap_or_else(|_| {
        if let (Some(parent), Some(name)) = (target.parent(), target.file_name()) {
            let canonical_parent =
                fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
            canonical_parent.join(name)
        } else {
            target.to_path_buf()
        }
    });
    if canonical_target == canonical_state {
        return Err(TraceError::Rejected(
            "destination coincides with state directory",
        ));
    }
    let target_meta = fs::symlink_metadata(target).ok();
    for protected in protected_paths(state_dir) {
        let canonical_protected =
            fs::canonicalize(&protected).unwrap_or_else(|_| protected.clone());
        if canonical_target == canonical_protected {
            return Err(TraceError::Rejected(
                "destination coincides with protected state path",
            ));
        }
        if let (Some(target_meta), Ok(protected_meta)) =
            (&target_meta, fs::symlink_metadata(&protected))
        {
            if target_meta.dev() == protected_meta.dev()
                && target_meta.ino() == protected_meta.ino()
            {
                return Err(TraceError::Rejected(
                    "destination aliases protected state file",
                ));
            }
        }
    }
    Ok(())
}

fn cmd_token(args: Vec<String>) -> Result<(), TraceError> {
    let mut state_dir: Option<String> = None;
    let mut rotate = false;
    let mut parser = OptionParser::new(args);
    while let Some(arg) = parser.next()? {
        match arg.as_str() {
            "--state-dir" => state_dir = Some(parser.value("--state-dir")?),
            "--rotate" => rotate = true,
            _ => return Err(TraceError::Usage("unknown option")),
        }
    }
    let state_dir = parse_state_dir(state_dir);
    crate::otlp::generate_token(&state_dir, rotate)?;
    let output = json!({"created": true, "file": crate::otlp::TOKEN_FILE});
    println!("{}", canonical_json(&output)?);
    Ok(())
}

fn parse_limit_usize(value: String, field: &'static str) -> Result<usize, TraceError> {
    value
        .parse::<usize>()
        .ok()
        .filter(|parsed| *parsed > 0)
        .ok_or(TraceError::InvalidConfig(field))
}

fn emit_skip(error: TraceError) -> Result<(), TraceError> {
    let value = json!({
        "error": {
            "code": error.code(),
            "message": error.message(),
        }
    });
    if let Ok(text) = canonical_json(&value) {
        let _ = writeln!(io::stderr(), "{text}");
    }
    Ok(())
}

fn cmd_emit(args: Vec<String>) -> Result<(), TraceError> {
    let mut state_dir: Option<String> = None;
    let mut project: Option<String> = None;
    let mut repository: Option<String> = None;
    let mut allow_flags = CliAllowFlags::default();
    let mut url = "http://127.0.0.1:4318/v1/trace".to_string();
    let mut timeout_ms: u64 = 300;
    let mut total_timeout_ms: u64 = 5_000;
    let mut retries: usize = 2;
    let mut context = crate::emit::EmitContext::default();
    let mut input_path: Option<String> = None;
    let mut parser = OptionParser::new(args);
    while let Some(arg) = parser.next()? {
        match arg.as_str() {
            "--state-dir" => state_dir = Some(parser.value("--state-dir")?),
            "--project" => project = Some(parser.value("--project")?),
            "--repository" => repository = Some(parser.value("--repository")?),
            "--allow-pair" => allow_flags.pairs.push(parser.value("--allow-pair")?),
            "--allow-session" => allow_flags.sessions.push(parser.value("--allow-session")?),
            "--allow-terminal" => allow_flags
                .terminals
                .push(parser.value("--allow-terminal")?),
            "--allow-name" => allow_flags.names.push(parser.value("--allow-name")?),
            "--url" => url = parser.value("--url")?,
            "--timeout-ms" => {
                timeout_ms = parser
                    .value("--timeout-ms")?
                    .parse::<u64>()
                    .ok()
                    .filter(|value| *value > 0 && *value <= 60_000)
                    .ok_or(TraceError::InvalidConfig("invalid timeout_ms"))?
            }
            "--retries" => {
                retries = parser
                    .value("--retries")?
                    .parse::<usize>()
                    .map_err(|_| TraceError::InvalidConfig("invalid retries"))?
            }
            "--total-timeout-ms" => {
                total_timeout_ms = parser
                    .value("--total-timeout-ms")?
                    .parse::<u64>()
                    .ok()
                    .filter(|value| *value > 0 && *value <= 60_000)
                    .ok_or(TraceError::InvalidConfig("invalid total_timeout_ms"))?
            }
            "--harness" => context.harness = Some(parser.value("--harness")?),
            "--actor" => context.actor = Some(parser.value("--actor")?),
            "--outcome" => context.outcome = Some(parser.value("--outcome")?),
            "--run-id" => context.run_id = Some(parser.value("--run-id")?),
            "--card" => context.card = Some(parser.value("--card")?),
            "--issue" => context.issue = Some(parser.value("--issue")?),
            "--pr" => context.pr = Some(parser.value("--pr")?),
            "--step" => context.step = Some(parser.value("--step")?),
            "--token-type" => context.token_type = Some(parser.value("--token-type")?),
            other if other.starts_with('-') && other != "-" => {
                return Err(TraceError::Usage("unknown option"))
            }
            other => {
                if input_path.is_some() {
                    return Err(TraceError::Usage("too many input files"));
                }
                input_path = Some(other.to_string());
            }
        }
    }
    let project = project.ok_or(TraceError::Usage("--project is required"))?;
    let repository = repository.ok_or(TraceError::Usage("--repository is required"))?;
    crate::config::validate_slug(&project)
        .map_err(|_| TraceError::Usage("invalid project slug"))?;
    crate::config::validate_slug(&repository)
        .map_err(|_| TraceError::Usage("invalid repository slug"))?;
    // Flag syntax/usage errors above may return non-zero; local state/token/allowlist
    // unavailability below is a telemetry skip and must keep exit code 0.
    let (host, port) = crate::emit::parse_endpoint(&url)
        .map_err(|_| TraceError::Usage("invalid emit endpoint"))?;
    let state_dir = parse_state_dir(state_dir);
    let allow = match AllowConfig::load(&state_dir, &allow_flags, false) {
        Ok(allow) => allow,
        Err(error) => return emit_skip(error),
    };
    if let Err(error) = allow.require_pair(&project, &repository) {
        return emit_skip(error);
    }
    if context.run_id.is_none() {
        if let Ok(public_run_id) = std::env::var("TRACEPATROL_RUN_ID") {
            context.run_id = Some(public_run_id);
        }
    }
    // Token only from the 0600 state-dir file; never argv/env/stdout/log.
    let token = match crate::otlp::load_token(&state_dir) {
        Ok(token) => token,
        Err(error) => return emit_skip(error),
    };
    let input = match read_input(input_path.as_deref(), &state_dir) {
        Ok(input) => input,
        Err(error) => return emit_skip(error),
    };
    let text = match std::str::from_utf8(&input) {
        Ok(text) => text,
        Err(_) => return emit_skip(TraceError::InvalidJson),
    };
    let raw_events = match crate::emit::parse_input_events(text) {
        Ok(events) => events,
        Err(error) => return emit_skip(error),
    };
    if raw_events.is_empty() {
        return Ok(());
    }
    let mut prepared = Vec::with_capacity(raw_events.len());
    for event in raw_events {
        match crate::emit::prepare_event(event, &project, &repository, &context) {
            Ok(event) => prepared.push(event),
            Err(error) => return emit_skip(error),
        }
    }
    let body = match crate::emit::encode_batch(&prepared) {
        Ok(body) => body,
        Err(error) => return emit_skip(error),
    };
    let outcome = crate::emit::post_with_retries(
        &host,
        port,
        token.as_slice(),
        &body,
        Duration::from_millis(timeout_ms),
        retries,
        Duration::from_millis(total_timeout_ms),
    );
    if let Some(response) = outcome.body {
        println!("{response}");
    }
    // Delivery failures/timeouts/retries/skip never alter the caller flow exit code.
    Ok(())
}

fn cmd_serve(args: Vec<String>) -> Result<(), TraceError> {
    let mut state_dir: Option<String> = None;
    let mut bind_host = "127.0.0.1".to_string();
    let mut port: u16 = 4318;
    let mut allow_flags = CliAllowFlags::default();
    let mut default_project: Option<String> = None;
    let mut default_repository: Option<String> = None;
    let mut limits = crate::otlp::DEFAULT_LIMITS;
    let mut parser = OptionParser::new(args);
    while let Some(arg) = parser.next()? {
        match arg.as_str() {
            "--state-dir" => state_dir = Some(parser.value("--state-dir")?),
            "--bind" => bind_host = parser.value("--bind")?,
            "--port" => {
                port = parser
                    .value("--port")?
                    .parse::<u16>()
                    .map_err(|_| TraceError::InvalidConfig("invalid port"))?
            }
            "--allow-pair" => allow_flags.pairs.push(parser.value("--allow-pair")?),
            "--allow-session" => allow_flags.sessions.push(parser.value("--allow-session")?),
            "--allow-terminal" => allow_flags
                .terminals
                .push(parser.value("--allow-terminal")?),
            "--allow-name" => allow_flags.names.push(parser.value("--allow-name")?),
            "--default-project" => default_project = Some(parser.value("--default-project")?),
            "--default-repository" => {
                default_repository = Some(parser.value("--default-repository")?)
            }
            "--max-header-bytes" => {
                limits.max_header_bytes =
                    parse_limit_usize(parser.value("--max-header-bytes")?, "max_header_bytes")?
            }
            "--max-wire-bytes" => {
                limits.max_wire_bytes =
                    parse_limit_usize(parser.value("--max-wire-bytes")?, "max_wire_bytes")?
            }
            "--max-uncompressed-bytes" => {
                limits.max_uncompressed_bytes = parse_limit_usize(
                    parser.value("--max-uncompressed-bytes")?,
                    "max_uncompressed_bytes",
                )?
            }
            "--max-active" => {
                limits.max_active = parse_limit_usize(parser.value("--max-active")?, "max_active")?
            }
            "--max-queued" => {
                limits.max_queued = parse_limit_usize(parser.value("--max-queued")?, "max_queued")?
            }
            "--max-connections" => {
                limits.max_connections =
                    parse_limit_usize(parser.value("--max-connections")?, "max_connections")?
            }
            "--max-budget-bytes" => {
                limits.global_budget_bytes =
                    parse_limit_usize(parser.value("--max-budget-bytes")?, "max_budget_bytes")?
            }
            "--deadline-ms" => {
                limits.deadline_ms = parser
                    .value("--deadline-ms")?
                    .parse::<u64>()
                    .ok()
                    .filter(|value| *value > 0)
                    .ok_or(TraceError::InvalidConfig("deadline_ms"))?
            }
            "--max-records" => {
                limits.max_records =
                    parse_limit_usize(parser.value("--max-records")?, "max_records")?
            }
            "--max-attrs" => {
                limits.max_attrs = parse_limit_usize(parser.value("--max-attrs")?, "max_attrs")?
            }
            "--max-string-bytes" => {
                limits.max_string_bytes =
                    parse_limit_usize(parser.value("--max-string-bytes")?, "max_string_bytes")?
            }
            "--max-depth" => {
                limits.max_depth = parse_limit_usize(parser.value("--max-depth")?, "max_depth")?
            }
            "--max-response-bytes" => {
                limits.max_response_bytes =
                    parse_limit_usize(parser.value("--max-response-bytes")?, "max_response_bytes")?
            }
            "--local-trusted" => {
                return Err(TraceError::Usage(
                    "local-trusted opt-out requires PM acceptance and is not enabled",
                ))
            }
            _ => return Err(TraceError::Usage("unknown option")),
        }
    }
    let default_pair = match (default_project, default_repository) {
        (None, None) => None,
        (Some(project), Some(repository)) => Some((project, repository)),
        _ => {
            return Err(TraceError::InvalidConfig(
                "default project and repository must be provided together",
            ))
        }
    };
    let state_dir = parse_state_dir(state_dir);
    let allow = AllowConfig::load(&state_dir, &allow_flags, true)?;
    let token = crate::otlp::load_token(&state_dir)?;
    let config = crate::otlp::ServerConfig::new(
        state_dir,
        allow,
        token.to_vec(),
        default_pair,
        limits,
        bind_host,
    );
    config.validate()?;
    let preflight = crate::store::Writer::open(&config.state_dir)?;
    drop(preflight);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|_| TraceError::Io)?;
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind((config.bind_host.as_str(), port))
            .await
            .map_err(|_| TraceError::Io)?;
        let local = listener.local_addr().map_err(|_| TraceError::Io)?;
        let output = json!({"listening": format!("{}:{}", config.bind_host, local.port())});
        println!("{}", canonical_json(&output)?);
        crate::otlp::serve(listener, config).await
    })
}

pub fn run_main() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(args) {
        Ok(()) => 0,
        Err(error) => {
            let value = json!({
                "error": {
                    "code": error.code(),
                    "message": error.message(),
                }
            });
            let text = canonical_json(&value)
                .unwrap_or_else(|_| "{\"error\":{\"code\":\"internal\"}}".into());
            let _ = writeln!(io::stderr(), "{text}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    fn temp_dir(label: &str) -> std::path::PathBuf {
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).unwrap();
        let path = std::env::temp_dir().join(format!(
            "tracepatrol-cli-unit-{label}-{}-{}",
            std::process::id(),
            hex::encode(random)
        ));
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(&path).unwrap();
        path
    }

    fn leftover_temps(dir: &Path) -> usize {
        fs::read_dir(dir)
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".tracepatrol-export-")
            })
            .count()
    }

    #[test]
    fn export_atomic_preserves_target_and_removes_temp_on_mid_write_failure() {
        let dir = temp_dir("atomic-fail");
        let existing = dir.join("existing.jsonl");
        fs::write(&existing, b"previous-complete-output\n").unwrap();
        fs::set_permissions(&existing, fs::Permissions::from_mode(0o600)).unwrap();
        let result = write_export_atomic(&existing, |file| {
            writeln!(file, "partial-page-line").map_err(|_| TraceError::Io)?;
            Err(TraceError::Timeout)
        });
        assert!(matches!(result, Err(TraceError::Timeout)));
        assert_eq!(fs::read(&existing).unwrap(), b"previous-complete-output\n");
        assert_eq!(
            leftover_temps(&dir),
            0,
            "temp file must be removed on failure"
        );

        let fresh = dir.join("fresh.jsonl");
        let result = write_export_atomic(&fresh, |file| {
            writeln!(file, "partial-page-line").map_err(|_| TraceError::Io)?;
            Err(TraceError::StorageFull)
        });
        assert!(matches!(result, Err(TraceError::StorageFull)));
        assert!(!fresh.exists());
        assert_eq!(
            leftover_temps(&dir),
            0,
            "temp file must be removed on failure"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
