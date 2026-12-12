import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { span } from "@tracepatrol/telemetry-conformance/records";
import type { SQL } from "bun";
import { testDatabase } from "../../../contract/database/testing";
import { migrate } from "./migrate";
import { sessions } from "./sessions";
import { writer } from "./write";

describe("postgres session reads", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let sql: SQL;
  beforeAll(async () => {
    db = await testDatabase();
    sql = db.sql;
    await migrate(sql);
  });
  afterAll(async () => {
    await db?.drop();
  });
  test("reads a session after an idempotent insert", async () => {
    const scope = `sessions-${crypto.randomUUID().slice(0, 8)}`;
    const item = {
      acceptedAt: new Date(),
      record: { kind: "span" as const, span: span(scope) },
    };
    await writer(sql).insert([item, item]);
    const read = sessions(sql);
    const list = await read.listSessions({ scope, limit: 10 });
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]?.spans).toBe(1);
    const detail = await read.getSession({
      scope,
      sessionId: item.record.span.sessionId,
      limit: 10,
    });
    expect(detail.spans[0]?.spanId).toBe(item.record.span.spanId);
  });
  test("session pagination keeps its position when a newer session arrives", async () => {
    const scope = `page-${crypto.randomUUID().slice(0, 8)}`;
    const store = writer(sql);
    const make = (id: string, day: number) => ({
      acceptedAt: new Date(),
      record: {
        kind: "span" as const,
        span: span(scope, {
          sessionId: id,
          spanId: id.padStart(16, "0"),
          startedAt: new Date(Date.UTC(2026, 10, day)),
          endedAt: new Date(Date.UTC(2026, 10, day)),
        }),
      },
    });
    await store.insert([make("a", 1), make("b", 2)]);
    const read = sessions(sql);
    const first = await read.listSessions({ scope, limit: 1 });
    await store.insert([make("c", 3)]);
    const second = await read.listSessions({
      scope,
      limit: 1,
      cursor: first.nextCursor as string,
    });
    expect([first.sessions[0]?.sessionId, second.sessions[0]?.sessionId]).toEqual(["b", "a"]);
  });
});
