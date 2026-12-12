# TracePatrol architecture

TracePatrol accepts OpenTelemetry GenAI data over OTLP and serves telemetry and memory over REST and MCP. The contract
is in `contract.md`; operation is described in `operations.md`. The storage profile is chosen by `TRACEPATROL_PROFILE`
and does not change the MCP, the REST or `trace/1` ([ADR 0005](adr/0005-storage-profiles.md)).

## `standard` (default)

```text
producer ──OTLP──> gateway ──> PostgreSQL (telemetry: daily partitions, JSONB, BRIN)
                       └────> PostgreSQL (authorization)
                       └────> PostgreSQL (memory)
reader ──REST/MCP──> query ──> PostgreSQL (telemetry + memory)
browser ──HTTP──> Patrol shell ──REST──> query
```

The gateway writes each batch inside the request (`direct` sink) and answers 200 only after the commit. A record the
database refuses for good is counted in `partialSuccess`; a database that is down is 503 with `Retry-After`. The
gateway is the only writer, so it drops the partitions older than the retention at start and every 6 hours.
There is no queue and no ingester.

## `scale`

```text
producer ──OTLP──> gateway ──> NATS JetStream ──> ingester ──> ClickHouse (telemetry)
                       └────> PostgreSQL (authorization)
                                                       └────> PostgreSQL (memory)
reader ──REST/MCP──> query ──> ClickHouse + PostgreSQL
browser ──HTTP──> Patrol shell ──REST──> query
```

The gateway answers 200 only after JetStream confirms persistence; the ingester consumes the telemetry and memory
consumers separately. The queue has a dead-letter stream for what a store refuses for good. The ingester applies the
retention window to ClickHouse at start; ClickHouse expires by itself.

## Packages

`kernel` contains shared types and pure rules, including the `TelemetryStore` and `TelemetrySink` ports; `otlp`
validates and decodes records. `store-telemetry-postgres` and `store-clickhouse` implement the store; `direct` and
`nats` implement the sink in `packages/profile`. `store-postgres` stores credentials, scopes and memory. `memory`
applies the recall budget. `profile` is the only package that knows both sides of the choice. Import boundaries are
tested in `packages/kernel/src/architecture.test.ts`, and both store adapters pass the same suite in
`packages/telemetry-conformance`.

The gateway authenticates credentials, checks scope write access, validates and redacts records, and returns 200 only
once the batch is stored — in the PostgreSQL commit or in the JetStream ack, depending on the profile. Invalid records
are reported through OTLP partial success.

Memory writes are idempotent by scope and document ID, and older acceptances cannot replace newer ones. Recall queries
PostgreSQL directly, resolves CI sequences across the scope, groups findings by cause, ranks them by proof and
recency, and applies the byte budget. Control and memory migrations follow the shared database contract (`schema_migrations`,
advisory lock, one transaction per file).

The query service declares input, access requirements and output for each REST and MCP operation. A request without
read permission is rejected in full. The Patrol shell owns the user interface and forwards its approved read-only REST routes with a scope-limited service credential.

Only the gateway and query ports bind to the host, and only to loopback. The Patrol deploy runs one unit for this module — the stack's
supervisor (`bun scripts/stack.ts run`, declared in `patrol.module.json`) — which brings the containers up
from what `install` prepared, publishes the query API on the environment's address (`PATROL_TRACEPATROL_HOST` and
`PATROL_TRACEPATROL_PORT`), and takes them down when stopped. Everything speaks to an engine through the shared
runtime port (`contract/runtime/`); the containers bind `0.0.0.0` inside and join the base network `patrol`, where
PostgreSQL itself (`PATROL_TRACEPATROL_DATABASE_URL`, rewritten from the host loopback for containers) and its per-database
backups (`pg_dump`) are owned by the Patrol deploy, not by the TracePatrol stack. Modules that use TracePatrol (the
shell's read proxy, OmniPatrol's telemetry) are clients configured on their own side; nothing here depends on them.

## Review

Run `bun install --frozen-lockfile && bun run check` with a disposable PostgreSQL 17 server in `PATROL_TEST_POSTGRES_URL`,
`bun run test:integration` with throwaway NATS/ClickHouse containers, and `bun run test:sdk` with `uv`. Review scope
isolation, durability, redaction, parameterized SQL and resource limits. Installation commands affect local resources and
require an explicit operational request.
