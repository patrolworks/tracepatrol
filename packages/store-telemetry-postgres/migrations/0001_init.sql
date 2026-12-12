CREATE TABLE spans (
  scope text NOT NULL,
  trace_id text NOT NULL,
  span_id text NOT NULL,
  parent_span_id text,
  session_id text NOT NULL,
  service_name text NOT NULL,
  environment text,
  name text NOT NULL,
  kind text NOT NULL,
  operation text,
  agent_name text,
  provider_name text,
  request_model text,
  response_model text,
  finish_reasons jsonb NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  status text NOT NULL,
  status_message text,
  error_type text,
  usage_input numeric,
  usage_output numeric,
  usage_cache_read numeric,
  usage_cache_write numeric,
  usage_cache_write_1h numeric,
  usage_reasoning numeric,
  cost_usd_micros numeric,
  pricing_version text,
  reported_cost_usd double precision,
  attributes jsonb NOT NULL,
  resource_attributes jsonb NOT NULL,
  events text NOT NULL,
  accepted_at timestamptz NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (scope, trace_id, span_id, started_at)
) PARTITION BY RANGE (started_at);
--> statement-breakpoint
CREATE INDEX spans_time_brin ON spans USING brin (started_at);
--> statement-breakpoint
CREATE INDEX spans_scope_session ON spans (scope, session_id);
--> statement-breakpoint
CREATE TABLE logs (
  scope text NOT NULL,
  id text NOT NULL,
  service_name text NOT NULL,
  time timestamptz NOT NULL,
  event_name text,
  severity_number smallint NOT NULL,
  severity_text text,
  body text NOT NULL,
  trace_id text,
  span_id text,
  session_id text,
  attributes jsonb NOT NULL,
  resource_attributes jsonb NOT NULL,
  accepted_at timestamptz NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (scope, id, time)
) PARTITION BY RANGE (time);
--> statement-breakpoint
CREATE INDEX logs_time_brin ON logs USING brin (time);
--> statement-breakpoint
CREATE INDEX logs_scope_session ON logs (scope, session_id);
--> statement-breakpoint
CREATE TABLE evaluations (
  scope text NOT NULL,
  id text NOT NULL,
  time timestamptz NOT NULL,
  name text NOT NULL,
  score double precision,
  label text,
  explanation text,
  trace_id text,
  span_id text,
  response_id text,
  session_id text,
  accepted_at timestamptz NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (scope, id, time)
) PARTITION BY RANGE (time);
--> statement-breakpoint
CREATE INDEX evaluations_time_brin ON evaluations USING brin (time);
--> statement-breakpoint
CREATE INDEX evaluations_scope_session ON evaluations (scope, session_id);
--> statement-breakpoint
CREATE TABLE metric_points (
  scope text NOT NULL,
  series_id text NOT NULL,
  service_name text NOT NULL,
  name text NOT NULL,
  unit text NOT NULL,
  type text NOT NULL,
  instrumentation_name text NOT NULL,
  instrumentation_version text NOT NULL,
  instrumentation_attributes jsonb NOT NULL,
  temporality text,
  monotonic boolean NOT NULL,
  start_time timestamptz,
  time timestamptz NOT NULL,
  no_recorded_value boolean NOT NULL,
  value double precision,
  int_value numeric,
  count numeric,
  sum double precision,
  min double precision,
  max double precision,
  bounds jsonb NOT NULL,
  bucket_counts jsonb NOT NULL,
  detail text NOT NULL,
  exemplars text NOT NULL,
  attributes jsonb NOT NULL,
  resource_attributes jsonb NOT NULL,
  accepted_at timestamptz NOT NULL,
  time_ns numeric NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (scope, name, service_name, series_id, time, time_ns)
) PARTITION BY RANGE (time);
--> statement-breakpoint
CREATE INDEX metric_points_time_brin ON metric_points USING brin (time);
