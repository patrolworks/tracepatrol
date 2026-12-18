# trace/1 contract (R6.1.1)

This document summarizes the normative contract implemented by the crate in this repository.

## Envelopes

- **Ingress** (`trace/1` client event): all event fields below, without `seq`, `observed_at`,
  `store_id`, or `store`.
- **Export** (`trace/1` JSONL emitted by `query`, `tail`, `export`): ingress fields plus
  `store: {store_id, seq, observed_at}` where `seq` is the writer-assigned sequence and
  `observed_at` is the writer ingest timestamp in unix nanoseconds.
- **Replay hash:** SHA-256 over canonical JSON of the normalized, redacted ingress value,
  excluding writer fields. Identical replay is a no-op; diverging payload and duplicate
  identities conflict. `--from-export` validates/removes `store` and compares the same canonical
  ingress. Limitation: for a span whose status was merged, export contains the current status;
  the stored original ingress hash cannot be reconstructed from that export. Round-tripping a
  merged export into a fresh store preserves the merged status, and importing into the same
  store is accepted as same-status replay; importing the original pre-merge line remains a
  no-op replay that never regresses status.

## Event fields

| Field | Rule |
|---|---|
| `schema` | required const `trace/1` |
| `project`, `repository` | required ASCII lowercase slugs `[a-z0-9][a-z0-9._-]{0,63}`, no `..`, pair must be in `allowed_pairs` |
| `kind` | required `log | span | metric` |
| `event_time` | required u64 JSON integer, stored range `0..=i64::MAX` |
| `id` | optional stable hex/uuid string (1..=128 hex or canonical UUID), normalized lowercase; idempotency scoped by `(project, repository, id)` |
| `trace_id`, `span_id`, `parent_span_id` | optional lowercase hex 32/16/16; span requires `trace_id` and `span_id` |
| `harness` | optional enum allowlist `claude-code|codex|opencode|agy|grok|ollama|muse|hc|other`; unknown values normalize to `other` |
| `actor` | optional `operator|agent|harness|system` |
| `outcome` | optional `ok|error|cancelled|unknown` |
| `error_type` | optional `timeout|auth|rate_limit|tool|parse|internal|unknown` |
| `status` | optional `ok|error|cancelled|unknown`; `unset`/absent is no status; span merge allows only unset/unknown -> ok/error |
| `duration_ms` | u64 integer `0..=i64::MAX`; **required for spans** (0 is valid); `end_time` is derived as `event_time + duration_ms` (must remain in `0..=i64::MAX`; if supplied it must match) |
| `tokens` | optional `{input, output}` u64 integers `0..=i64::MAX` (also accepts top-level `input_tokens`/`output_tokens` pair) |
| `cost` | optional `{amount, currency}` with non-negative canonical decimal string and uppercase ISO-like 3-letter currency (also accepts string amount plus top-level `currency`) |
| `tool`, `name`, `service` | optional identifiers admitted only when present in the named allowlist (`--allow-name`/`allowlists`) |
| `session_id`, `terminal` | optional identifiers admitted only when explicitly allowlisted (`--allow-session`/`--allow-terminal`/`allowlists`); otherwise omitted |
| `metric_name` | required for metrics and must be in the named allowlist; outside allowlist is a permanent rejection |
| `instrument` | metric required `gauge|sum` |
| `temporality` | sum required `delta|cumulative`; prohibited for gauge |
| `is_monotonic` | sum required bool; prohibited for gauge; own column, not an attribute, included in canonical hash |
| `start_time_unix_nano` | optional u64 `0..=i64::MAX`; 0/absent normalizes absent; must be `<= event_time`; own Sum metric column, included in hash |
| `flags` | metric u32 (default 0, `0..=u32::MAX`); own column, included in hash |
| `unit` | optional fixed set `ms|s|By|1|{token}|{request}`; values outside the set are dropped |
| `value` | metric required integer or non-negative decimal string, canonicalized as shortest decimal string |
| `attributes` | optional map; only exact allowlisted keys with typed values below survive; everything else is dropped before hash/DB |
| `links` | optional list of validated trace/span IDs (32/16 hex strings or `{trace_id, span_id}` objects); extra keys/attrs are rejected; normalized/sorted |
| `end_time` | derived; if supplied for an event with duration must equal `event_time + duration_ms` |

