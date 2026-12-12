/** Records for the tests of this store. */
import type { EvaluationRecord, LogRecord, MetricPoint, SpanRecord } from "@tracepatrol/kernel";

export const BIG = 9007199254740993n;

export const span = (scope: string, extra: Partial<SpanRecord> = {}): SpanRecord => ({
  scope,
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  parentSpanId: null,
  sessionId: "o/r#1",
  serviceName: "patrol",
  environment: null,
  name: "s",
  kind: "CLIENT",
  operation: "invoke_agent",
  agentName: null,
  providerName: null,
  requestModel: null,
  responseModel: null,
  finishReasons: ["stop"],
  startedAt: new Date("2026-11-28T00:00:00.001Z"),
  endedAt: new Date("2026-11-28T00:00:01Z"),
  status: "OK",
  statusMessage: null,
  errorType: null,
  usage: {
    input: 10,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    cacheWrite1h: null,
    reasoning: null,
  },
  cost: { usdMicros: BIG, pricingVersion: "v" },
  reportedCostUsd: null,
  attributes: { "patrol.stage": "build", n: 3, list: [1, "a"] },
  resourceAttributes: { "service.name": "patrol" },
  events: [],
  ...extra,
});

export const log = (scope: string, extra: Partial<LogRecord> = {}): LogRecord => ({
  scope,
  id: "log-1",
  serviceName: "patrol",
  time: new Date(),
  eventName: null,
  severityNumber: 9,
  severityText: null,
  body: { a: 1 },
  traceId: null,
  spanId: null,
  sessionId: null,
  attributes: {},
  resourceAttributes: {},
  ...extra,
});

export const evaluation = (scope: string): EvaluationRecord => ({
  scope,
  id: "eval-1",
  time: new Date(),
  name: "tests",
  score: 0,
  label: null,
  explanation: null,
  traceId: null,
  spanId: null,
  responseId: null,
  sessionId: "o/r#1",
});

export const point = (scope: string, extra: Partial<MetricPoint> = {}): MetricPoint => ({
  scope,
  seriesId: "series-1",
  serviceName: "patrol",
  name: "m",
  unit: "1",
  type: "histogram",
  instrumentationScope: { name: "lib", version: "1", attributes: {} },
  temporality: "delta",
  monotonic: false,
  startTimeUnixNano: null,
  timeUnixNano: BigInt(Date.now()) * 1_000_000n + 1n,
  noRecordedValue: false,
  value: null,
  intValue: BIG,
  count: BIG,
  sum: null,
  min: null,
  max: null,
  bounds: [1],
  bucketCounts: [BIG, 0n],
  detail: null,
  exemplars: [
    {
      timeUnixNano: 1795836000000000001n,
      value: null,
      intValue: BIG,
      traceId: null,
      spanId: null,
      filteredAttributes: {},
    },
  ],
  attributes: {},
  resourceAttributes: {},
  ...extra,
});

/** ClickHouse quantileExact selects the zero-based floor(q * n), capped at n - 1. */
export function exactQuantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const value = sorted[Math.min(Math.floor(q * sorted.length), sorted.length - 1)];
  if (value === undefined) throw new Error("no values");
  return value;
}
