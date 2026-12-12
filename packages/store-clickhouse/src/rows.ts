/** Records into the rows of the tables of migrations/. */
import type { Attributes, TelemetryRecord } from "@tracepatrol/kernel";

export type Row = {
  acceptedAt: Date;
  record: Exclude<TelemetryRecord, { kind: "memory" }>;
};

/** Big integers and non-finite numbers as text: JSON has neither. */
const json = (value: unknown): string =>
  JSON.stringify(value ?? null, (_key, member) =>
    typeof member === "bigint" || (typeof member === "number" && !Number.isFinite(member)) ? String(member) : member,
  );

/** Text as it came; anything else as JSON. */
const map = (attributes: Attributes): Record<string, string> =>
  Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => [key, typeof value === "string" ? value : json(value)]),
  );

const integer = (value: bigint | number | null): string | null => (value === null ? null : String(value));

const time = (value: Date): string => value.toISOString();

/** Nanoseconds since the epoch, all of them, in the form `DateTime64(9)` reads. */
const nanos = (value: bigint): string => {
  const seconds = new Date(Number(value / 1_000_000_000n) * 1000);
  const fraction = String(value % 1_000_000_000n).padStart(9, "0");
  return `${seconds.toISOString().slice(0, 19)}.${fraction}Z`;
};

export function toRow({ acceptedAt, record }: Row): {
  table: string;
  values: Record<string, unknown>;
} {
  const row = (table: string, values: Record<string, unknown>) => ({
    table,
    values: { ...values, accepted_at: time(acceptedAt) },
  });
  switch (record.kind) {
    case "span": {
      const s = record.span;
      return row("spans", {
        scope: s.scope,
        trace_id: s.traceId,
        span_id: s.spanId,
        parent_span_id: s.parentSpanId,
        session_id: s.sessionId,
        service_name: s.serviceName,
        environment: s.environment,
        name: s.name,
        kind: s.kind,
        operation: s.operation,
        agent_name: s.agentName,
        provider_name: s.providerName,
        request_model: s.requestModel,
        response_model: s.responseModel,
        finish_reasons: s.finishReasons,
        started_at: time(s.startedAt),
        ended_at: time(s.endedAt),
        status: s.status,
        status_message: s.statusMessage,
        error_type: s.errorType,
        usage_input: s.usage.input,
        usage_output: s.usage.output,
        usage_cache_read: s.usage.cacheRead,
        usage_cache_write: s.usage.cacheWrite,
        usage_cache_write_1h: s.usage.cacheWrite1h,
        usage_reasoning: s.usage.reasoning,
        cost_usd_micros: integer(s.cost.usdMicros),
        pricing_version: s.cost.pricingVersion,
        reported_cost_usd: s.reportedCostUsd,
        attributes: map(s.attributes),
        resource_attributes: map(s.resourceAttributes),
        events: json(s.events),
      });
    }
    case "log": {
      const l = record.log;
      return row("logs", {
        scope: l.scope,
        id: l.id,
        service_name: l.serviceName,
        time: time(l.time),
        event_name: l.eventName,
        severity_number: l.severityNumber,
        severity_text: l.severityText,
        body: json(l.body),
        trace_id: l.traceId,
        span_id: l.spanId,
        session_id: l.sessionId,
        attributes: map(l.attributes),
        resource_attributes: map(l.resourceAttributes),
      });
    }
    case "evaluation": {
      const e = record.evaluation;
      return row("evaluations", {
        scope: e.scope,
        id: e.id,
        time: time(e.time),
        name: e.name,
        score: e.score,
        label: e.label,
        explanation: e.explanation,
        trace_id: e.traceId,
        span_id: e.spanId,
        response_id: e.responseId,
        session_id: e.sessionId,
      });
    }
    case "metric": {
      const p = record.point;
      return row("metric_points", {
        scope: p.scope,
        series_id: p.seriesId,
        service_name: p.serviceName,
        name: p.name,
        unit: p.unit,
        type: p.type,
        instrumentation_name: p.instrumentationScope.name,
        instrumentation_version: p.instrumentationScope.version,
        instrumentation_attributes: map(p.instrumentationScope.attributes),
        temporality: p.temporality,
        monotonic: p.monotonic,
        start_time: p.startTimeUnixNano === null ? null : nanos(p.startTimeUnixNano),
        time: nanos(p.timeUnixNano),
        no_recorded_value: p.noRecordedValue,
        value: p.value,
        int_value: integer(p.intValue),
        count: integer(p.count),
        sum: p.sum,
        min: p.min,
        max: p.max,
        bounds: p.bounds ?? [],
        bucket_counts: (p.bucketCounts ?? []).map(String),
        detail: json(p.detail),
        exemplars: json(p.exemplars),
        attributes: map(p.attributes),
        resource_attributes: map(p.resourceAttributes),
      });
    }
  }
}
