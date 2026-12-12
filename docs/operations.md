# TracePatrol operations

The stack depends on the storage profile ([ADR 0005](adr/0005-storage-profiles.md)). The installation is described by
`tracepatrol.yaml` (validated closed; an unknown key is an error) and its secrets sit next to it in
`tracepatrol-secrets.env` (mode `0600`, `PATROL_TRACEPATROL_<NOME>`), both under `~/.config/patrol/` for the installation
the machine runs; a test installation keeps its own copy under `~/.config/tracepatrol/<prefix>/`.
The PostgreSQL 17 instance and database backups (`pg_dump` / `pg_restore` per database) belong to the Patrol deploy rather than the TracePatrol stack.

## Profiles

|            | `standard` (default)                    | `scale`                                    |
| ---------- | --------------------------------------- | ------------------------------------------ |
| Containers | gateway, query                          | NATS, ClickHouse, gateway, ingester, query |
| Ports      | `127.0.0.1:4318`, `:3202`               | `127.0.0.1:4318`, `:3202`                  |
| Telemetry  | Provided PostgreSQL, partitioned by day | ClickHouse                                 |
| Memory     | Provided PostgreSQL                     | Provided PostgreSQL                        |

The installer writes `TRACEPATROL_PROFILE` into the generated `.env` of each service. A store variable of the other
profile (`TRACEPATROL_NATS_*`, `TRACEPATROL_CLICKHOUSE_*`) set under `standard` is a configuration error, so nobody
believes the queue or ClickHouse is being used when it is not. In `scale`, the ingester exists only there: started in
`standard`, it exits with `ingester: not used in the standard profile` and code 2.

The installer marks its resources and refuses to operate on resources without its mark. Coordinate network and port
choices with other services on the host before installation.

## Install and maintain

Run from a clean checkout in your home directory, so the container build receives the full context. Put `PATROL_TRACEPATROL_DATABASE_URL` in `~/.config/patrol/tracepatrol-secrets.env` (mode `0600`) or pass it in the environment when installing; the installer writes `tracepatrol.yaml` there the first time. For standalone development without the Patrol deploy, a single-line Postgres 17 container works:

```sh
docker network create patrol 2>/dev/null || true
docker run -d --name patrol-postgres --network patrol -e POSTGRES_USER=tracepatrol -e POSTGRES_PASSWORD -e POSTGRES_DB=tracepatrol -p 127.0.0.1:5432:5432 postgres:17
```

The development container keeps the name and the network the Patrol deploy would give it: the stack's containers
reach PostgreSQL there, on the `patrol` network, not through the host's loopback.

```sh
bun install --frozen-lockfile
bun run stack install                     # standard
bun run stack install --profile scale
bun run stack run                         # what the service unit runs
bun run stack upgrade
bun run stack rollback
bun run stack verify
bun run stack stop
bun run stack start
bun run stack status
bun run stack logs gateway
bun run stack teardown
bun run stack teardown --volumes --confirm
```

