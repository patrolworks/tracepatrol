# 0002. ClickHouse for telemetry

**Status:** accepted, 2026-11-28.

**Context.** Spans, logs, scores and metric points are only appended and read in aggregate, at a volume that grows with
every execution. PostgreSQL remains the source of access and memory.

**Decision.** Telemetry lives in ClickHouse, which is not the source of anything editable or billable.

- **Resend:** `ReplacingMergeTree` by acceptance time, with the record's identity in the sorting key; every read uses
  `FINAL`.
- **Retention:** metric points expire in 90 days; the rest does not expire.
- **Backup:** none. Losing the volume is losing the telemetry history; memory and tokens are not lost.
- **Down:** the gateway keeps accepting and the queue holds; queries answer 503.
- **Migrations:** numbered files, each able to run again, because there is no transaction.
