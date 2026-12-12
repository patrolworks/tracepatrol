/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { beforeAll, describe, expect, test } from "bun:test";
import type { TelemetryRow as Row, SpanRecord, TelemetryStore } from "@tracepatrol/kernel";
import { evaluation, span } from "./records";

const TRACE = "4".repeat(32);
const id = (n: number) => String(n).padStart(16, "0");
const since = new Date("2026-11-28T00:00:00Z");
const until = new Date("2026-11-28T03:00:00Z");

export function register_trends(getStore: () => TelemetryStore) {
  describe("execution trends", () => {
    let store: TelemetryStore;
    let read: TelemetryStore;
    beforeAll(() => {
      store = getStore();
      read = store;
    });

    const scope = () => `s${crypto.randomUUID().slice(0, 8)}`;
    const execution = (
      s: string,
      n: number,
      hour: number,
      harness: string,
      extra: Partial<SpanRecord> = {},
    ): Row["record"] => ({
      kind: "span",
      span: span(s, {
        traceId: TRACE,
        spanId: id(n),
        startedAt: new Date(since.getTime() + hour * 3600_000 + n * 1000),
        endedAt: new Date(since.getTime() + hour * 3600_000 + n * 1000 + 200),
        cost: { usdMicros: 500_000n, pricingVersion: "v" },
        attributes: { "patrol.harness": harness },
        ...extra,
      }),
    });
    const insert = (records: Row["record"][]) => store.insert(records.map((record) => ({ acceptedAt: since, record })));

    test("groups executions and evaluation scores by time bucket and harness", async () => {
      const [a, other] = [scope(), scope()];
      const records: Row["record"][] = [
        execution(a, 1, 0, "claude"),
        execution(a, 2, 1, "claude", { status: "ERROR", errorType: "timeout" }),
        execution(a, 3, 1, "codex", {
          cost: { usdMicros: null, pricingVersion: null },
          attributes: {
            "patrol.harness": "codex",
            "gen_ai.response.id": "r-3",
          },
        }),
        // Different scope must never bleed into `a`.
        execution(other, 4, 0, "pi"),
        {
          kind: "evaluation",
          evaluation: {
            ...evaluation(a),
            id: "e1",
            name: "build.winner",
            score: 1,
            traceId: TRACE,
            spanId: id(1),
          },
        },
        {
          kind: "evaluation",
          evaluation: {
            ...evaluation(a),
            id: "e2",
            name: "build.winner",
            score: 0,
            responseId: "r-3",
          },
        },
      ];
      await insert(records);
      await insert(records);

      const res = await read.executionTrends({
        scopes: [a],
        since,
        until,
        interval: 3600,
        groupBy: ["patrol.harness"],
        filters: {},
        scoreName: "build.winner",
      });

      expect(res.truncated).toBe(false);
      expect(res.interval).toBe(3600);
      const claude = res.series.find((s) => s.key["patrol.harness"] === "claude");
      const codex = res.series.find((s) => s.key["patrol.harness"] === "codex");
      expect(res.series).toHaveLength(2);
      expect(claude?.points).toHaveLength(2);
      expect(claude?.points[0]).toMatchObject({
        time: new Date("2026-11-28T00:00:00Z"),
        executions: 1,
        failures: 0,
        costUsd: 0.5,
        unpriced: 0,
        avgScore: 1,
        scoreCount: 1,
      });
      expect(claude?.points[1]).toMatchObject({
        time: new Date("2026-11-28T01:00:00Z"),
        executions: 1,
        failures: 1,
        avgScore: null,
        scoreCount: 0,
      });
      expect(codex?.points[0]).toMatchObject({
        time: new Date("2026-11-28T01:00:00Z"),
        executions: 1,
        costUsd: null,
        unpriced: 1,
        avgScore: 0,
        scoreCount: 1,
      });
    });

    test("rejects more than 2 groupBy attributes", async () => {
      await expect(
        read.executionTrends({
          scopes: [scope()],
          since,
          until,
          interval: 3600,
          groupBy: ["a", "b", "c"],
          filters: {},
        }),
      ).rejects.toThrow("at most 2");
    });
  });
}