Every command takes `--runtime auto|apple|docker` (`auto`: the `container` CLI on macOS, `docker` on Linux;
`PATROL_DOCKER_CLI=podman` uses podman). The stack only speaks to an engine through the shared runtime port
(`contract/runtime/`); no command here names a container CLI itself.
`install` prepares: settings, passwords, the network, the store volumes and the image; nothing runs yet. The
service unit of the Patrol deploy runs `run`: it brings the stack up from what was prepared, publishes the query
API on the loopback address of its own environment (`PATROL_TRACEPATROL_HOST` and `PATROL_TRACEPATROL_PORT`, from
the manifest's `listen.port`), stays in the foreground watching it, and stops the containers when asked to. Inside
the containers the services bind `0.0.0.0`; only the publish stays loopback. All prefixes join the base network
`patrol`, where the deploy's PostgreSQL runs: the loopback URL the deploy provisions is rewritten for the
containers (docker by container name, the Apple engine by the address it reports), so no container ever tries to
reach the host at its own `127.0.0.1`.
`upgrade` builds the new image and replaces the services of a running stack (going back if one fails to come up);
on a stopped stack it only records, and the unit comes up on the new image. `teardown` keeps volumes and passwords;
`--volumes` erases volumes, recorded stack images (`patrol-tracepatrol:*`) and installation files only together with `--confirm` (while keeping the shared `patrol` network and the external PostgreSQL database managed by the Patrol deploy). Under the Patrol deploy the unit restarts on its own after a
reboot or a failed stack; standalone, restart it with `run` or `start`. PostgreSQL backups (`pg_dump` / `pg_restore`
by database) are managed by the Patrol deploy and include scopes, credentials and memory; in `scale` they do not
include ClickHouse telemetry or queued messages. Before restoring a database, stop producers and afterward verify
token grants and revocations.

## When to move to `scale`

The move is an estimate, not a measurement. Three signals, each measured where it lives:

1. **Retained spans in the tens of millions.** Count a day and multiply by the retention:

   ```sh
   # standard
   psql "$PATROL_TRACEPATROL_DATABASE_URL" -c "select count(*) from spans"
   # scale
   docker exec tracepatrol-clickhouse clickhouse-client -q "select count() from spans"
   ```

2. **p95 of `compare_agents` above 1 s.** The query service logs the duration of each operation; the p95 of the
   `compare_agents` line is the figure.
3. **Sustained ingestion in the thousands of spans per second.** The gateway logs one line per accepted request with
   its span count; the sum over a minute is the rate.

## Changing profiles

Changing profile starts with an empty telemetry store: there is no migration between them in this version. Memory
survives, because it is in PostgreSQL in both profiles.

```sh
bun run stack teardown               # containers go; volumes and passwords stay
bun run stack install --profile scale
```

The NATS and ClickHouse volumes in `scale` survive, and the external PostgreSQL database keeps memory. The telemetry
store of the new profile starts empty, and the telemetry of the previous profile stays in its own store: nothing is migrated
between them.

## Scopes and credentials

```sh
bun run stack admin scope save patrol-owner_repo --name "owner/repo"
bun run stack admin scope list
bun run stack admin token create --principal patrol --grant patrol-owner_repo:read,write
bun run stack admin token list
bun run stack admin token revoke <id>
```

The token is printed once. Do not paste it into conversations or pass it as an argument.

### Shell service credential

When installed by the Patrol deploy (`patrol.module.json` `credentials`), the deploy generates `PATROL_TRACEPATROL_SHELL_TOKEN`
in `~/.config/patrol/tracepatrol-secrets.env` and pairs the same token into `~/.config/patrol/shell-secrets.env` as
`PATROL_SHELL_TRACEPATROL_READ_TOKEN` (mode `0600`). During `install` and `upgrade`, TracePatrol registers or rotates that
token's SHA-256 hash in PostgreSQL under the `shell` credential (read-only across all scopes; it can never write
telemetry or memories).

For standalone clients or manual per-scope credentials, create and manage credentials with `admin token`:

```sh
bun run stack admin scope list
bun run stack admin token create --principal reader --grant repo-a:read
```

Use `token list` to inspect grants and `token revoke <id>` to revoke a credential.

## Queue failures

The queue exists only in `scale`. In `standard`, these commands answer
`streams: not available in the standard profile` with exit code 1.

```sh
bun run stack admin streams status
bun run stack admin streams dead
bun run stack admin streams replay <id>
```

The queue retains messages for up to 72 hours. A lagging consumer appears in `GET /health`. Host processes may not
reach the container network on macOS; readiness checks run inside each database container.

## Retention

`TRACEPATROL_RETENTION_DAYS` (default 90) applies to spans, logs, evaluations and metric points in both profiles. In
`standard` the gateway drops the old daily partitions at start and every 6 hours; in `scale` the ingester applies the
TTL to ClickHouse at start, and ClickHouse expires by itself. Memory has no retention: a document stays until it is
removed.

## Offline memory evaluation

Before a release turns memory on, recall is judged offline, against a disposable database created from `PATROL_TEST_POSTGRES_URL`:

```sh
PATROL_TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:54329/postgres bun run evaluate-memory -- <corpus.jsonl> <cases.json>
```

The command creates an isolated database inside `PATROL_TEST_POSTGRES_URL`, loads the
corpus, asks every case the way OmniPatrol does (the `phase:<stage>` tag, up to 50 candidates, then the 1500-token
budget) and prints a JSON report, in total and per `stack`. It drops the temporary database afterward and never touches an installation.

- A case is `{ id, scope, stack, phase, query, expected: string[][], excluded: string[] }`. `expected` is a list of groups
  of `documentId`; finding any id of a group counts the group. `stack` is a free label.
- Gates, with exit code 1 when one fails: no phase leaks, no duplicates, `precisionAt5` of at least 0.6 (in total, and
  for each `stack` with 5 cases or more) and a `memory.md` of at most 6000 bytes.
- `packages/testing/memory-eval/` holds a synthetic corpus and cases for three stacks (`python-service`, `react-web`, `java`). They
  are what the integration test runs. A real corpus and its cases stay outside the repository.
