/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { beforeAll, describe, expect, test } from "bun:test";
import type { TelemetryRow as Row, TelemetryStore } from "@tracepatrol/kernel";
import { evaluation, span } from "./records";

const at = (min: number) => new Date(Date.UTC(2026, 10, 28, 1, min, 0));

export function register_search_sessions(getStore: () => TelemetryStore) {
  describe("search sessions cross-scope", () => {
    let store: TelemetryStore;
    let read: TelemetryStore;
    beforeAll(() => {
      store = getStore();
      read = store;
    });

    const scope = () => `s${crypto.randomUUID().slice(0, 8)}`;

    test("filters, searches by issue/session and paginates across scopes", async () => {
      const [a, b, other] = [scope(), scope(), scope()];
      const records: Row["record"][] = [
        {
          kind: "span",
          span: span(a, {
            traceId: "a".repeat(32),
            spanId: "1".repeat(16),
            sessionId: "P-10",
            startedAt: at(1),
            endedAt: at(2),
            responseModel: "claude-opus-5-5",
            attributes: {
              "patrol.harness": "claude",
              "patrol.stage": "build",
              "patrol.issue": "acme/calc#10",
            },
          }),
        },
        {
          kind: "span",
          span: span(b, {
            traceId: "b".repeat(32),
            spanId: "2".repeat(16),
            sessionId: "P-20",
            startedAt: at(3),
            endedAt: at(4),
            status: "ERROR",
            errorType: "timeout",
            responseModel: "gpt-6.2-sol",
            attributes: {
              "patrol.harness": "codex",
              "patrol.stage": "plan",
              "patrol.issue": "acme/web#20",
            },
          }),
        },
        {
          kind: "span",
          span: span(other, {
            traceId: "c".repeat(32),
            spanId: "3".repeat(16),
            sessionId: "P-99",
            startedAt: at(5),
            endedAt: at(6),
          }),
        },
        {
          kind: "evaluation",
          evaluation: {
            ...evaluation(a),
            id: "ev-1",
            name: "build.winner",
            score: 1,
            sessionId: "P-10",
            traceId: "a".repeat(32),
            spanId: "1".repeat(16),
          },
        },
      ];
      await store.insert(records.map((record) => ({ acceptedAt: at(0), record })));

      const page1 = await read.searchSessions({
        scopes: [a, b],
        filters: {},
        limit: 1,
      });
      expect(page1.sessions).toHaveLength(1);
      expect(page1.sessions[0]).toMatchObject({
        scope: b,
        sessionId: "P-20",
        issue: "acme/web#20",
        harnesses: ["codex"],
        models: ["gpt-6.2-sol"],
        stages: ["plan"],
        errors: 1,
      });
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await read.searchSessions({
        scopes: [a, b],
        filters: {},
        limit: 1,
        cursor: page1.nextCursor ?? undefined,
      });
      expect(page2.sessions.map((s) => s.sessionId)).toEqual(["P-10"]);
      expect(page2.sessions[0]?.scores).toEqual([{ name: "build.winner", avg: 1, count: 1 }]);
      expect(page2.nextCursor).toBeNull();

      const byIssue = await read.searchSessions({
        scopes: [a, b],
        filters: { "patrol.harness": "claude" },
        query: "CALC#10",
        limit: 10,
      });
      expect(byIssue.sessions.map((s) => s.sessionId)).toEqual(["P-10"]);
    });
  });
}
