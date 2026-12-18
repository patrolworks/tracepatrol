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

## Local OTLP/HTTP receiver (R6.1.2)

`tracepatrol` includes an optional local-only OTLP/HTTP receiver using the same `trace/1`
redaction/normalization and SQLite store pipeline (no duplicate rules). The listener accepts only
literal loopback binds (`127.0.0.1` or `::1`); any other bind fails startup. There is no TLS,
external network, Collector, SDK, gRPC/`tonic`, or cloud integration.

```sh
# 1) Generate the mandatory local bearer token file (state-dir/auth.token, mode 0600;
#    the secret is never printed to stdout/stderr/argv/logs).
tracepatrol token --state-dir state

# 2) Start the receiver (holds the writer lock while running).
tracepatrol serve --state-dir state --bind 127.0.0.1 --port 4318 \
  --allow-pair patrolworks:tracepatrol \
  [--default-project patrolworks --default-repository tracepatrol]

# 3) Synthetic env-style smoke (no global emitter configuration):
#    OTEL_RESOURCE_ATTRIBUTES="tracepatrol.project=patrolworks,tracepatrol.repository=tracepatrol"
#    OTEL_EXPORTER_OTLP_HEADERS="X-Tracepatrol-Project=patrolworks,X-Tracepatrol-Repository=tracepatrol"
curl -sS -X POST http://127.0.0.1:4318/v1/logs \
  -H "Authorization: Bearer $(cat state/auth.token)" \
  -H 'Content-Type: application/json' \
  -H 'X-Tracepatrol-Project: patrolworks' \
  -H 'X-Tracepatrol-Repository: tracepatrol' \
  -d '{"resourceLogs":[]}'
```

- **Auth is mandatory by default:** `Authorization: Bearer <token>`, constant-time digest
  comparison (`subtle`), secret buffers wrapped in `zeroize::Zeroizing`; CLI file ingest does not
  use the token. `--local-trusted` opt-out is not enabled in this slice (requires PM acceptance).
- **Host/Origin:** `Host` must be the bind IP (optional matching port); any `Origin` header returns
  403; `Forwarded`/`X-Forwarded-*` are ignored. CORS is not enabled.
- **Endpoints:** `POST /v1/logs`, `/v1/metrics`, `/v1/traces`; `GET /healthz` and `/readyz`
  return static local JSON without sensitive data.
- **Media types/encoding:** `application/json` or `application/x-protobuf` (else 415);
  `Content-Encoding` `identity`/`gzip` (else 415). Gzip is single-member, bounded/CRC checked,
  expanded <= 16 MiB, with bomb/multi-member/trailing/truncated bodies rejected.
- **Identification precedence (atomic per request):** resource attributes
  `tracepatrol.project`/`tracepatrol.repository` > headers `X-Tracepatrol-Project`/
  `X-Tracepatrol-Repository` > explicit `--default-project`/`--default-repository`. Half pairs,
  resource/header conflicts, disallowed `allowed_pairs`, or any invalid resource in a
  multi-resource request return 400 with zero persistence for the whole request.
- **Signals:** logs (severity mapped to status; body/severity text/unknown fields dropped),
  spans (IDs/status/duration/error mapping; events/opaque attrs dropped; links IDs only), metrics
  (Gauge/Sum only; `is_monotonic`, `start_time_unix_nano`, `flags` as trace/1 columns/hash inputs,
  never attributes; histogram/exponential/summary/exemplars are rejected explicitly and counted
  per data point in `rejected_data_points`).
- **Values:** sum/gauge `asInt` exact and `asDouble` shortest-round-trip canonical decimal;
  JSON and protobuf produce the same canonical ingress hash; missing/both/invalid/NaN/Inf values
  are permanent point rejections.
- **Responses:** success 200 only after commit; empty valid request returns empty response;
  partial permanent rejections return 200 + official `partialSuccess` fields
  (`rejected_log_records`, `rejected_spans`, `rejected_data_points`); if zero records are
  accepted the whole request returns 400 with zero effect. Errors serialize a sanitized Status in
  the same media type; 429/503 include numeric `Retry-After`.
- **Limits (hard max, configurable only lower via `serve --max-*`):** headers 16 KiB, wire 4 MiB,
  expanded 16 MiB, 8 active + 32 queued + 64 bounded connections, global byte budget 32 MiB
  reserved before body read/inflate/decode, deadline 10 s (also header/body read timeout),
  records/request 2048, attrs/record 128, string 4 KiB, AnyValue depth 8, response 1 MiB;
  query page default 200/max 1000, tail max 1000. Completed handles are cleaned from all positions and new connections above the cap are closed/refused bounded without evicting active or keep-alive connections; accept errors back off without terminating the receiver.
- **Deadline/commit:** a request that expires before commit rolls back with 503 + `Retry-After`;
  once commit completes the response is 200/partial success and never a zero-effect 4xx/503.
  Queue/byte-budget/storage pressure fails bounded with 429/503; WAL budget remains 64 MiB and a
  stalled reader makes writes fail 503 without unbounded WAL growth until released. Response-size
  limits are checked before commit, so an over-limit response never commits then returns 503.
  Storage/writer conflicts inside an OTLP batch (for example a divergent duplicate span or a
  repository-owner conflict) reject the entire request with 400 and zero persistence, including
  otherwise valid records in that batch; per-record normalization failures are partialSuccess.
  Persistence runs on a blocking worker (`spawn_blocking`); SIGTERM/graceful drain is not
  implemented in this slice (tracked for R6.2/backlog; process exit relies on SQLite WAL recovery).
- **Optional sidecar:** an OpenTelemetry Collector may be run separately and pointed at this
  receiver as a local alternative; it is not bundled, downloaded, or required. Real emitter
  configurations for Claude/Codex/Grok/OpenCode/Agy are R6.2 (outside this PR).

