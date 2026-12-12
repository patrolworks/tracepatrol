import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connectPostgres } from "@tracepatrol/store-postgres";
import { span } from "@tracepatrol/telemetry-conformance/records";
import type { SQL } from "bun";
import { testDatabase } from "../../../contract/database/testing";
import { connectPostgresTelemetry } from "./index";

describe("postgres telemetry partitions", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let store: ReturnType<typeof connectPostgresTelemetry>;
  let sql: SQL;
  beforeAll(async () => {
    db = await testDatabase();
    sql = db.sql;
    store = connectPostgresTelemetry(db.url);
    await store.migrate();
  });
  afterAll(async () => {
    await store?.close();
    await db?.drop();
  });
  test("a span dated in 1999 creates its day partition and is stored", async () => {
    const day = new Date("1999-03-14T12:00:00Z");
    const scope = `old-${crypto.randomUUID().slice(0, 8)}`;
    await store.insert([
      {
        acceptedAt: new Date(),
        record: {
          kind: "span",
          span: span(scope, { startedAt: day, endedAt: day }),
        },
      },
    ]);
    expect((await sql`select to_regclass('spans_p19990314') as table`)[0]?.table).toBe("spans_p19990314");
    expect((await store.listSessions({ scope, limit: 10 })).sessions).toHaveLength(1);
  });
  test("retain drops partitions older than the window and keeps the rest", async () => {
    const recent = new Date();
    const scope = `retain-${crypto.randomUUID().slice(0, 8)}`;
    await store.insert([
      {
        acceptedAt: recent,
        record: {
          kind: "span",
          span: span(scope, { startedAt: recent, endedAt: recent }),
        },
      },
    ]);
    expect(await store.retain(90)).toBeGreaterThan(0);
    expect((await sql`select to_regclass('spans_p19990314') as name`)[0]?.name).toBeNull();
    expect((await store.listSessions({ scope, limit: 10 })).sessions).toHaveLength(1);
  });
  test("telemetry and memory schemas live in the same database without touching each other", async () => {
    const memory = connectPostgres(db.url);
    await memory.migrate();
    await memory.close();
    const tables =
      await sql`select to_regclass('schema_migrations') as memory, to_regclass('telemetry_schema_migrations') as telemetry`;
    expect(tables[0]).toEqual({
      memory: "schema_migrations",
      telemetry: "telemetry_schema_migrations",
    });
  });
});