Unknown top-level keys are dropped. Writer fields (`seq`, `observed_at`, `store_id`, `store`)
are rejected by normal ingest.

## Named allowlists and attributes

`attributes` keys are exact: `gen_ai.operation.name`, `gen_ai.provider.name`,
`gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`,
`gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens`, `gen_ai.usage.cost`,
`gen_ai.error.type`, `gen_ai.duration.ms`, `http.request.method`, `http.route`,
`http.response.status_code`, `db.system`, `db.operation.name`, `db.namespace`, `tool.name`,
`tool.outcome`, `error.type`, `tracepatrol.project`, `tracepatrol.repository`,
`tracepatrol.terminal`, `tracepatrol.session_id`.

Values are typed by key (bool/int/decimal string/enum/allowlisted identifier); unknown,
nested, array, null, or sensitive keys and values outside the allowlist are dropped. Sensitive
key matching is exact after ASCII lowercase and `-` -> `_`: `authorization`, `cookie`, `password`,
`secret`, `token`, `api_key`, `credential`, `access_token`, `refresh_token`, `private_key`,
`id_token`, `bearer`, `basic`, `jwt` (`tokens` is not matched).

## Canonical JSON and decimal

JSON parsing rejects duplicate keys (custom Visitor/MapAccess), NaN/Infinity, invalid UTF-8,
control characters, and trailing data. Canonical JSON sorts object keys and permits only exact
integers (floats never enter canonical output). Decimal strings use shortest-round-trip rules:
scientific notation when the most-significant exponent is `< -6` or `>= 21`, otherwise plain
decimal with no trailing zeros; `-0` normalizes to `0`.

## Spans, metrics, idempotency

- Span dedup identity is `(project, repository, trace_id, span_id)`. One row is kept; identical
  replay is a replay; status-only monotone merge updates the current status without assigning a
  new `seq`; terminal status never regresses; `unknown -> cancelled`, `unset -> unknown` and all
  other transitions outside `unset/unknown -> ok|error` are conflicts (identical full ingress is
  still a replay no-op). Divergent duration/parent/name/other fields conflict. Replaying the
  original ingress after a merge is a no-op and never regresses status.
- Logs/metrics with a stable `id` are idempotent per `(project, repository, id)`; without `id`
  they are at-least-once.
- Span health/merge does not rewrite or duplicate sequence numbers.

## Store, lock, cursor, export and prune

- One write owner acquires `writer.lock` with `std::fs::File::try_lock()` before opening SQLite;
  the file is regular 0600, single-link and never removed. `Writer` holds it until drop.
- SQLite schema has fixed `application_id`, `schema_history(version, checksum, applied_at)`
  (initial version 1; unknown versions/checksums fail closed until a versioned migration exists),
  `store_meta(store_id, next_seq, last_pruned_seq, min_available_seq)` and `events` with typed
  columns. `journal_mode=WAL`, `synchronous=FULL`, finite busy timeout, `journal_size_limit` and
  WAL budget 64 MiB.
- Read-only commands use `query_only`; static snapshots use `immutable=1` when no WAL/SHM exists
  so query/tail/export/doctor do not create or modify state files. Theoretical local window: a
  writer creating WAL/SHM between the static existence check and the reader open is not visible
  to that immutable snapshot (documented limitation; no corruption; a later open/page uses a
  fresh snapshot). `tail` is a one-shot query like `query`, with cursor pagination and no follow.
- The `repositories(repository PRIMARY KEY, project)` table persists repository ownership per
  store and is never pruned. Writer ingest checks/registers `(repository, project)` in the same
  `IMMEDIATE` transaction (conflict if a repository is already owned by another project), validates
  the invariant before and after commit, and all open/validate paths fail closed if events mix
  projects under one repository or lack a matching owner. `allowed_pairs` config/flags also enforce
  repository uniqueness within each invocation, and the cross-invocation check covers config edits
  and `--allow-pair` changes. The schema checksum changed after the pre-release r1 review commit
  `277b5ae` (repository-owner registry table/index added); stores created by pre-release builds
  with an older checksum fail closed as unknown database schema and must be recreated.
- Open validation scans events/registry for repository ownership O(N) with the
  `events(repository, project)` index; ingest revalidation checks only repositories touched by the
  batch. Scale-oriented incremental/collector validation is tracked as a note for R6.1.2/collector.
