import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TelemetryStore } from "@tracepatrol/kernel";
import { register_compare } from "./compare";
import { register_facets } from "./facets";
import { register_metrics } from "./metrics";
import { evaluation, exactQuantile, log, point, span } from "./records";
import { register_search_sessions } from "./search-sessions";
import { register_sessions } from "./sessions";
import { register_tools } from "./tools";
import { register_trends } from "./trends";

export type ConformanceOptions = {
  /** A store that deletes on merge (ClickHouse) forces it, so the suite can see what retention did. */
  flush?: (store: TelemetryStore) => Promise<void>;
};

export function describeTelemetryStore(
  name: string,
  open: () => Promise<TelemetryStore>,
  reset: (store: TelemetryStore) => Promise<void>,
  options: ConformanceOptions = {},
): void {
  describe(name, () => {
    let store: TelemetryStore;
    beforeAll(async () => {
      store = await open();
      await store.migrate();
      await reset(store);
    });
    afterAll(async () => {
      await store?.close();
    });
    const getStore = () => store;
    test("the same batch inserted twice reads once", async () => {
      const scope = `batch-${crypto.randomUUID().slice(0, 8)}`;
      const row = {
        acceptedAt: new Date(),
        record: { kind: "span" as const, span: span(scope) },
      };
      await store.insert([row]);
      await store.insert([row]);
      const result = await store.listSessions({ scope, limit: 10 });
      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]?.spans).toBe(1);
    });
    test("compare, trends and tools percentiles equal the reference", async () => {
      const scope = `percentile-${crypto.randomUUID().slice(0, 8)}`;
      const start = new Date("2026-11-28T00:00:00Z");
      const end = new Date("2026-11-29T00:00:00Z");
      const ids = ["0000000000000001", "0000000000000002"];
      const agents = [100, 200].map((duration, i) =>
        span(scope, {
          spanId: ids[i],
          startedAt: start,
          endedAt: new Date(start.getTime() + duration),
        }),
      );
      const tools = [200, 400].map((duration, i) =>
        span(scope, {
          spanId: `000000000000001${i}`,
          parentSpanId: ids[0],
          operation: "execute_tool",
          startedAt: start,
          endedAt: new Date(start.getTime() + duration),
          attributes: { "gen_ai.tool.name": "Bash" },
        }),
      );
      await store.insert(
        [...agents, ...tools].map((record) => ({
          acceptedAt: start,
          record: { kind: "span" as const, span: record },
        })),
      );
      const durations = (items: typeof agents) => items.map((s) => s.endedAt.getTime() - s.startedAt.getTime());
      const q = {
        scopes: [scope],
        since: start,
        until: end,
        groupBy: [],
        filters: {},
      };
      const compared = await store.compareAgents(q);
      const trends = await store.executionTrends({ ...q, interval: 3600 });
      const analyzed = await store.analyzeTools(q);
      expect(compared.groups[0]?.p50DurationMs).toBe(exactQuantile(durations(agents), 0.5));
      expect(compared.groups[0]?.p95DurationMs).toBe(exactQuantile(durations(agents), 0.95));
      expect(trends.series[0]?.points[0]?.p95DurationMs).toBe(exactQuantile(durations(agents), 0.95));
      expect(analyzed.groups[0]?.p50DurationMs).toBe(exactQuantile(durations(tools), 0.5));
      expect(analyzed.groups[0]?.p95DurationMs).toBe(exactQuantile(durations(tools), 0.95));
    });
    test("session search includes a span overlapping the requested window", async () => {
      const scope = `overlap-${crypto.randomUUID().slice(0, 8)}`;
      const start = new Date("2026-11-28T00:00:00Z");
      const end = new Date("2026-11-28T02:00:00Z");
      await store.insert([
        {
          acceptedAt: start,
          record: {
            kind: "span",
            span: span(scope, { startedAt: start, endedAt: end }),
          },
        },
      ]);
      const page = await store.searchSessions({
        scopes: [scope],
        since: new Date("2026-11-28T01:00:00Z"),
        filters: {},
        limit: 10,
      });
      expect(page.sessions).toHaveLength(1);
    });
    test("telemetry older than the retention is gone from every table after retain", async () => {
      const scope = `retention-${crypto.randomUUID().slice(0, 8)}`;
      const old = new Date(Date.now() - 100 * 86_400_000);
      const now = new Date();
      const id = (n: string) => `00000000000000${n}`;
      const oldSession = `${scope}/old`;
      const keptSession = `${scope}/kept`;
      await store.insert([
        {
          acceptedAt: now,
          record: {
            kind: "span",
            span: span(scope, {
              spanId: id("01"),
              sessionId: oldSession,
              startedAt: old,
              endedAt: new Date(old.getTime() + 1000),
            }),
          },
        },
        {
          acceptedAt: now,
          record: {
            kind: "log",
            log: log(scope, {
              id: "old-log",
              sessionId: oldSession,
              time: old,
            }),
          },
        },
        {
          acceptedAt: now,
          record: {
            kind: "evaluation",
            evaluation: {
              ...evaluation(scope),
              id: "old-evaluation",
              name: "old-evaluation",
              sessionId: oldSession,
              traceId: span(scope).traceId,
              spanId: id("01"),
              time: old,
            },
          },
        },
        {
          acceptedAt: now,
          record: {
            kind: "metric",
            point: point(scope, {
              name: "old-metric",
              timeUnixNano: BigInt(old.getTime()) * 1_000_000n,
            }),
          },
        },
        {
          acceptedAt: now,
          record: {
            kind: "span",
            span: span(scope, {
              spanId: id("02"),
              sessionId: keptSession,
              startedAt: now,
              endedAt: new Date(now.getTime() + 1000),
            }),
          },
        },
        {
          acceptedAt: now,
          record: {
            kind: "log",
            log: log(scope, {
              id: "new-log",
              sessionId: keptSession,
              time: now,
            }),
          },
        },
        {
          acceptedAt: now,
          record: {
            kind: "evaluation",
            evaluation: {
              ...evaluation(scope),
              id: "new-evaluation",
              name: "new-evaluation",
              sessionId: keptSession,
              traceId: span(scope).traceId,
              spanId: id("02"),
              time: now,
            },
          },
        },
        {
          acceptedAt: now,
          record: {
            kind: "metric",
            point: point(scope, {
              name: "kept-metric",
              timeUnixNano: BigInt(now.getTime()) * 1_000_000n,
            }),
          },
        },
      ]);
      await store.retain(90);
      await options.flush?.(store);
      const sessions = await store.listSessions({ scope, limit: 10 });
      expect(sessions.sessions.map((row) => row.sessionId)).toEqual([keptSession]);
      const read = await store.getSession({
        scope,
        sessionId: keptSession,
        limit: 10,
      });
      expect(read.spans.map((row) => row.spanId)).toEqual([id("02")]);
      expect(read.logs.map((row) => row.id)).toEqual(["new-log"]);
      expect(read.evaluations.map((row) => row.name)).toEqual(["new-evaluation"]);
      const oldRead = await store.getSession({
        scope,
        sessionId: oldSession,
        limit: 10,
      });
      expect(oldRead.spans).toEqual([]);
      expect(oldRead.logs).toEqual([]);
      const facets = await store.listFacets({
        scopes: [scope],
        since: old,
        until: new Date(now.getTime() + 86_400_000),
      });
      expect(facets.evaluationNames).toEqual(["new-evaluation"]);
      expect(facets.metricNames).toEqual(["kept-metric"]);
      const kept = await store.queryMetrics({
        scope,
        name: "kept-metric",
        since: old,
        stat: "count",
      });
      expect(kept.series.flatMap((row) => row.points)).toHaveLength(1);
      const gone = await store.queryMetrics({
        scope,
        name: "old-metric",
        since: old,
        stat: "count",
      });
      expect(gone.series).toEqual([]);
    });

    register_compare(getStore);
    register_facets(getStore);
    register_metrics(getStore);
    register_search_sessions(getStore);
    register_sessions(getStore);
    register_tools(getStore);
    register_trends(getStore);
  });
}
