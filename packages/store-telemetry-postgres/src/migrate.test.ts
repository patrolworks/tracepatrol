import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { SQL } from "bun";
import { testDatabase } from "../../../contract/database/testing";
import { migrate } from "./migrate";

test("the telemetry store ships one initial migration", () => {
  expect(readdirSync(join(import.meta.dir, "../migrations"))).toEqual(["0001_init.sql"]);
});

describe("telemetry migrations", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let sql: SQL;
  beforeAll(async () => {
    db = await testDatabase();
    sql = db.sql;
  });
  afterAll(async () => {
    await db?.drop();
  });
  test("concurrent migrations apply once and create separate telemetry tables", async () => {
    const counts = await Promise.all([migrate(sql), migrate(sql)]);
    expect(counts.filter((count) => count === 1).length).toBeLessThanOrEqual(1);
    expect(counts.every((count) => count === 0 || count === 1)).toBe(true);
    const rows =
      await sql`select to_regclass('telemetry_schema_migrations') as migrations, to_regclass('spans') as spans`;
    expect(rows[0]).toEqual({
      migrations: "telemetry_schema_migrations",
      spans: "spans",
    });
  });
});
