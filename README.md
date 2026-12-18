# tracepatrol

Standalone, local-first observability for AI coding-agent and development workflows.

`tracepatrol` collects development-flow telemetry, redacts sensitive material **before** it is
hashed or persisted, and stores it in its own SQLite database using the versioned `trace/1`
contract. It is independent of any other application, runs locally, and never reads another
application's database.

## Status

Pre-alpha. This repository is being implemented in two sequential risk-scoped pull requests:

- **R6.1.1 (this slice):** `trace/1` core, canonicalization/redaction, own SQLite store with a
  single-writer lock, paginated export, prefix-only retention/prune, and the standalone CLI
  (`ingest`, `query`, `tail`, `export`, `prune`, `cursor`, `doctor`).
- **R6.1.2 (next):** local loopback OTLP/HTTP receiver (JSON + protobuf), bounded limits,
  local bearer authentication, and normalization into the same pipeline.

## Build and test

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --workspace --locked
cargo doc --workspace --no-deps --locked
```

Rust 1.95.0 is pinned in `rust-toolchain.toml`. CI runs the full checks (format, clippy, tests,
build, docs, repository hygiene, machine-path scan, dependency policy, gitleaks history/range)
on Ubuntu and behavior checks on macOS. All direct dependencies and features are pinned in
`Cargo.toml`/`Cargo.lock`; the crate has no dependency on Patrol or on network/server stacks.

## Usage

The default state directory is `$HOME/.local/share/tracepatrol`; pass `--state-dir DIR` to use
another private directory (0700, database and lock files 0600). Every ingest requires explicit
`project` and `repository` slugs and a matching allowed pair; there is no implicit default.

```sh
# Optional state-dir configuration files (mode 0600, created/owned by you):
#   allowed_pairs : one project:repository per line
#   allowlists    : lines like "name NAME", "session ID", "terminal ID"
# You can also pass allowlists explicitly on ingest:
tracepatrol ingest --state-dir state --project patrolworks --repository tracepatrol \
  --allow-pair patrolworks:tracepatrol --allow-name my-metric events.jsonl

# The input is JSONL from a file or stdin (`-` or no positional path):
cat events.jsonl | tracepatrol ingest --state-dir state \
  --project patrolworks --repository tracepatrol \
  --allow-pair patrolworks:tracepatrol --allow-name my-metric

