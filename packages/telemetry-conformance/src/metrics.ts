/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { beforeAll, describe, expect, test } from "bun:test";
import type { MetricPoint, TelemetryStore } from "@tracepatrol/kernel";
import { point } from "./records";

export function register_metrics(getStore: () => TelemetryStore) {
  describe("query metrics", () => {
    let store: TelemetryStore;
    let read: TelemetryStore;
    beforeAll(() => {
      store = getStore();
      read = store;
    });

    const now = Date.now();
    const nanos = (secondsAgo: number) => BigInt(now - secondsAgo * 1000) * 1_000_000n;
    const since = new Date(now - 3600_000);

    test("reads each point once, with the point before the window, grouped by any attribute", async () => {
      const s = `s${crypto.randomUUID().slice(0, 8)}`;
      const sum = (secondsAgo: number, value: number, extra: Partial<MetricPoint> = {}) =>
        point(s, {
          name: "tokens",
          type: "sum",
          monotonic: true,
          temporality: "cumulative",
          startTimeUnixNano: nanos(10_000),
          timeUnixNano: nanos(secondsAgo),
          intValue: BigInt(value),
          count: null,
          bounds: null,
          bucketCounts: null,
          exemplars: [],
          attributes: { "gen_ai.request.model": "m" },
          ...extra,
        });
      const records = [
        sum(7200, 100),
        sum(1800, 130),
        sum(900, 150),
        sum(600, 0, { noRecordedValue: true, intValue: null }),
      ].map((p) => ({
        acceptedAt: new Date(),
        record: { kind: "metric" as const, point: p },
      }));
      await store.insert(records);
      await store.insert(records);
      const query = {
        scope: s,
        name: "tokens",
        since,
        stat: "sum" as const,
        groupBy: ["gen_ai.request.model", "x'; DROP TABLE metric_points; --"],
      };
      expect(await read.queryMetrics(query)).toEqual({
        name: "tokens",
        unit: "1",
        type: "sum",
        stat: "sum",
        series: [
          {
            attributes: {
              "gen_ai.request.model": "m",
              "x'; DROP TABLE metric_points; --": null,
            },
            points: [{ time: since, value: 50 }],
          },
        ],
      });
      expect(await read.queryMetrics({ ...query, name: "nothing", groupBy: [] })).toEqual({
        name: "nothing",
        unit: null,
        type: null,
        stat: "sum",
        series: [],
      });
      await expect(read.queryMetrics({ ...query, groupBy: ["a", "b", "c", "d"] })).rejects.toThrow("at most 3");
    });
  });
}
