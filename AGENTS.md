# tracepatrol

TracePatrol provides backend services for telemetry and memory. The Patrol shell owns the user interface, and the Patrol deploy owns the shared PostgreSQL 17 instance and backups.

## Commands

- `bun run check` runs typecheck, lint, tests and build of every package; the PostgreSQL tests need
  `PATROL_TEST_POSTGRES_URL` pointing at a disposable PostgreSQL 17 server (no silent skip).
- `bun run test:integration` verifies the `scale` profile against throwaway NATS and ClickHouse containers plus `PATROL_TEST_POSTGRES_URL`.
- `bun run test:sdk` verifies changes to OTLP intake.

## Where each change goes

- Pure rules and shared types: `packages/kernel`.
- Database, queue and vendor adapters: `packages/`.
- Service composition: `apps/` (gateway, ingester, query and admin).
- Installation and operation: `scripts/` and `docs/operations.md`.
- Contracts and the family tooling (`tooling/`, `contract/`): change the source in the Patrol repository and run
  `bun scripts/sync-module.ts tracepatrol <checkout>`; never edit the copies here.
- The installation's settings: `tracepatrol.yaml` and `tracepatrol-secrets.env` (see `docs/operations.md`).

Read `docs/architecture.md` for service boundaries, `docs/contract.md` for protocol changes, `docs/security.md` for what
is trusted and where the secrets live, and `docs/operations.md` for storage profiles and operations
(`PATROL_TRACEPATROL_DATABASE_URL` provides PostgreSQL).

## Rules

Use English for published code and documentation. Keep secrets out of arguments, logs and the repository. Run
installation, container, network and service commands only for an explicit operational request.
