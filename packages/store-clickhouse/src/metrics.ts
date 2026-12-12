import type { MetricResult, QueryMetrics } from "@tracepatrol/kernel";

export type { MetricResult, QueryMetrics } from "@tracepatrol/kernel";

/** The points of one metric of one scope. Gap markers carry nothing and are left out. */
import type { ClickHouseClient } from "@clickhouse/client";
import { aggregate, type Point } from "./aggregate";
import { instant, QueryError, rows } from "./read";

const MAX_GROUP_BY = 3;
const MAX_POINTS = 200_000;

export async function queryMetrics(client: ClickHouseClient, q: QueryMetrics): Promise<MetricResult> {
  const groupBy = q.groupBy ?? [];
  if (groupBy.length > MAX_GROUP_BY) throw new QueryError(`groupBy takes at most ${MAX_GROUP_BY} names`);
  const params: Record<string, unknown> = {
    scope: q.scope,
    name: q.name,
    since: instant(q.since),
    ...(q.until ? { until: instant(q.until) } : {}),
  };
  const groups = groupBy.map((name, i) => {
    if (name === "service.name") return `toNullable(service_name) AS g${i}`;
    params[`group${i}`] = name;
    const p = `{group${i}:String}`;
    return `multiIf(mapContains(attributes, ${p}), toNullable(attributes[${p}]),
      mapContains(resource_attributes, ${p}), toNullable(resource_attributes[${p}]), NULL) AS g${i}`;
  });
  const columns = [
    "series_id",
    "type",
    "unit",
    "temporality",
    "monotonic",
    "toString(toUnixTimestamp64Nano(time)) AS at",
    "toString(toUnixTimestamp64Nano(start_time)) AS start",
    "value",
    "int_value",
    "count",
    "sum",
    "max",
    "bounds",
    "bucket_counts",
    ...groups,
  ].join(", ");
  const from = `FROM metric_points FINAL
    WHERE scope = {scope:String} AND name = {name:String} AND NOT no_recorded_value`;
  const window = `time >= {since:DateTime64(3)} ${q.until ? "AND time < {until:DateTime64(3)}" : ""}`;
  type Row = Record<string, unknown> & { before: number };
  const found = await rows<Row>(
    client,
    `SELECT ${columns}, 0 AS before ${from} AND ${window}
     LIMIT ${MAX_POINTS + 1}
     UNION ALL
     SELECT * FROM (
       SELECT ${columns}, 1 AS before ${from} AND time < {since:DateTime64(3)}
         AND temporality = 'cumulative'
       ORDER BY time DESC
       LIMIT 1 BY series_id
     )`,
    params,
  );
  if (found.length > MAX_POINTS) throw new QueryError("too many points: ask for a shorter period");
  const number = (raw: unknown): number | null => (raw === null ? null : Number(raw));
  const exact = (raw: unknown): bigint | null => (raw === null ? null : BigInt(raw as string));
  const points: Point[] = found.map((r) => ({
    seriesId: r.series_id as string,
    type: r.type as Point["type"],
    unit: r.unit as string,
    temporality: r.temporality as string | null,
    monotonic: Boolean(r.monotonic),
    time: BigInt(r.at as string),
    start: exact(r.start),
    value: exact(r.int_value) ?? number(r.value),
    count: exact(r.count),
    sum: number(r.sum),
    max: number(r.max),
    bounds: r.bounds as number[],
    bucketCounts: (r.bucket_counts as string[]).map(BigInt),
    group: Object.fromEntries(groupBy.map((name, i) => [name, (r[`g${i}`] as string | null) ?? null])),
    before: Boolean(r.before),
  }));
  const inWindow = points.find((point) => !point.before);
  return {
    name: q.name,
    unit: inWindow?.unit ?? null,
    type: inWindow?.type ?? null,
    stat: q.stat,
    series: aggregate(points, q),
  };
}
