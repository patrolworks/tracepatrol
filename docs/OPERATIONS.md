# Operations guide

## State directory and permissions

Use `--state-dir DIR` for every command (default `$HOME/.local/share/tracepatrol`). The state
directory must be owned by the current user with mode 0700. `trace.db`, `trace.db-wal`,
`trace.db-shm`, and `writer.lock` must be regular single-link files with mode 0600. The store
fails closed on symlinks, hardlinks, loose permissions, unknown `application_id`/schema checksum,
corruption, or aliased input/output destinations.

## Configuration files

Create mode-0600 files inside the state directory:

- `allowed_pairs`: one `project:repository` per line (blank lines and `#` comments allowed). A
  repository may appear in only one project. CLI `--allow-pair` values merge with this file.
  Separately, the store persists each repository's owning project in its SQLite registry; even if
  the config file or CLI flag later offers that repository under another project, ingest fails
  typed `conflict` with zero effect and the registry survives prune.
- `allowlists`: lines `name VALUE`, `session VALUE`, or `terminal VALUE` (also `key=value` /
  `key:value`), merging with `--allow-name`, `--allow-session`, `--allow-terminal`.

## Ingest and replay

- `ingest` validates and redacts the complete input before opening the writer transaction; any
  error returns sanitized JSON on stderr with no partial persistence.
- Common ingest requires `--project` and `--repository` and a matching allowed pair. Export
  JSONL (`store` object) must be imported with `--from-export`, which validates/removes writer
  fields and replays the original canonical ingress.
- Never pass secrets in command-line arguments; ingest data comes from a file or stdin.

## Read-only and maintenance operations

- `query`, `tail`, `export`, `cursor`, and `doctor` are read-only and do not modify state files.
- `export --output FILE` writes mode-0600 output atomically via a same-directory temporary file
  and rename, so failures leave the prior target intact and remove the temporary file. It refuses
  destinations coinciding with the state directory/config or its database/WAL/SHM/lock files
  (including symlinks/hardlinks). Without `--output`, JSONL goes to stdout.
- `prune` requires the writer lock and is always global prefix-only. Use `--dry-run` first.
  Use `--prefix-seq`, `--older-than-seconds`, or `--max-bytes` (logical canonical bytes). When
  combined, criteria intersect and the smallest cutoff wins (e.g., age excludes everything while
  size would delete rows => zero rows deleted). Prune never removes the repository-owner registry.
- `query` and `tail` are one-shot reads; `tail` has no follow mode. Pass `--cursor` to resume.
- `doctor` validates schema/integrity and reports store metadata and whether the writer lock is
  currently held.

## Limits and failure modes

- Page/cursor limits: default 200, maximum 1000. Export page deadline: 30 s. WAL budget: 64 MiB.
- Writer lock held -> `locked`; transient SQLite busy -> `storage_busy`; storage exhaustion ->
  `storage_full` (transactions roll back atomically); expired cursor -> `cursor_expired`;
  mismatched store id -> `store_id_mismatch`; deadline -> `timeout`.
- No external network, TLS, cloud exporters, UI, MCP server, or backup command exists in this
  slice. Backups are out of scope for the first slice; never copy an open SQLite database.
- Schema note: the pre-release schema checksum changed after r1 head `277b5ae` to add the
  repository-owner registry/index; older pre-release stores fail closed and must be recreated.
  Open invariant validation is O(N) with the repository index; ingest checks only the batch's
  repositories. Incremental collector-scale validation is a note for R6.1.2.
- Known limitations: merged-span exports carry the current status and cannot reconstruct the
  original pre-merge ingress hash; static `immutable=1` read-only opens may miss a writer that
  starts in the narrow check-to-open window (no corruption; next open/page refreshes snapshot).
  `tail` is one-shot (no follow).

## OTLP/HTTP receiver operations (R6.1.2)

- Generate the token file before starting the server: `tracepatrol token --state-dir DIR`
  creates `DIR/auth.token` mode 0600 without printing the secret; `--rotate` replaces it
  atomically. The server refuses to start without a valid token file. Keep the file local; do not
  pass tokens in command-line arguments. File/CLI ingest commands do not use this token.
