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
