# Operations guide

## State directory and permissions

Use `--state-dir DIR` for every command (default `$HOME/.local/share/tracepatrol`). The state
directory must be owned by the current user with mode 0700. `trace.db`, `trace.db-wal`,
`trace.db-shm`, and `writer.lock` must be regular single-link files with mode 0600. The store
fails closed on symlinks, hardlinks, loose permissions, unknown `application_id`/schema checksum,
corruption, or aliased input/output destinations.

## Configuration files

Create mode-0600 files inside the state directory:

- `allowed_pairs`: one `project:repository` per line (blank lines and `#` comments allowed). A
  repository may appear in only one project. CLI `--allow-pair` values merge with this file.
- `allowlists`: lines `name VALUE`, `session VALUE`, or `terminal VALUE` (also `key=value` /
  `key:value`), merging with `--allow-name`, `--allow-session`, `--allow-terminal`.

## Ingest and replay

- `ingest` validates and redacts the complete input before opening the writer transaction; any
  error returns sanitized JSON on stderr with no partial persistence.
- Common ingest requires `--project` and `--repository` and a matching allowed pair. Export
  JSONL (`store` object) must be imported with `--from-export`, which validates/removes writer
  fields and replays the original canonical ingress.
- Never pass secrets in command-line arguments; ingest data comes from a file or stdin.

## Read-only and maintenance operations

- `query`, `tail`, `export`, `cursor`, and `doctor` are read-only and do not modify state files.
- `export --output FILE` writes mode-0600 output and refuses destinations coinciding with the
  state directory or its database/WAL/SHM/lock files (including symlinks/hardlinks). Without
  `--output`, JSONL goes to stdout.
- `prune` requires the writer lock and is always global prefix-only. Use `--dry-run` first.
  Use `--prefix-seq`, `--older-than-seconds`, or `--max-bytes` (logical canonical bytes).
- `doctor` validates schema/integrity and reports store metadata and whether the writer lock is
  currently held.

## Limits and failure modes

- Page/cursor limits: default 200, maximum 1000. Export page deadline: 30 s. WAL budget: 64 MiB.
- Writer lock held -> `locked`; transient SQLite busy -> `storage_busy`; storage exhaustion ->
  `storage_full` (transactions roll back atomically); expired cursor -> `cursor_expired`;
  mismatched store id -> `store_id_mismatch`; deadline -> `timeout`.
- No external network, TLS, cloud exporters, UI, MCP server, or backup command exists in this
  slice. Backups are out of scope for the first slice; never copy an open SQLite database.
