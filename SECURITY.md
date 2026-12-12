# Security

Do not open a public issue for a vulnerability. Use this repository's **Security → Report a vulnerability** (GitHub
private vulnerability reporting). Include the affected version or commit, a minimal reproduction and the impact. We
acknowledge within 5 business days and coordinate disclosure with you.

## Scope

The OTLP gateway, the ingester, the query service (REST and MCP), the stores and the redaction policy in this repository.
Third-party services and runtimes (NATS, ClickHouse, PostgreSQL, Docker, OpenTelemetry collectors) are out of scope.

## Design limits

TracePatrol stores telemetry and memory that may contain prompts, outputs and repository names: treat a dump as
sensitive. Ingestion requires a `write` grant and queries require `read` on every requested scope; grants are explicit
and revocations apply immediately. Redaction runs before storage but is best-effort: it recognizes a closed set of
shapes and is not a confidentiality proof. Secrets stay in operator-owned files outside the repositories and are never
printed.

## Secrets

Never paste tokens, private keys or customer data in an issue, a pull request or a log. The project will never ask for a
credential in a public thread.
