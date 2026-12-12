/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { beforeAll, describe, expect, test } from "bun:test";
import type { TelemetryRow as Row, SpanRecord, TelemetryStore } from "@tracepatrol/kernel";
import { evaluation, span } from "./records";

const TRACE = "3".repeat(32);
const id = (n: number) => String(n).padStart(16, "0");
const since = new Date("2026-11-28T00:00:00Z");
const until = new Date("2026-11-29T00:00:00Z");

export function register_compare(getStore: () => TelemetryStore) {
  describe("compare agents", () => {
    let store: TelemetryStore;
    let read: TelemetryStore;
    beforeAll(() => {
      store = getStore();
      read = store;
    });

    const scope = () => `s${crypto.randomUUID().slice(0, 8)}`;
    const execution = (s: string, n: number, harness: string, extra: Partial<SpanRecord> = {}): Row["record"] => ({
      kind: "span",
      span: span(s, {
        traceId: TRACE,
        spanId: id(n),
        agentName: "developer",
        requestModel: "m",
        startedAt: new Date(since.getTime() + n * 1000),
        endedAt: new Date(since.getTime() + n * 1000 + n * 100),
        usage: {
          input: 100,
          output: 10,
          cacheRead: 50,
          cacheWrite: null,
          cacheWrite1h: null,
          reasoning: null,
        },
        cost: { usdMicros: BigInt(n) * 1_000_000n, pricingVersion: "v" },
        attributes: { "patrol.harness": harness },
        resourceAttributes: { "service.version": "9" },
        ...extra,
      }),
    });
    const insert = (records: Row["record"][]) => store.insert(records.map((record) => ({ acceptedAt: since, record })));

    async function seed() {
      const s = scope();
      const records: Row["record"][] = [
        execution(s, 1, "claude"),
        execution(s, 2, "claude", { status: "ERROR", errorType: "timeout" }),
        execution(s, 3, "codex", {
          cost: { usdMicros: null, pricingVersion: null },
          attributes: {
            "patrol.harness": "codex",
            "gen_ai.response.id": "resp-3",
          },
        }),
        // Two tools of the first execution; one tool of nobody.
        ...[11, 12, 13].map((n): Row["record"] => ({
          kind: "span",
          span: span(s, {
            traceId: TRACE,
            spanId: id(n),
            parentSpanId: n < 13 ? id(1) : id(99),
            operation: "execute_tool",
          }),
        })),
        ...(
          [
            ["e1", "tests", 1, id(1), null],
            ["e2", "tests", 0, id(2), null],
            ["e3", "review", 4, null, "resp-3"],
          ] as const
        ).map(([evaluationId, name, score, spanId, responseId]): Row["record"] => ({
          kind: "evaluation",
          evaluation: {
            ...evaluation(s),
            id: evaluationId,
            name,
            score,
            traceId: spanId ? TRACE : null,
            spanId,
            responseId,
          },
        })),
        // Outside the period.
        execution(s, 9, "claude", {
          spanId: id(50),
          startedAt: until,
          endedAt: until,
        }),
      ];
      await insert(records);
      await insert(records);
      return s;
    }

    const query = (scopes: string[], extra: object = {}) => ({
      scopes,
      since,
      until,
      groupBy: ["patrol.harness"],
      filters: {},
      ...extra,
    });

    test("each harness with its runs, failures, cost, time, tools and scores", async () => {
      const s = await seed();
      expect((await read.compareAgents(query([s]))).groups).toEqual([
        {
          key: { "patrol.harness": "claude" },
          executions: 2,
          failures: 1,
          inputTokens: 200,
          outputTokens: 20,
          cacheReadTokens: 100,
          cacheWriteTokens: null,
          cacheWrite1hTokens: null,
          reasoningTokens: null,
          costUsd: 3,
          avgCostUsd: 1.5,
          reportedCostUsd: null,
          unpriced: 0,
          avgDurationMs: 150,
          p50DurationMs: 200,
          p95DurationMs: 200,
          avgQueueMs: null,
          toolCalls: 2,
          scores: [{ name: "tests", avg: 0.5, count: 2 }],
        },
        {
          key: { "patrol.harness": "codex" },
          executions: 1,
          failures: 0,
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 50,
          cacheWriteTokens: null,
          cacheWrite1hTokens: null,
          reasoningTokens: null,
          costUsd: null,
          avgCostUsd: null,
          reportedCostUsd: null,
          unpriced: 1,
          avgDurationMs: 300,
          p50DurationMs: 300,
          p95DurationMs: 300,
          avgQueueMs: null,
          toolCalls: 0,
          scores: [{ name: "review", avg: 4, count: 1 }],
        },
      ]);
    });

    test("aggregates cache writes, reported cost and queue latency while keeping absent null", async () => {
      const s = scope();
      await insert([
        execution(s, 1, "claude", {
          usage: {
            input: 100,
            output: 20,
            cacheRead: 50,
            cacheWrite: 30,
            cacheWrite1h: 10,
            reasoning: 5,
          },
          reportedCostUsd: 0.42,
          attributes: {
            "patrol.harness": "claude",
            "patrol.queue_seconds": "1.5",
          },
        }),
      ]);
      const { groups } = await read.compareAgents(query([s]));
      expect(groups[0]).toMatchObject({
        cacheWriteTokens: 30,
        cacheWrite1hTokens: 10,
        reasoningTokens: 5,
        reportedCostUsd: 0.42,
        p50DurationMs: 100,
        avgQueueMs: 1500,
      });
    });

    test("by columns, resource attributes and scope, filtered; absent is a group of its own", async () => {
      const [a, b] = [await seed(), scope()];
      await insert([execution(b, 1, "pi")]);
      const { groups } = await read.compareAgents(
        query([a, b], {
          groupBy: ["scope", "gen_ai.request.model", "service.version"],
        }),
      );
      expect(groups.map((g) => [g.key, g.executions])).toEqual([
        [
          {
            scope: a,
            "gen_ai.request.model": "m",
            "service.version": "9",
          },
          3,
        ],
        [
          {
            scope: b,
            "gen_ai.request.model": "m",
            "service.version": "9",
          },
          1,
        ],
      ]);
      const filtered = await read.compareAgents(
        query([a, b], {
          groupBy: ["patrol.missing"],
          filters: {
            "patrol.harness": "claude",
            "gen_ai.agent.name": "developer",
          },
        }),
      );
      expect(filtered.groups.map((g) => [g.key, g.executions])).toEqual([[{ "patrol.missing": null }, 2]]);
      const all = await read.compareAgents(query([a], { groupBy: [] }));
      expect(all.groups.map((g) => [g.key, g.executions])).toEqual([[{}, 3]]);
      expect((await read.compareAgents(query([scope()]))).groups).toEqual([]);
    });

    test("an attribute name or value written to inject is only a name or a value", async () => {
      const s = await seed();
      const nasty = "x'] OR 1=1; DROP TABLE spans; --";
      const grouped = await read.compareAgents(query([s], { groupBy: [nasty] }));
      expect(grouped.groups.map((g) => [g.key[nasty], g.executions])).toEqual([[null, 3]]);
      expect((await read.compareAgents(query([s], { filters: { [nasty]: nasty } }))).groups).toEqual([]);
      await expect(read.compareAgents(query([s], { groupBy: ["a", "b", "c", "d"] }))).rejects.toThrow("at most 3");
    });

    // A thousand and one executions go in before the query: more than the default five seconds on a loaded runner.
    test("says when there are more groups than it returns", async () => {
      const s = scope();
      await insert(
        Array.from({ length: 1001 }, (_, i) =>
          execution(s, 1, "x", {
            spanId: id(i + 1),
            attributes: { n: String(i) },
            startedAt: since,
            endedAt: since,
          }),
        ),
      );
      const many = await read.compareAgents(query([s], { groupBy: ["n"] }));
      expect([many.groups.length, many.truncated]).toEqual([1000, true]);
      const one = await read.compareAgents(query([s], { groupBy: [] }));
      expect(one.truncated).toBe(false);
    }, 30_000);
  });
}