- Start with `tracepatrol serve --state-dir DIR --bind 127.0.0.1 --port 4318 ...`. Only literal
  loopback `127.0.0.1`/`::1` is accepted; any other bind is rejected at startup. The server holds
  `writer.lock` while running (concurrent CLI ingest/prune gets `locked`; query/export/doctor are
  read-only and work). Health: `GET /healthz`, `GET /readyz` return static JSON.
- Authentication is mandatory (`Authorization: Bearer <token>`); `Host` must be the bind IP
  (optional matching port); any `Origin` is 403; proxy forwarding headers are ignored. Do not put
  an external proxy/TLS in front of the loopback listener in this slice.
- Flags lower limits below hard defaults (`--max-header-bytes`, `--max-wire-bytes`,
  `--max-uncompressed-bytes`, `--max-active`, `--max-queued`, `--max-connections`,
  `--max-budget-bytes`, `--deadline-ms`, `--max-records`, `--max-attrs`, `--max-string-bytes`,
  `--max-depth`, `--max-response-bytes`); values above hard defaults (or zero) fail config
  validation. Queue/connection/budget limits are enforced before auth/body; new connections above the cap are bounded/closed without evicting active or keep-alive connections, accept errors back off without exiting, and header/body reads
  time out with the deadline. 429/503 carry numeric `Retry-After: 1` and use the request media
  type (protobuf Status for protobuf requests).
- Status semantics: 200 after commit (empty or `partialSuccess`), 400 invalid/whole-request
  zero-effect, 401 auth, 403 Host/Origin, 413 wire/expanded too large, 415 media/encoding,
  429 queue full, 431 headers too large, 503 budget/busy/full/deadline/server unavailable. Errors
  are sanitized Status in the request media type; never log request bodies, tokens, or raw OTLP.
- WAL budget stays 64 MiB; writer checkpoint uses `TRUNCATE` when the budget is reached. A stalled
  read snapshot causes bounded 503 writes without WAL growth; once the reader releases, the next
  request checkpoints and writes resume. Response size is checked before commit; an over-limit
  response returns 503 with zero effect and never commits first. Storage conflicts in a batch
  (divergent duplicate span/repository owner) reject the whole request 400 zero-effect by design.
  Writer persistence uses `spawn_blocking`; graceful SIGTERM drain is not implemented here (tracked for
  R6.2/backlog; SQLite WAL recovery handles abrupt exit). Token bytes/lines are held in `Zeroizing` buffers and raw
  file reads are zeroized on drop.
- Optional OTel Collector sidecar (not bundled/downloaded/required) can forward locally to this
  receiver. For a synthetic workflow smoke without global config, use env-style attributes/headers
  `OTEL_RESOURCE_ATTRIBUTES=tracepatrol.project=...,tracepatrol.repository=...` and
  `OTEL_EXPORTER_OTLP_HEADERS=X-Tracepatrol-Project=...,X-Tracepatrol-Repository=...`; real
  emitter configuration/validation is R6.2 after PM `ok`.


## R6.2.1 correlation, /v1/trace and emit

- Typed correlation keys accepted in trace/1 event attributes and OTLP resource/record/header
  context: `tracepatrol.card/issue/pr` positive JSON ints, `tracepatrol.step` enum,
  `tracepatrol.run_id` 32 lowercase hex public CSPRNG value (never raw session_id; absent not
  inferred), `tracepatrol.token.type` enum input|output|cache_read|cache_creation|unknown.
  Invalid/out-of-range/unknown values drop the field without failing the event or echoing the
  value; conflicting valid sources across record/resource/header return 400 zero effect.
- `POST /v1/trace` shares auth/Host/Origin/queue/budget/deadline/gzip and atomic writer with the
  OTLP receiver. Requires `Content-Type: application/x-ndjson`; responds ALWAYS JSON. Success
  `{"accepted":N,"duplicates":M}` means accepted = new rows or status merges, duplicates =
  idempotent replay; `accepted + duplicates = lines`. Any bad line rejects the whole batch 400
  zero (no partial success). Empty valid body returns zeros. Use stable `id` for idempotency;
  events without `id` are at-least-once. Response size is checked before commit; never a
  4xx/503 after commit.
