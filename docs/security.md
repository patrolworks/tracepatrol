# Security

What TracePatrol trusts, what it refuses, and where the secrets live.

## What the listener exposes

`gateway` accepts OTLP/HTTP only, on `POST /v1/traces`, `/v1/logs` and `/v1/metrics`, with
`Authorization: Bearer <credentialId>.<secret>`. The credential never travels in a URL, a query or a log line: the
service compares a SHA-256 of it and answers `401` without saying whether the id existed. `query` answers with the same
kind of token, read-only, and exposes `GET /health/live` (liveness) and `GET /health` (readiness) without a credential.
The host and port are configuration (`PATROL_TRACEPATROL_HOST/PORT`, `HOST/PORT` on the gateway); the defaults are
loopback, but a deployment can bind another address.

Every scope (`service.namespace`) is isolated: a credential sees and writes only the scopes it was registered for, and a
request that names another one is refused, not silently narrowed.

## Limits

The body limit is `TRACEPATROL_MAX_BODY_BYTES` (`tracepatrol.yaml`, 4 MiB by default) and a rejected body is answered
`413` before it is parsed. The ingester batches at `TRACEPATROL_BATCH_SIZE`/`TRACEPATROL_BATCH_WAIT_MS`. An `AbortSignal`
of the request cancels the work it started; nothing keeps running for a client that left.

## Secrets

Two files, both `0600`, both outside the repository:

| File                      | What it holds                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `tracepatrol.yaml`        | The installation's settings: profile, ports, retention, batch, and (in `scale`) the store addresses and users. No secret. |
| `tracepatrol-secrets.env` | `PATROL_TRACEPATROL_DATABASE_URL`, `PATROL_TRACEPATROL_NATS_PASSWORD`, `PATROL_TRACEPATROL_CLICKHOUSE_PASSWORD`.          |

The secret names follow the family rule `PATROL_<ID>_<NOME>`. A file another user can read is refused before it is
parsed, and a value is never passed in an argument: services receive it through their environment file, and the
installer writes it once. `PATROL_TRACEPATROL_DATABASE_URL` is the only credential a module needs to run on its own
database; the deploy provisions it (spec, "Banco de dados").

## What the code does not do

No repository code is executed. The admin CLI and the installer are the only writers of infrastructure: they act only on
resources carrying their own `tracepatrol.prefix` label and refuse anything else by name. Content received from producers
is data: it is stored and rendered as text, never interpreted as markup or as a query.

Report a suspected vulnerability privately to the repository maintainers; do not attach credentials or production
telemetry to a public report.
