/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { connectClickHouse } from "./index";

const env = process.env;
const url = env.TRACEPATROL_TEST_CLICKHOUSE_URL;
const SHIPPED = join(import.meta.dir, "../migrations");
const options = {
  url: url as string,
  username: env.TRACEPATROL_TEST_CLICKHOUSE_USER as string,
  password: env.TRACEPATROL_TEST_CLICKHOUSE_PASSWORD as string,
};

const folders: string[] = [];
function folder(extra: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  folders.push(dir);
  for (const name of readdirSync(SHIPPED)) copyFileSync(join(SHIPPED, name), join(dir, name));
  for (const [name, sql] of Object.entries(extra)) writeFileSync(join(dir, name), sql);
  return dir;
}
const TABLE = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (x Int32) ENGINE = MergeTree ORDER BY x`;

test("the store ships one initial migration", () => {
  expect(readdirSync(SHIPPED)).toEqual(["0001_init.sql"]);
});

describe.skipIf(!url)("ClickHouse migrations", () => {
  let admin: ReturnType<typeof createClient>;
  const databases: string[] = [];
  beforeAll(() => {
    admin = createClient(options);
  });
  afterAll(async () => {
    for (const name of databases) await admin.command({ query: `DROP DATABASE ${name}` });
    await admin.close();
    for (const dir of folders) rmSync(dir, { recursive: true, force: true });
  });

  async function empty() {
    const database = `m_${crypto.randomUUID().slice(0, 8)}`;
    await admin.command({ query: `CREATE DATABASE ${database}` });
    databases.push(database);
    return { database, store: connectClickHouse({ ...options, database }) };
  }
  const shipped = 1;

  test("an empty database gets the tables with their keys, partition and expiry, once", async () => {
    const { database, store } = await empty();
    expect(await store.migrate()).toBe(shipped);
    expect(await store.migrate()).toBe(0);
    const tables = (await (
      await admin.query({
        query: `SELECT name, sorting_key, partition_key, engine_full FROM system.tables
          WHERE database = '${database}' AND name != 'schema_migrations' ORDER BY name`,
        format: "JSONEachRow",
      })
    ).json()) as Record<string, string>[];
    expect(tables.map((t) => [t.name, t.sorting_key, t.partition_key])).toEqual([
      ["evaluations", "scope, id", ""],
      ["logs", "scope, id", ""],
      ["metric_points", "scope, name, service_name, series_id, time", "toYYYYMM(time)"],
      ["spans", "scope, trace_id, span_id", ""],
    ]);
    for (const t of tables) {
      expect(t.engine_full).toStartWith("ReplacingMergeTree(accepted_at)");
      expect(t.engine_full?.includes("TTL")).toBe(true);
    }
    await store.close();
  });

  test("a file that stopped half way is run again", async () => {
    const { store } = await empty();
    await store.migrate();
    const broken = folder({
      "0002_two.sql": `${TABLE("one")}\n--> statement-breakpoint\nNOT SQL AT ALL`,
    });
    await expect(store.migrate(broken)).rejects.toThrow();
    const fixed = folder({
      "0002_two.sql": `${TABLE("one")}\n--> statement-breakpoint\n${TABLE("two")}`,
    });
    expect(await store.migrate(fixed)).toBe(1);
    expect(await store.migrate()).toBe(0);
    await expect(store.migrate(folder({ "0002_two.sql": TABLE("three") }))).rejects.toThrow(
      "0002_two.sql changed after it was applied",
    );
    await store.close();
  });
});
