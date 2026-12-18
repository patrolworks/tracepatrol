# Patrol event profile `patrol.v1` (R6.3.1)

This document specifies the closed Patrol event profile accepted by the tracepatrol receiver. It
is additive to `trace/1` (see `CONTRACT.md`): same envelope, canonical hash, store schema and
endpoints. No SQLite schema change, new dependency or `unsafe` code is involved.

## When an event is a profile event

An event is a **profile event** when it carries ANY of the Patrol-exclusive keys:
`tracepatrol.profile`, `tracepatrol.visibility`, `tracepatrol.card_ref`, `tracepatrol.stage`
(in `attributes`; an exclusive key at the top level, on an OTLP resource or on an OTLP
instrumentation scope also marks the event and is a shape violation: every record under that
resource/scope is rejected, even records without exclusive keys). A profile event must satisfy the closed shape below or it is
**rejected** with one fixed reason and counted. It never falls back to the generic path and the
reason/response never echoes an input value.

Events without exclusive keys keep the generic `trace/1` allowlist path unchanged, including the
standalone R6.2 `tracepatrol.run_id` (an invalid standalone `run_id` is still a dropped field).

## Closed shape

| Where | Key | Rule |
|---|---|---|
| attr | `tracepatrol.profile` | required, exactly `patrol.v1` |
| attr | `tracepatrol.visibility` | required, exactly `public` (`blind_public` is never accepted) |
| attr | `tracepatrol.card_ref` | required, `cr-` + 32 lowercase hex |
| attr | `tracepatrol.stage` | required, `spec`, `spec-review`, `plan`, `plan-review`, `build`, `build-review`, `dispatch`, `outbox`, `runtime`, `other` |
| attr | `tracepatrol.project`, `tracepatrol.repository` | optional; must equal the event pair (pair must be in `allowed_pairs`) |
| attr | `tracepatrol.issue`, `tracepatrol.pr` | optional JSON integers `1..=i64::MAX` |
| attr | `tracepatrol.step` | optional R6.2 step enum |
| attr | `tracepatrol.run_id` | **required**, 32 lowercase hex; after context resolution it may come from the event attributes or a valid context source (`X-Tracepatrol-Run-Id` on `/v1/trace`, OTLP resource attribute/header). Absent or invalid → `run_id_invalid` |
| attr | `tracepatrol.token.type` | optional R6.2 token-type enum |
| top | `schema`, `project`, `repository`, `kind` (`log` or `metric`), `event_time`, `id` | as `trace/1` |
| top | `harness`, `actor`, `outcome` | optional public enums, validated on the raw value (type and exact domain). Inside the profile an unknown harness is rejected (no `other` fallback), from top level, attribute, OTLP resource or `X-Tracepatrol-Harness` header. On HTTP/OTLP the `tracepatrol.harness`/`actor` context attrs resolve to these; in CLI JSONL they must be top-level |
| top (metric) | `metric_name`, `instrument`, `unit`, `value`, `flags` (0), `start_time_unix_nano` (0) | see Metrics |

Anything else is rejected: `gen_ai.*`, sensitive keys, the raw card id `tracepatrol.card`,
`session_id`/`terminal`, `http.*`/`db.*`/`tool.*`/`error.type`, unknown attributes, and top-level
`name`, `service`, `tool`, `status`, `trace_id`/`span_id`/`links`, `tokens`, `cost`, `duration_ms`,
`terminal`, `session_id`, `error_type`. Spans are not part of the profile. Invalid values of the
shared optional attributes are rejected (`shape_invalid`) instead of silently dropped.

Over OTLP, profile keys are read only from record/point attributes. Exporters that set
`service.name` or log severity/event name produce top-level `service`/`status`/`name` and so are
outside the closed shape (they get `shape_invalid`). The Patrol emitter (R6.3.2) uses
`POST /v1/trace`.

## Rejection reasons (fixed order)

Checks run in this order, so each event maps to exactly one reason:

1. `visibility_blind` / `visibility_missing` / `visibility_unknown`
2. `profile_missing` / `profile_unknown`
3. `attr_forbidden` (known but forbidden keys, any `gen_ai.*`, sensitive keys) / `attr_unknown`
4. `card_ref_invalid`
5. `stage_invalid`
6. `run_id_invalid` (invalid value checked on the raw attributes and context sources before
   resolution would drop it; absence checked after context resolution)
7. `shape_invalid` (top-level keys, raw top-level enum type/domain, kind, invalid shared values,
   invalid/unknown context source, exclusive key at top level/resource/scope)
