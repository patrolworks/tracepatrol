# 0004. `Bun.SQL` with numbered SQL, without Drizzle

**Status:** accepted, 2026-11-28.

**Context.** There are few tables and the queries are written by hand, in both databases; ClickHouse is not served by
Drizzle.

**Decision.** `Bun.SQL` in PostgreSQL and the official client in ClickHouse. The schema is the files in `migrations/`,
recorded with SHA-256 and applied by `kernel/migrations`.

**Consequences.** Row types are not generated: the integration tests and the queries' declared output check the format.
