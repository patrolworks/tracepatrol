# TracePatrol

TracePatrol accepts OpenTelemetry GenAI data, stores telemetry and memory in a provided PostgreSQL 17 database (`PATROL_TRACEPATROL_DATABASE_URL`), and serves queries over REST and MCP. The Patrol shell provides the user interface.

- [Architecture](docs/architecture.md)
- [Contract](docs/contract.md) and examples in `contract/fixtures/`
- [Operations](docs/operations.md)
- [Semantic conventions](docs/semconv.md)
- [Decisions](docs/adr/)

The storage profile is chosen at install time: `standard` (default) uses an external PostgreSQL 17 database; `scale` adds NATS and ClickHouse for telemetry ingestion and retention.

For `bun run check`, start a disposable PostgreSQL 17 container and set `PATROL_TEST_POSTGRES_URL` (never point it at a database that holds real data):

```sh
docker run -d --rm --name tracepatrol-pg-test -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1:54329:5432 postgres:17
export PATROL_TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:54329/postgres
bun install
bun run check
bun run test:integration   # disposable NATS and ClickHouse + PATROL_TEST_POSTGRES_URL
bun run test:sdk           # requires uv (set UV_CACHE_DIR if the default cache is not writable)
```

## Ports and limits

| Process | Default | Notes |
| --- | --- | --- |
| gateway | 127.0.0.1:4318 | OTLP/HTTP only; no gRPC |
| query | 127.0.0.1:3202 | REST and `POST /mcp` |
| NATS | 4222 | `scale` only, container network |
| ClickHouse | 8123 | `scale` only, container network |

The HTTP body is capped at 4 MiB by default (up to 64 MiB), a query body at 1 MiB, and a query has a 13 s deadline with
an 8 s database statement timeout. There is no web process in this repository: the Patrol shell is the UI.

For standalone deployment, provide `PATROL_TRACEPATROL_DATABASE_URL`. The installer writes the installation's
settings to `tracepatrol.yaml` and that URL to `tracepatrol-secrets.env` (mode `0600`), both under `~/.config/patrol/`:

```sh
PATROL_TRACEPATROL_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/tracepatrol bun run stack install
bun run stack run
```

The query API answers on `127.0.0.1:3202` by default; under the Patrol deploy its address comes from the unit's
environment (`PATROL_TRACEPATROL_HOST` and `PATROL_TRACEPATROL_PORT`). The stack runs on the container engine of
the machine (`bun run stack --runtime auto|apple|docker`), joins the base network where the deploy's PostgreSQL
lives, and rewrites the loopback URL for its containers. TracePatrol runs on its own: other modules
may reach it as clients (the shell proxies read routes, OmniPatrol sends telemetry), but nothing here requires
them to exist.

## License

MIT. See [LICENSE](LICENSE) and [SECURITY.md](SECURITY.md).