8. `metric_invalid` (name, instrument, unit, temporality, flags, non-integer value, or a profile
   metric name missing from the receiver's exact `allowed_names`)

Responses: `POST /v1/trace` returns 400 `{"code":3,"message":"invalid trace event"}` and the
whole batch persists nothing (existing atomic contract); OTLP counts the record in
`partialSuccess` (or 400 when every record is rejected); CLI `ingest` reports
`profile_rejected` with `profile rejection: <reason>`.

## Metrics

All profile metrics are **gauges**. Each value is the value for ONE card (denominator = 1 card),
frozen by the emitter when the public event is captured. Never sum gauges across points or count
them as usage; retries do not produce extra points per attempt.

| Name | Unit | Meaning |
|---|---|---|
| `patrol.card.duration_ms` | `ms` | public card duration at capture |
| `patrol.review.rework_count` | `1` | public review rework rounds at capture |
| `patrol.execution.count` | `1` | public execution count at capture; after reveal it reveals retries (documented, by design) |

- `instrument` must be `gauge`; `temporality`/`is_monotonic` are prohibited (OTLP `Sum` points
  are rejected as `metric_invalid`), `unit` must be present and exact, `value` must be a
  non-negative integer.
- The receiver's `allowed_names` must contain the three exact names (no wildcard/prefix). A name
  outside `allowed_names` is a permanent point rejection (never an empty success), counted as
  `metric_invalid`. Use `GET /v1/preflight` to verify configuration.
- No per-attempt, per-candidate or blind metrics exist in the profile.

## Idempotency

- `id` (1..=128 hex or canonical UUID) is scoped by `(project, repository, id)`. Identical replay
  returns 200 with `duplicates` (lost ack/retry is safe). The same id with a divergent canonical
  payload returns **400** with `{"code":3,"message":"idempotency conflict","error":{"code":"conflict"}}`
  and the entire batch persists nothing (never 409, never duplicate). For spans this includes a
  replay under the same `id` and span identity with a divergent payload or a forbidden status
  transition; allowed monotone merges (`unset/unknown -> ok|error`) stay 200. Span conflicts
  without `id`, repository-owner conflicts and all other 400s carry no `error` discriminator.
- Batches are atomic: one conflicting line rejects the whole request. Emitters should send one
  event per request (or resend individually on 400) to attribute outcomes correctly.
- Multiple metrics/logs derived from the same source record must use distinct ids (emitter
  responsibility).
- Hash compatibility: events without exclusive keys keep byte-identical canonical hash/export
  (golden fixtures computed on base `b5c86e2`). Keys previously dropped by R6.2 are not
  reclassified: replaying the original raw line is rejected by the profile, and replaying the
  same id as a complete profile event is a typed conflict.

## Capabilities, preflight and counters

- `GET /capabilities` (loopback Host, no Origin, no auth): static
  `{"schema":"tracepatrol.capabilities/1","service":"tracepatrol","protocol":"trace/1","schema_version":1,"capabilities":["trace.ingest.http.ndjson","trace.query.export","flow.stage.v1","flow.card_ref.v1","patrol.profile.v1"]}`.
- `GET /v1/preflight?project=<slug>&repository=<slug>` (Bearer token, loopback Host, no Origin):
  `{"ready":bool,"profile":"patrol.v1","capabilities":[...],"pair_allowed":bool,"metric_names_allowed":bool}`;
  `ready = pair_allowed && metric_names_allowed`. It reports **configuration readiness only**:
  a later ingest can still be refused (e.g. repository owner registry conflict, storage busy,
  idempotency conflict). Read-only: never touches the writer, store or
  sequence. Missing/duplicate/unknown/percent-encoded/invalid query parameters or a request body
  → 400; 401 without valid token; 403 Host/Origin; shares the pre-auth queue limit (429).
- `GET /v1/profile/counters` (loopback Host, no Origin, no auth; explicit exception to "every
  `/v1/*` requires auth", because it exposes counts only):
  `{"schema":"tracepatrol.profile_counters/1","counters":{...}}` with exactly the keys
  `stage_invalid`, `shape_invalid`, `visibility_blind`, `visibility_missing`, `visibility_unknown`,
  `profile_missing`, `profile_unknown`, `attr_forbidden`, `attr_unknown`, `card_ref_invalid`,
  `run_id_invalid`, `metric_invalid`, `conflict_400`, `duplicates`, `accepted`. Counters are
  in-memory per serving process (reset on restart), count only (no values, ids, config or token).
  Reasons are counted at normalization even if the request is later rejected; on `/v1/trace`
  processing stops at the first invalid line, so one rejected request counts one reason.
  `accepted`/`duplicates` count committed events of `/v1/trace` and OTLP (all events, not only
  profile events); `conflict_400` counts typed idempotency conflicts on `/v1/trace`.

The three new GET endpoints honor a lowered `max_response_bytes` (503 `Retry-After` when the
fixed body would exceed it); `/healthz` and `/readyz` are unchanged and never capped.
