/** Every data point, as it came: nothing is differenced or aggregated on the way in. */
import type { Exemplar, MetricPoint, MetricType } from "@tracepatrol/kernel";
import * as c from "./common";
import { type Message, typedAttributes, wire } from "./wire";

/** OTLP DataPointFlags.FLAG_NO_RECORDED_VALUE: the point marks a gap and carries no value. */
const NO_RECORDED_VALUE = 1;

const SHAPES: [string, MetricType, Message][] = [
  ["sum", "sum", "NumberDataPoint"],
  ["gauge", "gauge", "NumberDataPoint"],
  ["histogram", "histogram", "HistogramDataPoint"],
  ["exponentialHistogram", "exponential_histogram", "ExponentialHistogramDataPoint"],
  ["summary", "summary", "SummaryDataPoint"],
];

type Values = Pick<
  MetricPoint,
  "value" | "intValue" | "count" | "sum" | "min" | "max" | "bounds" | "bucketCounts" | "detail"
>;

const NONE: Values = {
  value: null,
  intValue: null,
  count: null,
  sum: null,
  min: null,
  max: null,
  bounds: null,
  bucketCounts: null,
  detail: null,
};

// Everything here reads canonical points (src/wire.ts): types are settled, a field left out is zero.

const integer = (raw: unknown): bigint => BigInt((raw as string) ?? 0);

const nanos = (raw: unknown): bigint | null => {
  const digits = c.nanos(raw);
  return digits === null ? null : BigInt(digits);
};

/** All of them, or null: a point does not silently lose its link to a trace. */
function exemplarsOf(raw: unknown): Exemplar[] | null {
  const out: Exemplar[] = [];
  for (const item of c.objects(raw)) {
    if (c.malformedId(item.traceId, 32) || c.malformedId(item.spanId, 16)) return null;
    const intValue = item.asInt === undefined ? null : integer(item.asInt);
    const value = c.number(item.asDouble);
    // One of the two, and a real one.
    if (intValue === null && value === null) return null;
    out.push({
      timeUnixNano: nanos(item.timeUnixNano),
      value,
      intValue,
      traceId: c.traceId(item.traceId),
      spanId: c.spanId(item.spanId),
      filteredAttributes: c.attributes(item.filteredAttributes),
    });
  }
  return out;
}

/** A field that may be left out (zero) but, when there, has to be a finite number. */
const finite = (raw: unknown): number | null => (raw === undefined ? 0 : c.number(raw));

const counts = (raw: unknown): bigint[] => (Array.isArray(raw) ? raw.map(integer) : []);

function buckets(raw: unknown) {
  const side = c.object(raw);
  return {
    offset: (side.offset as number) ?? 0,
    bucketCounts: counts(side.bucketCounts).map(String),
  };
}

/** Quantiles and bucket bounds are strictly increasing. */
const increasing = (list: number[]): boolean => list.every((item, i) => i === 0 || item > (list[i - 1] as number));

const total = (list: bigint[]): bigint => list.reduce((sum, n) => sum + n, 0n);

/** The values of a point, or null when it is malformed or contradicts itself (the rules of metrics.proto). */
function valuesOf(type: MetricType, point: c.Json): Values | null {
  if (type === "sum" || type === "gauge") {
    if (point.asDouble !== undefined) {
      const value = c.number(point.asDouble);
      return value === null ? null : { ...NONE, value };
    }
    return point.asInt === undefined ? null : { ...NONE, intValue: integer(point.asInt) };
  }
  const count = integer(point.count);
  // With no samples there is nothing to add up.
  if (count === 0n && point.sum !== undefined && point.sum !== 0) return null;
  const common = {
    ...NONE,
    count,
    // A sum, minimum or maximum that is not finite stays unknown.
    sum: c.number(point.sum),
  };
  if (type === "summary") {
    const sent = c.objects(point.quantileValues);
    const quantiles = sent.map((q) => ({
      quantile: finite(q.quantile),
      value: q.value === undefined ? 0 : c.number(q.value),
    }));
    const at = quantiles.map((q) => q.quantile ?? -1);
    // "Quantile values must NOT be negative."
    return at.every((q) => q >= 0 && q <= 1) && increasing(at) && !sent.some((q) => Number(q.value ?? 0) < 0)
      ? { ...common, detail: { quantiles } }
      : null;
  }
  if (Number(point.min) > Number(point.max)) return null;
  const spread = {
    ...common,
    min: c.number(point.min),
    max: c.number(point.max),
  };
  if (type === "histogram") {
    const bounds = Array.isArray(point.explicitBounds) ? point.explicitBounds.map(c.number) : [];
    if (bounds.includes(null) || !increasing(bounds as number[])) return null;
    const bucketCounts = counts(point.bucketCounts);
    // No buckets at all, or one more than the bounds, adding up to the count.
    const coherent = bucketCounts.length
      ? bucketCounts.length === bounds.length + 1 && total(bucketCounts) === count
      : bounds.length === 0;
    return coherent ? { ...spread, bounds: bounds as number[], bucketCounts } : null;
  }
  const zeroThreshold = finite(point.zeroThreshold);
  const inBuckets = [point.positive, point.negative].flatMap((side) => counts(c.object(side).bucketCounts));
  const zeroCount = integer(point.zeroCount);
  // The threshold is the width of the zero region.
  if (zeroThreshold === null || zeroThreshold < 0 || zeroCount + total(inBuckets) !== count) return null;
  return {
    ...spread,
    detail: {
      scale: (point.scale as number) ?? 0,
      zeroCount: String(zeroCount),
      zeroThreshold,
      positive: buckets(point.positive),
      negative: buckets(point.negative),
    },
  };
}