- Cursor = last consumed `seq`, reads `seq > cursor`; valid iff `cursor >= last_pruned_seq`
  (`cursor == last_pruned_seq` valid). Expired cursor returns `cursor_expired`.
- Export sessions fix initial high-water `H`; each page uses a fresh read-only snapshot and a
  30 s page deadline; cursor expiry or store-id mismatch between pages is an explicit error.
- Prune is global prefix-only by `seq` and supports dry-run, age (observed_at) and logical bytes;
  when multiple criteria are supplied they intersect (smallest cutoff wins). `last_pruned_seq`
  and `min_available_seq` are persisted; sequence numbers are never reused. The repository-owner
  registry is not pruned.

## OTLP/HTTP receiver (R6.1.2)

- **Transport:** loopback literal binds only (`127.0.0.1`/`::1`), configurable port; no TLS or
  external network. `POST /v1/logs|/v1/metrics|/v1/traces`; `GET /healthz|/readyz` static local
  JSON. `Content-Type: application/json|application/x-protobuf` (else 415);
  `Content-Encoding: identity|gzip` (else 415). Gzip is single-member with CRC/size checks,
  expanded limit 16 MiB; bomb/multi-member/trailing/truncated -> 400/413. Ambiguous
  `Content-Length`/`Transfer-Encoding`, non-chunked TE and malformed/truncated chunked -> 400.
- **Auth/security:** `auth.token` in state dir (0600, generated by `tracepatrol token`; never in
  argv/log/stdout/Debug). Every `/v1/*` request requires `Authorization: Bearer <token>` (R6.3.1 exception: the
  count-only `GET /v1/profile/counters`);
  constant-time SHA-256 digest comparison with `subtle`, secret/buffer zeroization with `zeroize`.
  `--local-trusted` opt-out is not enabled (requires PM acceptance). `Host` must equal bind IP
  (optional matching port); any `Origin` -> 403; `Forwarded`/`X-Forwarded-*` ignored; no CORS.
- **Identification:** atomic precedence per resource: resource attrs
  `tracepatrol.project`/`tracepatrol.repository` > headers `X-Tracepatrol-Project`/
  `X-Tracepatrol-Repository` > explicit defaults (`--default-project` + `--default-repository`
  both required, must be allowed). Resource pair must agree with header if present; half pair,
  malformed/disallowed pair, missing id, or any invalid resource in a multi-resource request ->
  400 with zero persistence for the entire request. `repository` uniqueness/allowed pairs use the
  same config + persistent store registry as R6.1.1.
- **Normalization (same trace/1 pipeline):** logs map time/optional IDs/event_name/attributes and
  severity to status (`>=17 error`, `1..16 ok`), drop body/severity text/unknowns; spans map
  IDs/name/start as event_time, `duration_ms = (end-start)/1_000_000` (end<start reject), status
  code 0 unset/1 ok/2 error/other reject, links IDs only (objects), events/attrs opaque drop;
  metrics accept Gauge/Sum only, sum temporality delta/cumulative + `is_monotonic`, optional
  `start_time_unix_nano` (0 absent) and `flags` u32 columns that are also in canonical hash and
  never attributes; histogram/exponential/summary/exemplars are rejected explicitly and counted
  per data point (`rejected_data_points`). Empty valid request -> 200 empty response. If zero
  records are accepted -> 400 zero. Partial permanent normalization rejections -> 200
  `partialSuccess` with official fields `rejected_log_records`/`rejected_spans`/
  `rejected_data_points` (JSON int64 decimal strings; protobuf int64). Storage/writer conflicts
  inside a batch (divergent duplicate span, repository-owner conflict) reject the ENTIRE request
  with 400 and zero persistence (transaction rollback), including valid records in that batch;
  this is intentional batch-invalid semantics. 200 only after writer commit; deadline expiry
  before commit rolls back + 503 `Retry-After`; after commit always 200/partial (never zero-effect
  4xx/503). Writer calls run via `spawn_blocking`; graceful SIGTERM drain is not implemented in
  this slice (tracked for R6.2/backlog; SQLite WAL recovery on process restart).
