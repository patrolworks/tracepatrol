/** Builders of OTLP/JSON payloads for tests. */

export const TRACE = "0af7651916cd43dd8448eb211c80319c";
export const SPAN = "b7ad6b7169203331";
export const T0 = "1795836000000000000";
export const T1 = "1795836042000000000";

export function any(value: unknown): Record<string, unknown> {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(any) } };
  return { kvlistValue: { values: attrs(value as Record<string, unknown>) } };
}

export function attrs(values: Record<string, unknown>): { key: string; value: Record<string, unknown> }[] {
  return Object.entries(values).map(([key, value]) => ({
    key,
    value: any(value),
  }));
}

export const RESOURCE = {
  "service.name": "patrol",
  "service.namespace": "repo-a",
  "deployment.environment.name": "local",
};

export function traces(spans: Record<string, unknown>[], resource: Record<string, unknown> = RESOURCE) {
  return {
    resourceSpans: [{ resource: { attributes: attrs(resource) }, scopeSpans: [{ spans }] }],
  };
}

export function span(attributes: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    traceId: TRACE,
    spanId: SPAN,
    name: "s",
    kind: 3,
    startTimeUnixNano: T0,
    endTimeUnixNano: T1,
    attributes: attrs(attributes),
    ...extra,
  };
}

export function logs(records: Record<string, unknown>[], resource: Record<string, unknown> = RESOURCE) {
  return {
    resourceLogs: [
      {
        resource: { attributes: attrs(resource) },
        scopeLogs: [{ logRecords: records }],
      },
    ],
  };
}

export function metrics(list: Record<string, unknown>[], resource: Record<string, unknown> = RESOURCE) {
  return {
    resourceMetrics: [
      {
        resource: { attributes: attrs(resource) },
        scopeMetrics: [{ metrics: list }],
      },
    ],
  };
}
