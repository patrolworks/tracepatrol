/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { beforeAll, describe, expect, test } from "bun:test";
import type { TelemetryRow as Row, TelemetryStore } from "@tracepatrol/kernel";
import { BIG, evaluation, log, span } from "./records";

const T1 = "1".repeat(32);
const T2 = "2".repeat(32);
const at = (second: number) => new Date(Date.UTC(2026, 10, 28, 0, 0, second));

export function register_sessions(getStore: () => TelemetryStore) {
  describe("reading sessions", () => {
    let store: TelemetryStore;
    let read: TelemetryStore;
    beforeAll(() => {
      store = getStore();
      read = store;
    });

    const scope = () => `s${crypto.randomUUID().slice(0, 8)}`;
    const insert = (records: Row["record"][]) => store.insert(records.map((record) => ({ acceptedAt: at(0), record })));
    const usage = (input: number | null, output: number | null) => ({
      input,
      output,
      cacheRead: null,
      cacheWrite: null,
      cacheWrite1h: null,
      reasoning: null,
    });

    /** Two sessions: `a` with two spans, a log and evaluations; `b` later, unpriced and failed. */
    async function seed() {
      const s = scope();
      const records: Row["record"][] = [
        {
          kind: "span",
          span: span(s, {
            traceId: T1,
            spanId: "a".repeat(16),
            sessionId: "a",
            startedAt: at(1),
            endedAt: at(3),
            usage: usage(10, 2),
            cost: { usdMicros: 1_500_000n, pricingVersion: "v" },
            attributes: { "gen_ai.response.id": "resp-1" },
            events: [{ name: "e", time: at(2), attributes: {} }],
          }),
        },
        {
          kind: "span",
          span: span(s, {
            traceId: T1,
            spanId: "b".repeat(16),
            sessionId: "a",
            startedAt: at(2),
            endedAt: at(4),
            usage: usage(null, null),
            cost: { usdMicros: null, pricingVersion: null },
          }),
        },
        {
          kind: "span",
          span: span(s, {
            traceId: T2,
            spanId: "c".repeat(16),
            sessionId: "b",
            serviceName: "other",
            startedAt: at(10),
            endedAt: at(11),
            status: "ERROR",
            errorType: "timeout",
            usage: usage(5, 1),
            cost: { usdMicros: null, pricingVersion: null },
          }),
        },
        // No session of its own: it belongs to the session of its trace.
        {
          kind: "log",
          log: log(s, { id: "l1", traceId: T1, time: at(2), body: { n: 1 } }),
        },
        {
          kind: "log",
          log: log(s, { id: "l2", sessionId: "b", time: at(10) }),
        },
        // One by span, one only by response id, one by session.
        {
          kind: "evaluation",
          evaluation: {
            ...evaluation(s),
            id: "e1",
            name: "tests",
            score: 1,
            sessionId: null,
            traceId: T1,
            spanId: "a".repeat(16),
          },
        },
        {
          kind: "evaluation",
          evaluation: {
            ...evaluation(s),
            id: "e2",
            name: "tests",
            score: 0,
            sessionId: null,
            responseId: "resp-1",
          },
        },
        {
          kind: "evaluation",
          evaluation: {
            ...evaluation(s),
            id: "e3",
            name: "review",
            score: null,
            label: "pass",
            sessionId: "a",
          },
        },
      ];
      await insert(records);
      // The same again, before any merge: nothing is counted twice.
      await insert(records);
      // Another scope with the same trace, session and ids never mixes.
      const other = scope();
      await insert([
        {
          kind: "log",
          log: log(other, { id: "x", traceId: T1, sessionId: null }),
        },
        { kind: "span", span: span(other, { traceId: T1, sessionId: "a" }) },
      ]);
      return s;
    }

    test("lists sessions newest first, with totals counted once", async () => {
      const s = await seed();
      const { sessions, nextCursor } = await read.listSessions({
        scope: s,
        limit: 10,
      });
      expect(nextCursor).toBeNull();
      expect(sessions.map((x) => x.sessionId)).toEqual(["b", "a"]);
      expect(sessions[1]).toEqual({
        sessionId: "a",
        startedAt: at(1),
        endedAt: at(4),
        services: ["patrol"],
        spans: 2,
        errors: 0,
        inputTokens: 10,
        outputTokens: 2,
        costUsd: 1.5,
        unpriced: 0,
        scores: [{ name: "tests", avg: 0.5, count: 2 }],
      });
      expect(sessions[0]).toMatchObject({
        errors: 1,
        costUsd: null,
        unpriced: 1,
        services: ["other"],
        scores: [],
      });
    });

    test("filters, and pages without repeating or skipping", async () => {
      const s = await seed();
      const ids = async (extra: object) =>
        (await read.listSessions({ scope: s, limit: 10, ...extra })).sessions.map((x) => x.sessionId);
      expect(await ids({ hasError: true })).toEqual(["b"]);
      expect(await ids({ hasError: false })).toEqual(["a"]);
      expect(await ids({ service: "other" })).toEqual(["b"]);
      expect(await ids({ since: at(5) })).toEqual(["b"]);
      expect(await ids({ until: at(5) })).toEqual(["a"]);
      const first = await read.listSessions({ scope: s, limit: 1 });
      const second = await read.listSessions({
        scope: s,
        limit: 1,
        cursor: first.nextCursor as string,
      });
      expect([...first.sessions, ...second.sessions].map((x) => x.sessionId)).toEqual(["b", "a"]);
      expect(second.nextCursor).toBeNull();
      await expect(read.listSessions({ scope: s, limit: 1, cursor: "nonsense" })).rejects.toThrow("invalid cursor");
    });

    test("a session with its spans, the logs of its traces and its evaluations", async () => {
      const s = await seed();
      const session = await read.getSession({
        scope: s,
        sessionId: "a",
        limit: 100,
      });
      expect(session.spans.map((x) => x.spanId)).toEqual(["a".repeat(16), "b".repeat(16)]);
      expect(session.spans[0]).toMatchObject({
        traceId: T1,
        usage: usage(10, 2),
        costUsd: 1.5,
        startedAt: at(1),
        events: [{ name: "e" }],
        attributes: { "gen_ai.response.id": "resp-1" },
      });
      expect(session.spans[1]?.costUsd).toBeNull();
      expect(session.logs.map((x) => [x.id, x.body])).toEqual([["l1", { n: 1 }]]);
      expect(
        session.evaluations.map((x) => [x.name, x.score, x.spanId]).sort((a, b) => String(a).localeCompare(String(b))),
      ).toEqual([
        ["review", null, null],
        ["tests", 0, "a".repeat(16)],
        ["tests", 1, "a".repeat(16)],
      ]);
      expect(session.nextCursor).toBeNull();
      const none = await read.getSession({
        scope: s,
        sessionId: "nobody",
        limit: 10,
      });
      expect(none).toEqual({
        sessionId: "nobody",
        spans: [],
        logs: [],
        evaluations: [],
        nextCursor: null,
      });
    });

    test("pages spans and logs together; integers beyond 2^53 stay exact", async () => {
      const s = await seed();
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 5; i++) {
        const page = await read.getSession({
          scope: s,
          sessionId: "a",
          limit: 1,
          cursor,
        });
        seen.push(...page.spans.map((x) => x.spanId), ...page.logs.map((x) => x.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(["a".repeat(16), "l1", "b".repeat(16)]);

      const big = scope();
      await insert([
        {
          kind: "span",
          span: span(big, {
            sessionId: "big",
            usage: usage(Number.MAX_SAFE_INTEGER, 0),
            cost: { usdMicros: BIG, pricingVersion: "v" },
          }),
        },
        {
          kind: "span",
          span: span(big, {
            spanId: "d".repeat(16),
            sessionId: "big",
            usage: usage(Number.MAX_SAFE_INTEGER, 0),
          }),
        },
      ]);
      const [summary] = (await read.listSessions({ scope: big, limit: 1 })).sessions;
      expect(summary?.inputTokens).toBe("18014398509481982");
    });

    test("two sessions in one trace: each log and evaluation goes to the session of its span", async () => {
      const s = scope();
      const trace = "5".repeat(32);
      const member = (n: string, session: string, second: number): Row["record"] => ({
        kind: "span",
        span: span(s, {
          traceId: trace,
          spanId: n.repeat(16),
          sessionId: session,
          startedAt: at(second),
          endedAt: at(second + 1),
        }),
      });
      const line = (logId: string, spanId: string | null): Row["record"] => ({
        kind: "log",
        log: log(s, { id: logId, traceId: trace, spanId, time: at(5) }),
      });
      const grade = (n: string, score: number): Row["record"] => ({
        kind: "evaluation",
        evaluation: {
          ...evaluation(s),
          id: `g${n}`,
          name: "tests",
          score,
          sessionId: null,
          traceId: trace,
          spanId: n.repeat(16),
        },
      });
      await insert([
        member("a", "first", 1),
        member("b", "second", 2),
        line("on-b", "b".repeat(16)),
        line("on-trace", null),
        grade("a", 1),
        grade("b", 0),
      ]);
      const of = async (sessionId: string) => {
        const session = await read.getSession({
          scope: s,
          sessionId,
          limit: 10,
        });
        return [session.logs.map((l) => l.id).sort(), session.evaluations.map((e) => e.score)];
      };
      // What names only the trace goes to the session that began it.
      expect(await of("first")).toEqual([["on-trace"], [1]]);
      expect(await of("second")).toEqual([["on-b"], [0]]);
      for (const limit of [1, 10]) {
        const seen: [string, number | null][] = [];
        let cursor: string | undefined;
        do {
          const page = await read.listSessions({ scope: s, limit, cursor });
          for (const x of page.sessions) seen.push([x.sessionId, x.scores[0]?.avg ?? null]);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen.sort()).toEqual([
          ["first", 1],
          ["second", 0],
        ]);
      }
    });

    test("evaluations page like spans and logs: each once, none left out", async () => {
      const s = await seed();
      const names: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await read.getSession({
          scope: s,
          sessionId: "a",
          limit: 1,
          cursor,
        });
        expect(page.evaluations.length).toBeLessThanOrEqual(1);
        names.push(...page.evaluations.map((e) => `${e.name}:${e.score}`));
        cursor = page.nextCursor ?? undefined;
        pages++;
      } while (cursor && pages < 10);
      expect(names.sort()).toEqual(["review:null", "tests:0", "tests:1"]);
    });
  });
}