- **Values/hash:** `asInt` exact i64; `asDouble` finite f64 parsed with serde_json
  `float_roundtrip` (JSON and protobuf identical last-digit round-trip) and canonicalized by the
  same shortest round-trip decimal (`0.1`, `1`, `0`, `9007199254740992`, `1e21`, `1e-7`; exponent < -6 or >=21),
  producing identical canonical ingress hash for JSON and protobuf; missing/both/type/range/
  NaN/Inf/negative invalid -> permanent point rejection.
- **Errors:** sanitized `google.rpc.Status` wire shape (`code`, static `message`) in the same
  media type as valid JSON/protobuf requests (unknown content type defaults JSON); 400/401/403/
  404/405/413/415/429/431/503 mappings; numeric short `Retry-After` on 429/503. No token/body/
  paths/input values in errors or logs.
- **Limits (hard max, lowered only):** headers 16 KiB (431), wire 4 MiB (413), expanded 16 MiB
  (413), 8 active + 32 queued + 64 bounded connections pre-auth (429/503; completed connection handles cleaned from all positions; new connections above the cap are closed/refused without evicting active or keep-alive connections; header timeout closes idle, accept errors back off and never terminate the receiver), header and
  body read timeout bounded by the deadline, global byte budget 32 MiB reserved before
  read/inflate/decode (503), deadline 10 s (503 before commit; slow authenticated body closes
  bounded and releases permit/budget), records/request 2048, attrs/record 128, string 4 KiB,
  AnyValue depth 8, response 1 MiB checked BEFORE commit (503 zero effect; never 503 after
  commit); query page default 200/max 1000, tail max 1000. WAL budget 64 MiB with writer TRUNCATE
  checkpoint: stalled reader -> 503 without unbounded growth; release allows checkpoint/writes to
  resume. `Limits::validate_lowered` rejects any value above a hard default (and zero).
- **Vendored proto:** OpenTelemetry proto v1.12.0 commit
  `ecc4a208ffff407fe3d29740ae7cc7f998e4a9d0`; generated Rust versioned, manifest SHA-256,
  Apache-2.0 LICENSE/NOTICE, no build-time protoc/network/prost-build, no bundled Collector/SDK.


## R6.2.1 typed correlation extension, POST /v1/trace and emit

- **Typed correlation attributes (trace/1 attributes allowlist extension, backward compatible
  schema/hash/export):** `tracepatrol.card`, `tracepatrol.issue`, `tracepatrol.pr` are JSON
  positive integers `1..=i64::MAX` (strings/floats/zero/negative/out-of-range are dropped);
  `tracepatrol.step` closed enum `dispatch|card|pr|review|ci|build|test|merge|teardown|watchdog|other`;
  `tracepatrol.run_id` is exactly 32 lowercase hex chars (public CSPRNG 16 bytes per session,
  never raw `session_id`; absent is not inferred); `tracepatrol.token.type` is
  `input|output|cache_read|cache_creation|unknown` (local extension; official semconv only
  input/output; `unknown` only explicit). Invalid/out-of-domain values drop the field while the
  event is accepted, with no fallback/echo; attrs outside allowlist drop; `metric_name` outside
  `allowed_names` remains a permanent point rejection (never empty success); terminal/session_id
  remain omitted without allowlist. Native Claude minimal mapping: `model -> gen_ai.request.model`
  and `type -> tracepatrol.token.type` (`input`/`output`/`cacheRead -> cache_read`/`cacheCreation ->
  cache_creation`; unknown native token type drops); `claude_code.*` metric names are exact
  `allowed_names` entries; cumulative/retry points are stored as separate points and never summed
  as usage; Codex/Grok maps are deferred to R6.2.2.
- **OTLP context resolution:** resource attrs `tracepatrol.harness` (enum, unknown non-empty ->
  `other`), `tracepatrol.actor` (enum), `tracepatrol.run_id`; record attrs for correlation
  (`tracepatrol.harness/actor/run_id/card/issue/pr/step/token.type`); optional headers
  `X-Tracepatrol-Harness`, `X-Tracepatrol-Actor`, `X-Tracepatrol-Run-Id` (and optional
  `X-Tracepatrol-Card/Issue/Pr/Step/Token-Type`). Precedence context sources record > resource >
  header (no default); present valid sources with differing values -> 400 zero whole request;
  present invalid source drops the field with no fallback/echo; valid sources must agree.
  Resource/record pair project/repository stays atomic resource > header > default (R6.1.2).
  Two concurrent sessions with different `run_id` on the same repo/card persist separate run_ids
  without false join. Native OTLP card/pr correlation is only possible via start resource attrs
  (harness limitation; mid-session change uses `run_id` + emitted flow events).
