import type { Series, Stat } from "./telemetry";

/** Metric points as sent into the statistic asked for: cumulative series are differenced here, at read. */
import { QueryError } from "./telemetry-errors";

/** Integers stay integers until the answer is written: a double loses the difference of two large counters. */
type Num = number | bigint;

export type Point = {
  seriesId: string;
  type: "sum" | "gauge" | "histogram" | "exponential_histogram" | "summary";
  unit: string;
  temporality: string | null;
  monotonic: boolean;
  /** Nanoseconds, all of them: they are what orders a series. */
  time: bigint;
  start: bigint | null;
  value: Num | null;
  count: Num | null;
  sum: number | null;
  max: number | null;
  bounds: number[];
  bucketCounts: Num[];
  group: Record<string, string | null>;
  /** Before the window: only what the first point in it is differenced from. */
  before?: boolean;
};

const add = (a: Num, b: Num): Num => (typeof a === "bigint" && typeof b === "bigint" ? a + b : Number(a) + Number(b));

const minus = (a: Num, b: Num): Num => (typeof a === "bigint" && typeof b === "bigint" ? a - b : Number(a) - Number(b));

const less = <T extends Num>(a: T | null, b: T | null): Num | null =>
  a === null ? null : minus(a, b ?? (typeof a === "bigint" ? 0n : 0));

/** Whether the series started over since `previous`: a new start, or something that only grows went down. */
const restarted = (point: Point, previous: Point): boolean =>
  point.start !== previous.start ||
  (point.value ?? 0) < (previous.value ?? 0) ||
  (point.count ?? 0) < (previous.count ?? 0) ||
  point.bucketCounts.some((n, i) => n < (previous.bucketCounts[i] ?? 0));

const accumulates = (point: Point): boolean =>
  point.temporality === "cumulative" &&
  // A sum that may go down is a level, not a running total.
  (point.type !== "sum" || point.monotonic);

const isNumber = (p: Point) => p.type === "sum" || p.type === "gauge";

/** Each series as what happened between its points. */
function deltas(points: Point[], since: bigint): Point[] {
  const last = new Map<string, Point>();
  const out: Point[] = [];
  const ordered = [...points].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  for (const point of ordered) {
    const previous = last.get(point.seriesId);
    last.set(point.seriesId, point);
    if (point.before) continue;
    if (!accumulates(point)) out.push(point);
    else if (!previous || restarted(point, previous))
      // Its maximum covers everything since its start, which has to be inside the period to be the period's.
      out.push(isNumber(point) || (point.start !== null && point.start >= since) ? point : { ...point, max: null });
    else
      out.push({
        ...point,
        value: less(point.value, previous.value),
        count: less(point.count, previous.count),
        sum: less(point.sum, previous.sum) as number | null,
        // The extremes of a running total say nothing about what was added to it.
        max: null,
        bucketCounts: point.bucketCounts.map((n, i) =>
          minus(n, previous.bucketCounts[i] ?? (typeof n === "bigint" ? 0n : 0)),
        ),
      });
  }
  return out;
}

const total = (values: (Num | null)[]): Num | null => {
  const known = values.filter((v): v is Num => v !== null);
  return known.length ? known.reduce(add) : null;
};

/** By linear interpolation inside the bucket where the quantile falls. */
function percentile(points: Point[], q: number): number | null {
  if (points.some((p) => p.type !== "histogram" || !p.bounds.length))
    throw new QueryError("percentiles need histogram points with explicit buckets");
  const bounds = points[0]?.bounds ?? [];
  const same = JSON.stringify(bounds);
  if (points.some((p) => JSON.stringify(p.bounds) !== same))
    throw new QueryError("percentiles cannot merge histograms with different bounds");
  const counts = Array.from({ length: bounds.length + 1 }, (_, i) =>
    points.reduce((sum, p) => sum + Number(p.bucketCounts[i] ?? 0), 0),
  );
  const all = counts.reduce((a, b) => a + b, 0);
  if (!all) return null;
  const target = q * all;
  let below = 0;
  for (const [i, count] of counts.entries()) {
    if (count && below + count >= target) {
      const upper = bounds[i];
      if (upper === undefined) return bounds.at(-1) as number;
      const lower = bounds[i - 1] ?? Math.min(0, upper);
      return lower + ((upper - lower) * (target - below)) / count;
    }
    below += count;
  }
  return bounds.at(-1) as number;
}

function statistic(points: Point[], stat: Stat): Num | null {
  const sums = () => total(points.map((p) => (isNumber(p) ? p.value : p.sum)));
  const counted = (): Num => total(points.map((p) => (isNumber(p) ? 1 : p.count))) ?? 0;
  switch (stat) {
    case "sum":
      return sums();
    case "count":
      return counted();
    case "avg": {
      const sum = sums();
      const count = Number(counted());
      return sum === null || !count ? null : Number(sum) / count;
    }
    case "max": {
      const all = points.map((p) => (isNumber(p) ? p.value : p.max));
      // One unknown among them and the largest known is not the maximum.
      if (all.some((v, i) => v === null && !isNumber(points[i] as Point))) return null;
      const known = all.filter((v): v is Num => v !== null);
      if (!known.length) return null;
      return known.reduce((a, b) => {
        if (b > a) return b;
        return a;
      });
    }
    default:
      return percentile(points, Number(stat.slice(1)) / 100);
  }
}

const written = (value: Num): number | string => {
  if (typeof value !== "bigint") return value;
  return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
};

const order = (group: Record<string, string | null>): string =>
  JSON.stringify(Object.values(group).map((v) => (v === null ? "" : `.${v}`)));

export function aggregate(points: Point[], q: { stat: Stat; since: Date; interval?: number }): Series[] {
  const width = q.interval ? q.interval * 1000 : null;
  const groups = new Map<string, { attributes: Point["group"]; times: Map<number, Point[]> }>();
  const since = BigInt(q.since.getTime()) * 1_000_000n;
  for (const point of deltas(points, since)) {
    const key = order(point.group);
    const group = groups.get(key) ?? {
      attributes: point.group,
      times: new Map<number, Point[]>(),
    };
    groups.set(key, group);
    const time = width ? Math.floor(Number(point.time / 1_000_000n) / width) * width : q.since.getTime();
    const members = group.times.get(time);
    if (members) members.push(point);
    else group.times.set(time, [point]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, { attributes, times }]) => ({
      attributes,
      points: [...times.entries()]
        .sort(([a], [b]) => a - b)
        .flatMap(([time, members]) => {
          const value = statistic(members, q.stat);
          return value === null ? [] : [{ time: new Date(time), value: written(value) }];
        }),
    }));
}