- `tracepatrol emit --state-dir DIR --project P --repository R --allow-pair P:R --url URL ...`
  reads `auth.token` directly from the 0600 file (never env/argv), accepts JSON/JSONL on stdin or
  file, preserves a valid caller hex/UUID id and generates a fresh CSPRNG 16B/32hex id before
  attempt 1 when absent/invalid, and reuses the same id/body for bounded retries with ~100ms x
  attempt backoff (numeric Retry-After capped at 1s), a total deadline per attempt and an overall
  wall-clock cap `--total-timeout-ms` (default 5000ms independent of retries x timeout); timeout/
  error/skip exits 0 so caller flows are unaffected. Missing/removed/unreadable state dir,
  auth.token or allowed_pairs, or a pair not allowed by config, is a skip with sanitized typed
  error JSON on stderr (no value/secret echo) and exit 0; only usage/flag errors (unknown/missing/
  invalid flags or endpoint) return non-zero. Correlate with
  `--harness/--actor/--outcome/--card/--issue/--pr/--step/--token-type` and public `run_id` via
  `--run-id` or `TRACEPATROL_RUN_ID`. Do not put tokens in environment or arguments. Default
  port 4318 remains for local convenience; the R6.2.3 pilot must pass explicit non-4318 `--port`
  on serve and `--url` on emit.
- Allowlist-widening compatibility: events carrying the new tracepatrol correlation keys hash
  differently on R6.2.1 (old main dropped them); no real stored events carried these keys, schema
  is unchanged, and events without new keys replay/export identically.
- Native Claude minimum map: `model -> gen_ai.request.model`, `type -> tracepatrol.token.type`
  (input/output/cacheRead/cacheCreation; unknown native drops); `claude_code.*` metric names must
  be individually allowlisted; cumulative/retry metric points are not summed as usage. Native
  card/pr can only be attached at session start via resource attrs; mid-session correlation uses
  `run_id` + emit flow events (R6.2.2 adapters/wrappers and R6.2.3 pilot remain out of scope).


## R6.2.2 adapters/wrappers

Wrappers in `scripts/adapters/` are local opt-in thin flow emitters via `tracepatrol emit`
(token read only by emit; no proxy/global config/credential copies). Run propagation:
`--run-id` valid > inherited `TRACEPATROL_RUN_ID` valid > CSPRNG 32hex; nested wrappers keep the
same run_id. Wrappers reject repeated harness/profile overrides, preserve child exit codes,
forward SIGTERM/SIGINT/SIGHUP to the child and wait/emit `outcome=error`; SIGINT is re-raised
for rc -2 and a base Perl shim restores default INT/QUIT in the child. They clear OTLP headers/
endpoints/protocols/exporters/proxy overrides and force content flags off; ordinary `HTTP_PROXY`/
`HTTPS_PROXY`/`NO_PROXY` pass through for harness traffic (never affect the token). Experimental
Claude helper reads 0600 `auth.token`, rejects symlink/loose mode and non-`[A-Za-z0-9_-]` token
bytes, same-UID limitation declared. See `docs/ADAPTERS.md` for matrix, versions, synthetic
fixtures, templates, cleanup/transcript scan and pilot non-4318 port/url guidance.

## R6.3.1 Patrol profile operations

- Before enabling the Patrol exporter, configure the pair in `allowed_pairs` and the exact names
  `name patrol.card.duration_ms`, `name patrol.review.rework_count`, `name patrol.execution.count`
  in `allowlists`, then check `GET /v1/preflight?project=..&repository=..` (Bearer) returns
  `"ready":true`. Preflight is read-only and never advances `seq`.
- `GET /capabilities` lists the fixed capabilities; it does not depend on config.
- `GET /v1/profile/counters` shows per-reason profile rejections and `conflict_400`/`duplicates`/
  `accepted`; counters are in-memory (reset on restart) and never contain values. A rising
  `visibility_blind` means a sender is trying to export blind events: fix the sender, events are
  never stored.
- A 400 with `"error":{"code":"conflict"}` on `/v1/trace` means an id was reused with a
  different payload; nothing in that batch was persisted. Do not retry the same bytes expecting a
  different result; send one event per request to isolate the offending event.
