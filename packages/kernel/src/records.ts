/**
 * What the gateway accepts, already validated, masked and priced. `scope` comes first in every record. A value the
 * producer did not report is `null`, never zero.
 */

export const SPAN_KINDS = ["UNSPECIFIED", "INTERNAL", "SERVER", "CLIENT", "PRODUCER", "CONSUMER"] as const;
export type SpanKind = (typeof SPAN_KINDS)[number];
export type SpanStatus = "UNSET" | "OK" | "ERROR";
export type Attributes = Record<string, unknown>;

/** `input` includes the cache reads and writes; `output` includes the reasoning. `cacheWrite1h` is part of `cacheWrite`. */
export type Usage = {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  cacheWrite1h: number | null;
  reasoning: number | null;
};

/** The gateway's own price. `null` is unknown: no price for the model, or not enough counts. */
export type Cost = { usdMicros: bigint | null; pricingVersion: string | null };

export type SpanEvent = { name: string; time: Date; attributes: Attributes };

export type SpanRecord = {
  scope: string;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  sessionId: string;
  serviceName: string;
  environment: string | null;
  name: string;
  kind: SpanKind;
  operation: string | null;
  agentName: string | null;
  providerName: string | null;
  requestModel: string | null;
  responseModel: string | null;
  finishReasons: string[];
  startedAt: Date;
  endedAt: Date;
  status: SpanStatus;
  statusMessage: string | null;
  errorType: string | null;
  usage: Usage;
  cost: Cost;
  /** What the producer says it paid, kept for reference only. */
  reportedCostUsd: number | null;
  attributes: Attributes;
  resourceAttributes: Attributes;
  events: SpanEvent[];
};

export type LogRecord = {
  scope: string;
  id: string;
  serviceName: string;
  time: Date;
  eventName: string | null;
  severityNumber: number;
  severityText: string | null;
  body: unknown;
  traceId: string | null;
  spanId: string | null;
  sessionId: string | null;
  attributes: Attributes;
  resourceAttributes: Attributes;
};

export type EvaluationRecord = {
  scope: string;
  id: string;
  time: Date;
  name: string;
  score: number | null;
  label: string | null;
  explanation: string | null;
  traceId: string | null;
  spanId: string | null;
  responseId: string | null;
  sessionId: string | null;
};

export type MetricType = "sum" | "gauge" | "histogram" | "exponential_histogram" | "summary";

/** A measurement kept beside a point, with its link to the trace it came from. */
export type Exemplar = {
  timeUnixNano: bigint | null;
  value: number | null;
  intValue: bigint | null;
  traceId: string | null;
  spanId: string | null;
  filteredAttributes: Attributes;
};

export type MetricPoint = {
  scope: string;
  /** Which series the point belongs to, computed from what was sent. */
  seriesId: string;
  serviceName: string;
  name: string;
  unit: string;
  type: MetricType;
  /** The library that measured: part of what tells one series from another. */
  instrumentationScope: {
    name: string;
    version: string;
    attributes: Attributes;
  };
  temporality: "delta" | "cumulative" | null;
  monotonic: boolean;
  /** Nanoseconds, all of them: the point's time is part of what tells it from another. */
  startTimeUnixNano: bigint | null;
  timeUnixNano: bigint;
  /** The producer marked a gap: the point is kept and carries no value. */
  noRecordedValue: boolean;
  /** A number point holds one of the two: `value` for a double, `intValue` for a 64-bit integer. */
  value: number | null;
  intValue: bigint | null;
  count: bigint | null;
  sum: number | null;
  min: number | null;
  max: number | null;
  bounds: number[] | null;
  bucketCounts: bigint[] | null;
  /** What the other columns do not hold: exponential buckets (counts as decimal strings) or summary quantiles. */
  detail: Attributes | null;
  exemplars: Exemplar[];
  attributes: Attributes;
  resourceAttributes: Attributes;
};

export type MemoryRecord = {
  scope: string;
  documentId: string;
  content: string;
  context: string;
  tags: string[];
  occurredAt: Date;
  sessionId: string | null;
  metadata: Attributes;
};

export type TelemetryRecord =
  | { kind: "span"; span: SpanRecord }
  | { kind: "log"; log: LogRecord }
  | { kind: "evaluation"; evaluation: EvaluationRecord }
  | { kind: "metric"; point: MetricPoint }
  | { kind: "memory"; memory: MemoryRecord };

/** How a delivery failed: worth waiting for, the record's own fault, or not known. */
export type Failure = "transient" | "permanent" | "unknown";
