# tracepatrol

Standalone, local-first observability for AI coding-agent and development workflows.

> **Status:** pre-alpha. The design gate for R6.1 is approved; the core (`trace/1` + SQLite +
> CLI + redaction) and the local OTLP/HTTP receiver are being implemented as two sequential
> risk-scoped pull requests. APIs and on-disk formats may change until the first release.

## What it is

`tracepatrol` collects development-flow telemetry from coding-agent harnesses and local tools,
redacts sensitive material **before** it is persisted, and stores it in its own SQLite database
using the versioned `trace/1` contract. It is independent of any other application, runs locally,
and never reads another application's database.

Planned first slice:

- **`trace/1` core:** versioned JSONL envelopes, canonicalization, idempotent replay, own SQLite
  store with single-writer locking, paginated export, prefix-only retention/prune, and a standalone
  CLI (`ingest`, `query`, `tail`, `export`, `prune`, `doctor`).
- **Local OTLP/HTTP receiver:** loopback-only `/v1/logs`, `/v1/metrics`, and `/v1/traces` for
  JSON and protobuf, bounded limits/backpressure, local bearer-token authentication by default,
  and normalization into `trace/1`.
- **Identification:** every event is identified by `project` and `repository` (for example
  `patrolworks` / `patrol` or `patrolworks` / `tracepatrol`), validated against an explicit
  allowlist of pairs.
- **Privacy by default:** prompts, message bodies, log bodies, tool arguments/results, opaque
  payloads, and unknown attributes are dropped before hashing/storage; sensitive keys are matched
  exactly (normalized) and removed; redaction is tested with runtime-generated canary values.
- **Local-only MVP:** no external network, TLS, cloud exporters, Postgres/NATS/ClickHouse, UI, or
  MCP server in the first slice.

## Development status

The first implementation PRs are tracked in the project's issue tracker:

- R6.1.1 — core `trace/1`, SQLite store, CLI, redaction, conformance.
- R6.1.2 — local OTLP/HTTP receiver, normalization, auth/limits, and vendored OTLP protobuf
  definitions with preserved Apache-2.0 notices.

The repository's CI will run the full checks on Ubuntu and behavior checks on macOS.

## License

MIT — see [LICENSE](LICENSE). Third-party notices (including the Apache-2.0 license for any
vendored OpenTelemetry protocol definitions) are recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