- **`POST /v1/trace`:** served on the same loopback server/writer lock; `Content-Type:
  application/x-ndjson`, `Content-Encoding: identity|gzip` exactly R6.1.2 (single-member bounded,
  CRC, wire 4 MiB / expanded 16 MiB, others 415); Bearer auth (auth.token 0600), Host/Origin 403,
  Forwarded ignored, pre-auth queue/budget/header/deadline limits shared with R6.1.2. Lines are
  trace/1 ingress events (no writer fields seq/observed_at/store_id/store/export envelope);
  same redaction/allowlist/allowed_pairs/registry/idempotency/hash/atomic commit pipeline; raw
  body never persisted/logged/echoed. With `id`: replay identical = duplicate, divergent canonical
  same id = typed conflict; without `id`: at-least-once (writer never invents ids; `seq` is not
  idempotency). Context optional events attrs > header with conflict 400 zero and invalid drop
  no fallback; project/repository required per event + allowed_pairs (no project/repo header or
  default on this endpoint). Responses are ALWAYS `application/json` (including sanitized Status
  JSON errors): 200 only after commit with `{accepted,duplicates}` where `accepted` = new persisted
  rows OR status merges (`accepted != new rows`; one row may count again as accepted on a later
  merge request) and `duplicates` = idempotent replays with no effect; `accepted + duplicates =
  lines`. Empty valid body -> 200 `{accepted:0,duplicates:0}`. Any invalid/parse/schema/type/
  conflict/pair/redaction line -> 400 zero for the entire batch (no partial_success on this
  endpoint); 413/415/429/503 before effect as R6.1.2; never 4xx/503 after commit; response-size
  checked before commit; deadline rollback before commit atomic.
- **`tracepatrol emit`:** standalone flow emitter reading `auth.token` 0600 directly in process
  via Zeroizing (never argv/inherited env/log/Debug/stdout), sending to loopback `POST /v1/trace`
  (`--url`, default `http://127.0.0.1:4318/v1/trace`, literal loopback only). Accepts a JSON
  event or JSONL via stdin/file; requires `--project`/`--repository` and `--allow-pair`/config;
  generates a fresh CSPRNG 16-byte/32-hex `id` per event BEFORE the first attempt when the caller
  id is absent/invalid and preserves a valid caller id (1..=128 hex or canonical UUID); preserves
  the exact body/id across bounded retries (`--timeout-ms` total deadline per attempt, `--retries`,
  capped attempts; ~100ms x attempt backoff with numeric Retry-After capped at 1s; overall
  wall-clock cap `--total-timeout-ms` default 5000ms bounds attempts/backoff independent of
  retries x timeout); no automatic
  retry without id; lost ack retry yields `duplicates:1`. Accepts
  harness/actor/outcome and correlation attrs (`--card/--issue/--pr/--step/--token-type`), public
  `run_id` via `--run-id` or `TRACEPATROL_RUN_ID` (never raw session id). Delivery timeout/error/
  skip never blocks long or changes the caller flow exit code (emit exits 0). Local unavailability
  (missing/removed/unreadable state dir, auth.token or allowed_pairs, or pair not allowed) is a
  skip with sanitized typed error JSON on stderr (no value/secret echo) and exit 0; only
  usage/flag errors (unknown/missing/invalid flags or endpoint) return non-zero. Token/secrets
  never appear in argv/env/log/Debug/stdout/echo. Defaults keep local port 4318; the R6.2.3 pilot
  MUST pass explicit non-4318 `--port` on serve and `--url` on emit.
- **Allowlist-widening compatibility:** events containing the new typed correlation keys get a
  new canonical hash on R6.2.1 (they were dropped under R6.1); an old-main stored event carrying
  `tracepatrol.card` etc. (if one ever existed) would replay as a conflict under R6.2.1. No such
  events existed in real operation because the keys were not persisted; schema version/checksum
  is unchanged and events without new keys replay/export with identical hash.