tracepatrol query --state-dir state --project patrolworks --repository tracepatrol --limit 200
# tail is a one-shot query like query (no follow); pass --cursor to resume after the last seq
tracepatrol tail  --state-dir state --kind metric --cursor 0 --limit 200
tracepatrol export --state-dir state --cursor 0 --limit 200 --output export.jsonl
tracepatrol prune --state-dir state --older-than-seconds 86400 --dry-run
tracepatrol prune --state-dir state --max-bytes 1048576
tracepatrol cursor --state-dir state [--store-id ID --seq N]
tracepatrol doctor --state-dir state
```

CLI successes write JSON (or JSONL events for `query`/`tail`/`export`) to stdout; failures write
a sanitized JSON error to stderr and exit non-zero. Error objects never include raw input values.

### `trace/1` input envelope

JSONL lines carry the client ingress (see `docs/CONTRACT.md` for the complete field table):

```json
{"schema":"trace/1","project":"patrolworks","repository":"tracepatrol","kind":"log","event_time":1000,"id":"optional-stable-id","harness":"opencode","actor":"agent","outcome":"ok","attributes":{"http.request.method":"GET"}}
```

- `project`/`repository` must be ASCII lowercase slugs matching an allowed pair.
- `kind` is `log`, `span`, or `metric`.
- Spans require `trace_id` (32 hex), `span_id` (16 hex), and `duration_ms`; `duration_ms: 0`
  is a valid sub-millisecond span. Repeated span identity is deduplicated and only a monotone
  `status` merge from unset/unknown to ok/error is accepted; divergent payloads conflict.
- Metrics require an allowlisted `metric_name`, `instrument` (`gauge` or `sum`), `value`
  (integer or canonical decimal string), and for sums `temporality` (`delta` or `cumulative`),
  `is_monotonic` (bool), optional `start_time_unix_nano` and `flags` (u32, default 0). Gauges
  must not carry temporality or `is_monotonic`.
- Unknown fields, prompts, messages, log bodies, tool args/results, opaque/nested content and
  sensitive keys are dropped before hashing/storage. Sensitive keys (`authorization`, `cookie`,
  `password`, `secret`, `token`, `api_key`, `credential`, `access_token`, `refresh_token`,
  `private_key`, `id_token`, `bearer`, `basic`, `jwt`) are matched exactly after ASCII lowercase
  and `-` to `_` normalization (`token` does not match `tokens`).
- Export JSONL adds `store: {store_id, seq, observed_at}`. Re-ingesting export files with
  `--from-export` strips/validates `store` and restores the same canonical ingress; regular
  `ingest` rejects writer fields (`seq`, `observed_at`, `store_id`, `store`).

## Storage, cursor, export and prune limits

- State directory 0700; `trace.db`, `trace.db-wal`, `trace.db-shm`, and `writer.lock` are 0600
  regular single-link files. The writer owns `writer.lock` via `std::fs::File::try_lock()` before
  opening SQLite; the lock file is never removed. A second writer/ingest/prune fails `locked`.
  `query`, `tail`, `export`, and `doctor` are read-only/`query_only` and do not modify state.
- SQLite uses WAL, `synchronous=FULL`, finite busy timeout, fixed `application_id`, and
  `schema_history` checksum validation. Strange/corrupt databases, links, symlinks, permission
  mismatches, and aliased destinations fail closed. WAL budget is fixed at 64 MiB. Read-only
  commands on a static DB (no WAL/SHM yet) use `immutable=1` so they create no sidecars; a writer
  starting in the tiny window between the sidecar check and open is a documented local
  single-user limitation (no corruption; the next page/open takes a fresh snapshot).
- Sequence numbers (`seq`) are assigned only by the writer, are monotonic and are never reused
  across empty databases, prune, crashes, or clock regressions.
- A persisted repository-owner registry binds each `repository` slug to exactly one `project`
  for the lifetime of the store (a repository may not move between projects across invocations,
  config/flag changes, or after prune). The writer checks and updates this registry inside the
  same `IMMEDIATE` ingest transaction and validates the invariant before and after commit.
- A cursor is the last consumed `seq`; reads return `seq > cursor`. A cursor is valid when
  `cursor >= last_pruned_seq` (`cursor == last_pruned_seq` is valid); `cursor < last_pruned_seq`
  returns `cursor_expired`. Page limits default to 200 and reject values above 1000.
- Export fixes an initial high-water `H` for a finite export and opens a fresh read-only snapshot
  per page; inserts after the session starts are excluded until a new export session. Each page
  has a 30 s deadline; expiry returns `timeout` without emitting a partial page. A cursor that
  expires or a store id that changes between pages returns an explicit error.
- Prune is global and prefix-only by `seq`; filters are supported only by query/tail/export.
  `--dry-run` reports projected `deleted`/`deleted_bytes`/`last_pruned_seq`/`min_available_seq`
  without effect. Age uses `observed_at`; size uses logical canonical ingress bytes. When
  multiple criteria are supplied they intersect: prune removes no more than the smallest cutoff
  allowed by any criterion.

## Redaction and canonicalization

Redaction happens before ID/hash/queue/DB/WAL/export/Debug/log/error. The canonical ingress hash
(SHA-256) covers the redacted ingress and excludes `seq`, `observed_at`, and `store_id`.
JSON parsing rejects duplicate keys, non-finite numbers, invalid UTF-8/control characters and
trailing data. Decimal strings use the fixed shortest round-trip format (`0.1`, `1`, `1e21`,
`1e-7`; no trailing zeros or `-0`). The checker scripts in `scripts/ci/` enforce repository
hygiene, machine-path cleanliness and the pinned dependency policy.

## Known limitations

- Pre-release schema note: the schema checksum changed after the r1 review head `277b5ae`
  (added the persistent repository-owner registry and its events index). Stores created by
  earlier pre-release builds fail closed as unknown schema and must be recreated.
- Repository-invariant validation on open scans events/registry (indexed by repository); ingest
  revalidates only repositories touched by the batch. Incremental validation at collector scale is
  noted for R6.1.2.
- Exporting a span after a status merge emits the current merged status. The stored replay hash
  remains the original ingress hash; round-tripping that exported line into a fresh store keeps
  the merged status, while importing it into the same store is accepted as same-status replay.
  The original pre-merge ingress hash cannot be reconstructed from a merged export.
- Static read-only opens use `immutable=1` when neither WAL nor SHM exists, to guarantee no
  sidecar creation; a writer opening concurrently in that narrow window can leave the reader on
  a pre-write snapshot until its next open/page.

## License

MIT — see [LICENSE](LICENSE). Third-party notices are recorded in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
