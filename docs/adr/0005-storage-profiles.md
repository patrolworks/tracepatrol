# 0005. Two storage profiles: `standard` (PostgreSQL only) and `scale` (NATS + ClickHouse)

**Status:** accepted, 2026-12-04.

**Context.** On 2026-12-04 the installed ClickHouse held about 12 thousand rows — less than 1 MiB — and kept 1.8 GiB of
RAM and about 150% of a CPU while idle. The queue and the ingester existed to absorb an ingestion rate the deployment
never reached, and the only reader was the query service. The memory, the credentials and the scopes already live in
PostgreSQL, which every process needs anyway.

A storage engine had to be chosen for the default install. DuckDB does not fit: it is embedded and takes one writer
process, while the gateway and the query service are separate processes with separate lifetimes; it also solves
neither today's volume (PostgreSQL is enough) nor the volume that would justify a columnar server.

**Decision.** Two ports at the `kernel`:

- `TelemetryStore` — write and read spans, logs, evaluations and metric points;
- `TelemetrySink` — what the gateway calls to accept one OTLP batch.

Two profiles, chosen by `TRACEPATROL_PROFILE`:

|            | `standard` (default)                                                     | `scale`                                                     |
| ---------- | ------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Sink       | `direct`: the request writes PostgreSQL and answers 200 after the commit | `nats`: publish to JetStream, and the ingester consumes     |
| Store      | `store-telemetry-postgres`: daily partitions, JSONB, BRIN                | `store-clickhouse`                                          |
| Containers | PostgreSQL, gateway, query                                              | NATS, ClickHouse, PostgreSQL, gateway, ingester, query       |

Memory stays in PostgreSQL in both profiles. `packages/profile` is the only package that knows both sides: from the
configuration it opens the store and the sink, and the applications import only it. The conformance suite in
`packages/telemetry-conformance` runs against both adapters, so the MCP, the REST and the `trace/1` contract do not
change with the profile. Retention is 90 days in both (`TRACEPATROL_RETENTION_DAYS`).

**Consequences.**

- Every new read is written in both adapters, and the conformance suite obliges it; a read that exists in only one of
  them fails the build.
- "200 only after it is stored" holds in both profiles: the PostgreSQL commit in `standard`, the JetStream ack in
  `scale`.
- The `standard` profile has no dead-letter queue: a record the database refuses for good is counted in
  `partialSuccess` in the same request, and the rest of the batch is stored.
- Switching profiles starts with an empty telemetry store. Memory survives, because it is in PostgreSQL in both.