## R6.2.2 adapter/wrapper contract

- Local wrappers emit flow events via `tracepatrol emit`; no token-injecting proxy, third-party
  plugin, global config/LaunchAgent/cron, credentials/home copy or real payload capture. Token is
  read only by emit from 0600 `auth.token`; wrappers sanitize inherited `TRACEPATROL_TOKEN`, OTLP
  header/endpoint/protocol/exporter/proxy overrides and force content flags off. Ordinary
  `HTTP(S)_PROXY`/`NO_PROXY` are not cleared by wrappers (harness network only; child never gets
  token). Run propagation precedence: valid `--run-id` > valid inherited `TRACEPATROL_RUN_ID` >
  CSPRNG 16B/32hex; nested wrappers and event-only flows keep one run_id; invalid sources fall
  through. Duplicate harness/profile flags are rejected. Wrappers forward SIGTERM/SIGINT/SIGHUP
  to the child, wait and emit `outcome=error`; child exit code is preserved, SIGINT is re-raised
  for rc -2 after the end event, and a base Perl exec shim restores default INT/QUIT dispositions
  in the async child (no new Rust dependency). Experimental Claude
  headers helper reads 0600 token directly (symlink/loose rejected; token charset `[A-Za-z0-9_-]`),
  same-UID limit declared; native real OTLP is N/A unless validated in a later PM-approved pilot.
  Templates keep content/PII flags off and HTTP loopback per-signal exporters; Grok native block
  commented/off by default (wrapper-only/N/A). Synthetic fixtures/matrix live under
  `tests/fixtures/adapters/` + `docs/ADAPTERS.md` and are checked by `scripts/ci/check-adapters.sh`.


## R6.3.1 Patrol event profile, typed conflict, capabilities and preflight

- **Profile `patrol.v1`** (full spec in `PATROL-EVENTS.md`): new allowlisted typed attributes
  `tracepatrol.profile` (`patrol.v1`), `tracepatrol.visibility` (`public`),
  `tracepatrol.card_ref` (`cr-[0-9a-f]{32}`), `tracepatrol.stage`
  (`spec|spec-review|plan|plan-review|build|build-review|dispatch|outbox|runtime|other`). The
  presence of any of them makes the event a closed profile event: missing/invalid values,
  `blind_public`, unknown profile, forbidden/unknown attributes or extra top-level keys reject the
  event with a fixed reason (never the generic path, never an echo). Normalization is the same for
  JSONL (CLI), `POST /v1/trace` and OTLP (record/point attributes; raw attributes, raw top-level
  enums and context sources are validated before context resolution; an exclusive key on an OTLP
  resource or instrumentation scope rejects every record under it). `tracepatrol.run_id` is
  required in the profile (event attribute or a valid context source); unknown harness values
  are rejected inside the profile (no `other` fallback).
- **Compatibility:** schema version/checksum unchanged; events without the new keys keep
  byte-identical canonical hash and export (golden fixtures from base `b5c86e2`); standalone R6.2
  `run_id` unchanged. Keys dropped under R6.2 are not reclassified or recovered: a replay of the
  original line is rejected by the profile, and a same-id replay with the keys now accepted is a
  divergent canonical (typed conflict). Identical replay stays a duplicate.
- **Metrics:** gauges `patrol.card.duration_ms` (`ms`), `patrol.review.rework_count` (`1`),
  `patrol.execution.count` (`1`); exact `allowed_names` (no wildcard); temporality prohibited;
  denominator one card; never summed as usage.
- **Typed idempotency conflict on `/v1/trace`:** same `(project, repository, id)` with divergent
  canonical payload (or an id already bound to another row, or a span replayed under the same id
  with a divergent payload/forbidden status transition) → 400, zero persistence for the whole
  batch, body `{"code":3,"message":"idempotency conflict","error":{"code":"conflict"}}` (fixed;
  no id/payload/secret). All other 400/413/415/429/503 keep the previous generic bodies; OTLP
  error bodies are unchanged.
- **Endpoints:** `GET /capabilities` (static, loopback Host, no auth), `GET /v1/preflight`
  (Bearer, read-only, fixed keys; configuration readiness only), `GET /v1/profile/counters` (static schema, loopback Host, no
  auth, counts only). `GET /healthz`/`/readyz` unchanged byte for byte.
