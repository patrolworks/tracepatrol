/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { aggregate, type Point, type Stat } from "./aggregate";

const at = (second: number) => Date.UTC(2026, 10, 28, 0, 0, second);
const nanos = (second: number) => BigInt(at(second)) * 1_000_000n;
const point = (second: number, extra: Partial<Point>): Point => ({
  seriesId: "a",
  type: "sum",
  unit: "1",
  temporality: "delta",
  monotonic: true,
  time: nanos(second),
  start: 0n,
  value: null,
  count: null,
  sum: null,
  max: null,
  bounds: [],
  bucketCounts: [],
  group: {},
  ...extra,
});
const values = (points: Point[], stat: Stat = "sum", extra: { interval?: number } = {}) =>
  aggregate(points, { stat, since: new Date(at(0)), ...extra }).map((s) => [
    s.attributes,
    s.points.map((p) => p.value),
  ]);
const one = (points: Point[], stat: Stat = "sum") => values(points, stat)[0]?.[1];

describe("aggregate", () => {
  test("delta points add up, counted, averaged and at their most", () => {
    const points = [point(1, { value: 2 }), point(2, { value: 4 })];
    expect(one(points, "sum")).toEqual([6]);
    expect(one(points, "count")).toEqual([2]);
    expect(one(points, "avg")).toEqual([3]);
    expect(one(points, "max")).toEqual([4]);
  });

  test("a cumulative series is the difference, and a restart counts itself", () => {
    const cumulative = (second: number, value: number, start = 0n) =>
      point(second, { value, start, temporality: "cumulative" });
    // 10, then +5; a smaller value restarts (3); a new start restarts too (9).
    expect(one([cumulative(1, 10), cumulative(2, 15), cumulative(3, 3), cumulative(4, 9, 1n)])).toEqual([
      10 + 5 + 3 + 9,
    ]);
    // The point before the window is only what the first one starts from.
    expect(one([{ ...cumulative(0, 100), before: true }, cumulative(1, 108)])).toEqual([8]);
    // Out of order in, in order read.
    expect(one([cumulative(2, 15), cumulative(1, 10)])).toEqual([15]);
  });

  test("a level that goes down is not a restart: gauges and non-monotonic sums", () => {
    for (const extra of [
      { type: "gauge" as const, temporality: null },
      { temporality: "cumulative" as const, monotonic: false },
    ])
      expect(one([point(1, { ...extra, value: 5 }), point(2, { ...extra, value: 3 })])).toEqual([8]);
  });

  test("histograms: totals and percentiles from the buckets", () => {
    const histogram = (second: number, extra: Partial<Point> = {}) =>
      point(second, {
        type: "histogram",
        count: 10,
        sum: 50,
        max: 19,
        bounds: [10, 20],
        bucketCounts: [5, 5, 0],
        ...extra,
      });
    const points = [histogram(1), histogram(2, { max: 12 })];
    expect(one(points, "count")).toEqual([20]);
    expect(one(points, "sum")).toEqual([100]);
    expect(one(points, "avg")).toEqual([5]);
    expect(one(points, "max")).toEqual([19]);
    expect(one(points, "p50")).toEqual([10]);
    expect(one(points, "p95")).toEqual([19]);
    // What fell above the last bound is reported as the last bound.
    expect(one([histogram(1, { bucketCounts: [0, 0, 10] })], "p99")).toEqual([20]);
    // Cumulative histograms are differenced bucket by bucket.
    const grown = [
      histogram(1, { temporality: "cumulative" }),
      histogram(2, {
        temporality: "cumulative",
        count: 12,
        sum: 80,
        bucketCounts: [5, 5, 2],
      }),
    ];
    expect(one(grown, "count")).toEqual([12]);
    expect(one(grown, "sum")).toEqual([80]);
  });

  test("what the data cannot answer is an error, not a guess", () => {
    const gauge = point(1, { type: "gauge", value: 1 });
    expect(() => one([gauge], "p50")).toThrow("explicit buckets");
    for (const type of ["exponential_histogram", "summary"] as const)
      expect(() => one([point(1, { type, count: 1 })], "p95")).toThrow("explicit buckets");
    const mixed = [
      point(1, {
        type: "histogram",
        count: 1,
        bounds: [1],
        bucketCounts: [1, 0],
      }),
      point(2, {
        type: "histogram",
        count: 1,
        bounds: [2],
        bucketCounts: [1, 0],
      }),
    ];
    expect(() => one(mixed, "p50")).toThrow("different bounds");
    // No maximum sent: none is reported.
    expect(one([point(1, { type: "summary", count: 1 })], "max")).toEqual([]);
  });

  test("by interval and by group", () => {
    const points = [
      point(1, { value: 1, group: { k: "x" } }),
      point(61, { value: 2, group: { k: "x" } }),
      point(2, { value: 5, group: { k: null }, seriesId: "b" }),
    ];
    expect(values(points, "sum", { interval: 60 })).toEqual([
      [{ k: null }, [5]],
      [{ k: "x" }, [1, 2]],
    ]);
    expect(aggregate(points, { stat: "sum", since: new Date(at(0)) })[1]).toEqual({
      attributes: { k: "x" },
      points: [{ time: new Date(at(0)), value: 3 }],
    });
  });

  test("integers beyond 2^53 and points a nanosecond apart are kept exact", () => {
    const big = 9_007_199_254_740_992n;
    const running = (time: bigint, value: bigint) => point(1, { value, time, temporality: "cumulative" });
    const base = { ...running(nanos(0), big), before: true };
    expect(one([base, running(nanos(1), big + 1n)])).toEqual([1]);
    // Two points in the same millisecond, whatever order the rows come in.
    const points = [
      { ...running(nanos(0), 100n), before: true },
      running(nanos(1) + 2n, 140n),
      running(nanos(1) + 1n, 130n),
    ];
    expect(one(points)).toEqual([40]);
    expect(one([...points].reverse())).toEqual([40]);
    // Beyond a double, the digits.
    expect(one([point(1, { value: big }), point(2, { value: 1n })])).toEqual(["9007199254740993"]);
  });

  test("the maximum of a running histogram is not the maximum of the period", () => {
    const histogram = (second: number, extra: Partial<Point>) =>
      point(second, {
        type: "histogram",
        temporality: "cumulative",
        count: 1,
        sum: 100,
        max: 100,
        bounds: [200],
        bucketCounts: [1, 0],
        ...extra,
      });
    const before = { ...histogram(0, {}), before: true };
    const grown = histogram(1, { count: 2, sum: 105, bucketCounts: [2, 0] });
    expect(one([before, grown], "max")).toEqual([]);
    expect(one([before, grown], "sum")).toEqual([5]);
    // One that started inside the period and counts whole has its own maximum.
    expect(one([histogram(1, { start: nanos(1) })], "max")).toEqual([100]);
    // One that started before it and has nothing to start from does not.
    expect(one([histogram(1, { start: 1n })], "max")).toEqual([]);
    // A known maximum beside an unknown one is not the maximum.
    expect(
      one([point(1, { type: "histogram", count: 1, max: 5 }), point(2, { type: "histogram", count: 1 })], "max"),
    ).toEqual([]);
  });
});
