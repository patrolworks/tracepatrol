/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { beforeAll, describe, expect, test } from "bun:test";
import type { TelemetryRow as Row, TelemetryStore } from "@tracepatrol/kernel";
import { span } from "./records";

const TRACE = "5".repeat(32);
const id = (n: number) => String(n).padStart(16, "0");
const since = new Date("2026-11-28T00:00:00Z");
const until = new Date("2026-11-29T00:00:00Z");

export function register_tools(getStore: () => TelemetryStore) {
  describe("analyze tools", () => {
    let store: TelemetryStore;
    let read: TelemetryStore;
    beforeAll(() => {
      store = getStore();
      read = store;
    });

    const scope = () => `s${crypto.randomUUID().slice(0, 8)}`;

    test("inherits harness and stage from parent invoke_agent span", async () => {
      const s = scope();
      const records: Row["record"][] = [
        {
          kind: "span",
          span: span(s, {
            traceId: TRACE,
            spanId: id(1),
            operation: "invoke_agent",
            requestModel: "claude-opus-5-5",
            attributes: { "patrol.harness": "claude", "patrol.stage": "build" },
          }),
        },
        {
          kind: "span",
          span: span(s, {
            traceId: TRACE,
            spanId: id(2),
            operation: "invoke_agent",
            requestModel: "gpt-6.2-sol",
            attributes: { "patrol.harness": "codex", "patrol.stage": "plan" },
          }),
        },
        {
          kind: "span",
          span: span(s, {
            traceId: TRACE,
            spanId: id(11),
            parentSpanId: id(1),
            operation: "execute_tool",
            startedAt: new Date("2026-11-28T00:01:00.000Z"),
            endedAt: new Date("2026-11-28T00:01:00.200Z"),
            attributes: { "gen_ai.tool.name": "Bash" },
          }),
        },
        {
          kind: "span",
          span: span(s, {
            traceId: TRACE,
            spanId: id(12),
            parentSpanId: id(1),
            operation: "execute_tool",
            status: "ERROR",
            errorType: "exit_1",
            startedAt: new Date("2026-11-28T00:01:01.000Z"),
            endedAt: new Date("2026-11-28T00:01:01.400Z"),
            attributes: { "gen_ai.tool.name": "Bash" },
          }),
        },
        {
          kind: "span",
          span: span(s, {
            traceId: TRACE,
            spanId: id(13),
            parentSpanId: id(2),
            operation: "execute_tool",
            startedAt: new Date("2026-11-28T00:02:00.000Z"),
            endedAt: new Date("2026-11-28T00:02:00.100Z"),
            attributes: { "gen_ai.tool.name": "Read" },
          }),
        },
      ];
      await store.insert(records.map((record) => ({ acceptedAt: since, record })));

      const byHarness = await read.analyzeTools({
        scopes: [s],
        since,
        until,
        groupBy: ["patrol.harness", "gen_ai.tool.name"],
        filters: {},
      });
      expect(byHarness.truncated).toBe(false);
      expect(byHarness.groups).toEqual([
        {
          key: { "patrol.harness": "claude", "gen_ai.tool.name": "Bash" },
          calls: 2,
          errors: 1,
          executions: 1,
          avgDurationMs: 300,
          p50DurationMs: 400,
          p95DurationMs: 400,
          totalDurationMs: 600,
        },
        {
          key: { "patrol.harness": "codex", "gen_ai.tool.name": "Read" },
          calls: 1,
          errors: 0,
          executions: 1,
          avgDurationMs: 100,
          p50DurationMs: 100,
          p95DurationMs: 100,
          totalDurationMs: 100,
        },
      ]);

      const filtered = await read.analyzeTools({
        scopes: [s],
        since,
        until,
        groupBy: [],
        filters: { "patrol.stage": "build" },
      });
      expect(filtered.groups.map((g) => g.key["gen_ai.tool.name"])).toEqual(["Bash"]);
    });
  });
}
