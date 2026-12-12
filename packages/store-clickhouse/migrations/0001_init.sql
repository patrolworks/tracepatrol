-- One table per kind of telemetry. A record sent again replaces itself (ReplacingMergeTree by acceptance time), so
-- every read uses FINAL. Only metric points are partitioned and expire (90 days): a partition by date would keep the
-- same identity twice. Every file here can run again: ClickHouse has no transaction to undo half of one.
CREATE TABLE IF NOT EXISTS spans (
  scope String,
  trace_id String,
  span_id String,
  parent_span_id Nullable(String),
  session_id String,
  service_name String,
  environment Nullable(String),
  name String,
  kind LowCardinality(String),
  operation Nullable(String),
  agent_name Nullable(String),
  provider_name Nullable(String),
  request_model Nullable(String),
  response_model Nullable(String),
  finish_reasons Array(String),
  started_at DateTime64(3, 'UTC'),
  ended_at DateTime64(3, 'UTC'),
  status LowCardinality(String),
  status_message Nullable(String),
  error_type Nullable(String),
  usage_input Nullable(UInt64),
  usage_output Nullable(UInt64),
  usage_cache_read Nullable(UInt64),
  usage_cache_write Nullable(UInt64),
  usage_cache_write_1h Nullable(UInt64),
  usage_reasoning Nullable(UInt64),
  cost_usd_micros Nullable(Int64),
  pricing_version Nullable(String),
  reported_cost_usd Nullable(Float64),
  attributes Map(String, String),
  resource_attributes Map(String, String),
  events String,
  accepted_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(accepted_at)
ORDER BY (scope, trace_id, span_id)
TTL toDateTime(started_at) + INTERVAL 90 DAY
SETTINGS fsync_after_insert = 1, fsync_part_directory = 1;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS logs (
  scope String,
  id String,
  service_name String,
  time DateTime64(3, 'UTC'),
  event_name Nullable(String),
  severity_number UInt8,
  severity_text Nullable(String),
  body String,
  trace_id Nullable(String),
  span_id Nullable(String),
  session_id Nullable(String),
  attributes Map(String, String),
  resource_attributes Map(String, String),
  accepted_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(accepted_at)
ORDER BY (scope, id)
TTL toDateTime(time) + INTERVAL 90 DAY
SETTINGS fsync_after_insert = 1, fsync_part_directory = 1;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS evaluations (
  scope String,
  id String,
  time DateTime64(3, 'UTC'),
  name String,
  score Nullable(Float64),
  label Nullable(String),
  explanation Nullable(String),
  trace_id Nullable(String),
  span_id Nullable(String),
  response_id Nullable(String),
  session_id Nullable(String),
  accepted_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(accepted_at)
ORDER BY (scope, id)
TTL toDateTime(time) + INTERVAL 90 DAY
SETTINGS fsync_after_insert = 1, fsync_part_directory = 1;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS metric_points (
  scope String,
  series_id String,
  service_name String,
  name String,
  unit String,
  type LowCardinality(String),
  instrumentation_name String,
  instrumentation_version String,
  instrumentation_attributes Map(String, String),
  temporality Nullable(String),
  monotonic Bool,
  start_time Nullable(DateTime64(9, 'UTC')),
  time DateTime64(9, 'UTC'),
  no_recorded_value Bool,
  value Nullable(Float64),
  int_value Nullable(Int64),
  count Nullable(UInt64),
  sum Nullable(Float64),
  min Nullable(Float64),
  max Nullable(Float64),
  bounds Array(Float64),
  bucket_counts Array(UInt64),
  detail String,
  exemplars String,
  attributes Map(String, String),
  resource_attributes Map(String, String),
  accepted_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(accepted_at)
PARTITION BY toYYYYMM(time)
ORDER BY (scope, name, service_name, series_id, time)
TTL toDateTime(time) + INTERVAL 90 DAY
SETTINGS fsync_after_insert = 1, fsync_part_directory = 1;