function temporality(raw: unknown): MetricPoint["temporality"] {
  if (raw === 1) return "delta";
  return raw === 2 ? "cumulative" : null;
}

/** The metric without its points, which are checked one by one. */
function headerOf(metric: c.Json): c.Json | null {
  const light = { ...metric };
  for (const [key] of SHAPES) {
    const data = light[key];
    if (data !== null && typeof data === "object" && !Array.isArray(data))
      light[key] = { ...data, dataPoints: undefined };
  }
  return wire("Metric", light);
}

function one(metric: c.Json, origin: c.Origin | string, out: c.Collector): void {
  const header = headerOf(metric);
  const shape = header && SHAPES.find(([key]) => header[key] !== undefined);
  const sent = shape ? c.object(metric[shape[0]]).dataPoints : undefined;
  // Counted from what came, whether or not the metric can be read.
  const all = Math.max(
    1,
    SHAPES.reduce((n, [key]) => {
      const points = c.object(metric[key]).dataPoints;
      return n + (Array.isArray(points) ? points.length : 0);
    }, 0),
  );
  if (typeof origin === "string") {
    out.reject(origin, all);
    return;
  }
  if (!header) {
    out.reject(c.MALFORMED, all);
    return;
  }
  const name = c.text(header.name);
  if (!name || !shape) {
    out.reject("a metric without a name or a known data type", all);
    return;
  }
  // The OpenTelemetry limit of an instrument name; both are repeated in every point.
  if (name.length > 255 || (c.text(header.unit)?.length ?? 0) > 255) {
    out.reject("a metric name or unit is too long", all);
    return;
  }
  const data = c.object(header[shape[0]]);
  const described = {
    unit: c.text(header.unit) ?? "",
    type: shape[1],
    temporality: temporality(data.aggregationTemporality),
    monotonic: data.isMonotonic === true,
  };

  // "UNSPECIFIED MUST not be used": without it the series cannot be read.
  const untimed = shape[1] !== "gauge" && shape[1] !== "summary";

  for (const raw of c.listed(sent, out)) {
    out.next();
    if (untimed && !described.temporality) {
      out.reject("a sum or histogram without aggregationTemporality");
      continue;
    }
    const point = wire(shape[2], raw);
    if (!point) {
      out.reject(c.MALFORMED);
      continue;
    }
    const gap = (((point.flags as number) ?? 0) & NO_RECORDED_VALUE) !== 0;
    const at = nanos(point.timeUnixNano);
    const values = gap ? NONE : valuesOf(shape[1], point);
    // A gap says the series is not there: what came with the marker is ignored.
    const exemplars = gap ? [] : exemplarsOf(point.exemplars);
    if (!at || !values || !exemplars) {
      out.reject("a data point without timeUnixNano or value");
      continue;
    }
    out.add({
      kind: "metric",
      point: {
        // From what was sent, before masking and with its types: two series never become one.
        seriesId: c.identity(
          origin.identity.resource,
          origin.identity.library,
          name,
          described,
          typedAttributes(point.attributes),
        ),
        scope: origin.scope,
        serviceName: c.serviceOf(origin.resourceFields),
        name,
        ...described,
        instrumentationScope: origin.library,
        noRecordedValue: gap,
        startTimeUnixNano: nanos(point.startTimeUnixNano),
        timeUnixNano: at,
        exemplars,
        ...values,
        attributes: c.attributes(point.attributes),
        resourceAttributes: origin.resource,
      },
    });
  }
}

export function decodeMetrics(body: unknown, context: c.Context): c.Decoded {
  const out = new c.Collector();
  const names = {
    resources: "resourceMetrics",
    scopes: "scopeMetrics",
    items: "metrics",
  };
  c.walk(body, names, context, out, (metric, origin) => one(metric, origin, out));
  return out.done();
}
