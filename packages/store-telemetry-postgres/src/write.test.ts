import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { evaluation, log, point, span } from "@tracepatrol/telemetry-conformance/records";
import type { SQL } from "bun";
import { testDatabase } from "../../../contract/database/testing";
import { migrate } from "./migrate";
import { writer } from "./write";

describe("postgres telemetry writes", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let sql: SQL;
  let store: ReturnType<typeof writer>;
  beforeAll(async () => {
    db = await testDatabase();
    sql = db.sql;
    store = writer(sql);
    await migrate(sql);
  });
  afterAll(async () => {
    await db?.drop();
  });
  test("repeated and older accepts leave the newest span once", async () => {
    const scope = `write-${crypto.randomUUID().slice(0, 8)}`;
    const record = span(scope, { name: "new" });
    const row = {
      acceptedAt: new Date("2026-12-04T00:00:02Z"),
      record: { kind: "span" as const, span: record },
    };
    await store.insert([row, row]);
    await store.insert([
      {
        ...row,
        acceptedAt: new Date("2026-12-04T00:00:01Z"),
        record: { kind: "span", span: { ...record, name: "old" } },
      },
    ]);
    const rows = await sql`select name from spans where scope = ${scope}`;
    expect(rows).toEqual([{ name: "new" }]);
  });
  test("all telemetry kinds are stored and old partitions can be retained", async () => {
    const scope = `kinds-${crypto.randomUUID().slice(0, 8)}`;
    const old = new Date("1999-03-14T12:00:00Z");
    const item = (record: Parameters<typeof store.insert>[0][number]["record"]) => ({ acceptedAt: new Date(), record });
    await store.insert([
      item({
        kind: "span",
        span: span(scope, { startedAt: old, endedAt: old }),
      }),
      item({ kind: "log", log: log(scope, { time: old }) }),
      item({
        kind: "evaluation",
        evaluation: { ...evaluation(scope), time: old },
      }),
      item({
        kind: "metric",
        point: point(scope, { timeUnixNano: BigInt(old.getTime()) * 1000000n }),
      }),
    ]);
    for (const table of ["spans", "logs", "evaluations", "metric_points"]) {
      const rows = await sql.unsafe(`select count(*)::int as n from ${table} where scope = $1`, [scope]);
      expect(rows[0]?.n).toBe(1);
    }
    expect(await store.retain(90)).toBeGreaterThanOrEqual(4);
    const partition = await sql`select to_regclass('spans_p19990314') as name`;
    expect(partition[0]?.name).toBeNull();
  });
  test("a newer version moved to another day replaces its original identity", async () => {
    const scope = `move-${crypto.randomUUID().slice(0, 8)}`;
    const at = (day: number) => new Date(Date.UTC(2026, 10, day));
    const original = span(scope, {
      startedAt: at(1),
      endedAt: at(1),
      name: "old",
    });
    const newest = {
      ...original,
      startedAt: at(2),
      endedAt: at(2),
      name: "new",
    };
    await store.insert([{ acceptedAt: at(10), record: { kind: "span", span: original } }]);
    await store.insert([{ acceptedAt: at(11), record: { kind: "span", span: newest } }]);
    await store.insert([{ acceptedAt: at(9), record: { kind: "span", span: original } }]);
    const rows = await sql`select name from spans where scope = ${scope}`;
    expect(rows).toEqual([{ name: "new" }]);
  });
});
