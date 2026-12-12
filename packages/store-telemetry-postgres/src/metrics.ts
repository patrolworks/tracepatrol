import {
  aggregate,
  type MetricPoint,
  type MetricResult,
  type Point,
  QueryError,
  type QueryMetrics,
} from "@tracepatrol/kernel";
import type { SQL } from "bun";

export async function queryMetrics(sql: SQL, q: QueryMetrics): Promise<MetricResult> {
  const groupBy = q.groupBy ?? [];
  if (groupBy.length > 3) throw new QueryError("groupBy takes at most 3 names");
  const rows = await sql<
    { data: { point: MetricPoint } }[]
  >`select data from metric_points where scope = ${q.scope} and name = ${q.name} and (${q.until ?? null}::timestamptz is null or time < ${q.until ?? null}::timestamptz) order by time_ns`;
  const points = rows.map((r) => r.data.point).filter((p) => !p.noRecordedValue);
  const since = BigInt(q.since.getTime()) * 1_000_000n;
  const within = points.filter((p) => BigInt(p.timeUnixNano) >= since);
  if (within.length > 200_000) throw new QueryError("too many points: ask for a shorter period");
  const previous = new Map<string, MetricPoint>();
  for (const p of points)
    if (BigInt(p.timeUnixNano) < since && p.temporality === "cumulative") previous.set(p.seriesId, p);
  const exact = (v: bigint | null) => (v === null ? null : BigInt(v));
  const selected: Point[] = [...previous.values(), ...within].map((p) => ({
    seriesId: p.seriesId,
    type: p.type,
    unit: p.unit,
    temporality: p.temporality,
    monotonic: p.monotonic,
    time: BigInt(p.timeUnixNano),
    start: exact(p.startTimeUnixNano),
    value: exact(p.intValue) ?? p.value,
    count: exact(p.count),
    sum: p.sum,
    max: p.max,
    bounds: p.bounds ?? [],
    bucketCounts: (p.bucketCounts ?? []).map(BigInt),
    group: Object.fromEntries(
      groupBy.map((name) => {
        const v = name === "service.name" ? p.serviceName : (p.attributes[name] ?? p.resourceAttributes[name]);
        return [name, v === undefined || v === null ? null : typeof v === "string" ? v : JSON.stringify(v)];
      }),
    ),
    before: BigInt(p.timeUnixNano) < since,
  }));
  return {
    name: q.name,
    unit: within[0]?.unit ?? null,
    type: within[0]?.type ?? null,
    stat: q.stat,
    series: aggregate(selected, q),
  };
}
