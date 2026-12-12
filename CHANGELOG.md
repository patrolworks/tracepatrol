# Changelog

## 1.0.0

- Store and recall memory directly in PostgreSQL, with cause grouping and CI sequence handling.
- Provide telemetry ingestion and REST and MCP queries; the Patrol shell is the UI.
- Offer two storage profiles behind the same contracts: `standard` (PostgreSQL only, the default) and `scale` (NATS and
  ClickHouse), both covered by the telemetry store conformance suite.
