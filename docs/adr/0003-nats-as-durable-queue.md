# 0003. NATS JetStream as durable queue

**Status:** accepted, 2026-11-28.

**Context.** The sender cannot wait for ClickHouse, and what was accepted cannot be lost when a destination is down. A
queue in PostgreSQL would put all the telemetry in the access database.

**Decision.** The gateway only answers "accepted" after NATS confirms the write to disk (`sync_interval: always`).
Retention by work queue: each consumer has its subjects and the message leaves when it confirms.

- **What it holds:** what was not yet written, for up to 72 hours, and what a consumer gave up writing, for 30 days
  (`DEAD`), with a command to list and resend.
- **Down:** the gateway refuses with 503 and the sender tries again.
- **It is not history:** a destination created later does not see what was already confirmed. The memory index does not
  go through here: its queue is a PostgreSQL table (ADR 0005).
- **Backup:** none; what is in the queue for less than 72 hours is lost with the volume.