### Vendored OTLP proto

`src/otlp/proto/` and `src/otlp/generated/` vendor `open-telemetry/opentelemetry-proto` v1.12.0
commit `ecc4a208ffff407fe3d29740ae7cc7f998e4a9d0` (Apache-2.0; `LICENSE`, `NOTICE` and SHA-256
`MANIFEST.sha256` alongside the generated Rust). Builds compile the generated Rust without
`protoc`, network or `prost-build`; `scripts/gen-otlp.sh` pins protoc 36.0 and the separate
gen-only `prost-build =0.14.6` project for reproducible regeneration. CI checks the manifest,
license notices and dependency policy.


## R6.2.1 flow correlation, `/v1/trace` and `tracepatrol emit`

- Trace/1 attributes now include typed correlation fields `tracepatrol.card`, `tracepatrol.issue`,
  `tracepatrol.pr` (positive JSON ints), `tracepatrol.step` (closed workflow enum),
  `tracepatrol.run_id` (32 lowercase hex public CSPRNG id per session; never raw session id;
  absent is not inferred) and `tracepatrol.token.type` (`input|output|cache_read|cache_creation|
  unknown`). Invalid values are dropped without failing the event or echoing input; unknown attrs
  drop; metric_name outside `allowed_names` still rejects the point permanently. OTLP context
  precedence is record attr > resource attr > header; conflicting valid values return 400 zero
  request, invalid sources drop with no fallback. Native Claude minimum mapping: `model ->
  gen_ai.request.model`, `type -> tracepatrol.token.type` (`cacheRead -> cache_read`,
  `cacheCreation -> cache_creation`, unknown native drops); `claude_code.*` metric names require
  exact `allowed_names`; cumulative/retry points are not summed as usage.
- `POST /v1/trace` (same loopback server, auth, limits and writer lock as `/v1/{logs,traces,metrics}`)
  accepts `application/x-ndjson` trace/1 ingress events (identity/gzip bounded as R6.1.2), rejects
  writer fields/export envelope, and returns ALWAYS JSON: 200 after atomic commit with
  `{accepted,duplicates}` (accepted = new rows or span status merges; duplicates = idempotent
  replays; sum = lines), empty valid body zeros; any invalid/conflicting line -> 400 zero for the
  whole batch; response-size checked before commit; never 4xx/503 after commit.
- `tracepatrol emit --state-dir DIR --project P --repository R --allow-pair P:R --url URL`
  reads `auth.token` 0600 directly in-process (never argv/env/log/stdout), accepts event/JSONL via
  stdin or file, preserves a valid caller hex/UUID event `id` and generates CSPRNG 16B/32hex only
  when absent/invalid before attempt 1; preserves same id/body across bounded retries with
  ~100ms x attempt backoff (Retry-After capped 1s), total per-attempt deadline (`--timeout-ms`,
  `--retries`) and overall wall-clock cap `--total-timeout-ms` (default 5000ms). Timeout/error/
  skip never changes caller exit code (exits 0). Missing/unreadable
  state dir/auth.token/allowed_pairs or pair outside config is a skip with sanitized typed error
  JSON on stderr and exit 0; only usage/flag errors return non-zero. Correlate via
  `--harness/--actor/--outcome/--card/--issue/--pr/--step/--token-type` and public `run_id` via
  `--run-id` or public `TRACEPATROL_RUN_ID`. Pilot must use explicit non-4318 `--port`/`--url`.
  Native OTLP card/pr correlation is limited to session-start resource attrs; mid-session changes
  use `run_id` plus emitted flow events. Allowlist widening changes hash only for events with new
  keys (none existed in real old stores; schema/hash/export for old events unchanged).

## R6.2.2 local adapters/wrappers and synthetic fixtures

Opt-in local wrappers under `scripts/adapters/` (`flow-wrapper.sh` plus thin per-harness wrappers
for Claude/Codex/Grok/OpenCode/Agy/hc) emit correlated flow events via `tracepatrol emit`; no
token-injecting proxy, no third-party plugin, no global config/LaunchAgent/cron writes, no
credential/home copies. Templates under `scripts/adapters/templates/` keep content/PII flags off
and HTTP loopback per-signal exporter settings (no gRPC/statsig/console); synthetic fixtures under
`tests/fixtures/adapters/` contain only synthetic sentinels and matrix evidence for detected
installed versions. See `docs/ADAPTERS.md` and `scripts/ci/check-adapters.sh`. `emit` has an
overall wall-clock cap `--total-timeout-ms` (default 5000ms) independent of retries x timeout.
R6.2.3 pilot/report is a separate card.

## R6.3.1 Patrol event profile (`patrol.v1`)

- Closed profile for public Patrol flow events: `tracepatrol.profile=patrol.v1`,
  `tracepatrol.visibility=public`, `tracepatrol.card_ref=cr-<32 hex>`, `tracepatrol.stage`
  (closed enum), optional `issue`/`pr`/`step`/`run_id`/`token.type`; gauges
  `patrol.card.duration_ms`, `patrol.review.rework_count`, `patrol.execution.count`.
  Violations are rejected with a fixed reason and counted; legacy events are unchanged.
- `POST /v1/trace` idempotency conflicts return 400 with `"error":{"code":"conflict"}`.
- `GET /capabilities`, `GET /v1/preflight?project=&repository=` (Bearer) and
  `GET /v1/profile/counters`.
- Spec: `docs/PATROL-EVENTS.md`; contract: `docs/CONTRACT.md`; synthetic fixtures:
  `tests/fixtures/patrol-profile/`; tests: `tests/patrol_profile.rs`.
