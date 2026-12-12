/// <reference types="bun-types" />
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { checkConvention } from "../../../contract/database/convention";
import { testDatabase } from "../../../contract/database/testing";
import { connectPostgres } from "./index";

const SHIPPED = join(import.meta.dir, "../migrations");
const folders: string[] = [];

/** The shipped files, plus what a test adds. */
function folder(extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  folders.push(dir);
  for (const name of readdirSync(SHIPPED)) copyFileSync(join(SHIPPED, name), join(dir, name));
  for (const [name, sql] of Object.entries(extra)) writeFileSync(join(dir, name), sql);
  return dir;
}

test("the store ships one initial migration that follows the database convention", () => {
  expect(readdirSync(SHIPPED)).toEqual(["0001_init.sql"]);
  const sql = readFileSync(join(SHIPPED, "0001_init.sql"), "utf8");
  expect(checkConvention(sql)).toEqual([]);
});

describe("Postgres migrations", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  const databases: string[] = [];
  beforeAll(async () => {
    db = await testDatabase();
  });
  afterAll(async () => {
    for (const name of databases) await db?.sql.unsafe(`drop database if exists ${name} with (force)`);
    await db?.drop();
    for (const dir of folders) rmSync(dir, { recursive: true, force: true });
  });

  async function empty() {
    const name = `m_${crypto.randomUUID().slice(0, 8)}`;
    await db.sql.unsafe(`create database ${name}`);
    databases.push(name);
    const own = new URL(db.url);
    own.pathname = `/${name}`;
    return own.toString();
  }
  const shipped = 1;

  test("an empty database gets every file, once", async () => {
    const store = connectPostgres(await empty());
    expect(await store.migrate()).toBe(shipped);
    expect(await store.migrate()).toBe(0);
    await store.saveScope("a", { name: "A" }, "operator");
    await store.close();
  });

  test("two processes starting together apply each file once", async () => {
    const database = await empty();
    const stores = [connectPostgres(database), connectPostgres(database)];
    const applied = await Promise.all(stores.map((store) => store.migrate()));
    expect(applied.reduce((a, b) => a + b)).toBe(shipped);
    for (const store of stores) await store.close();
  });

  test("a later file changes what exists; out-of-order history is refused", async () => {
    const database = await empty();
    const store = connectPostgres(database);
    await store.migrate();
    const added = {
      "0009_note.sql": "alter table scopes add column note text",
    };
    expect(await store.migrate(folder(added))).toBe(1);
    const sql = new SQL(database);
    await sql`insert into scopes (id, name, note) values ('a', 'A', 'x')`;
    await sql.end();
    // Out-of-order code or inserted version before an already-applied migration is refused.
    await expect(store.migrate()).rejects.toThrow("Migration history is out of order");
    await expect(store.migrate(folder({ ...added, "0005_mid.sql": "select 2" }))).rejects.toThrow(
      "Migration history is out of order",
    );
    await store.close();
  });

  test("a file that fails leaves nothing of itself behind", async () => {
    const store = connectPostgres(await empty());
    await store.migrate();
    const broken = folder({
      "0009_half.sql": "create table half (x int); not sql at all;",
    });
    await expect(store.migrate(broken)).rejects.toThrow();
    const fixed = folder({ "0009_half.sql": "create table half (x int)" });
    expect(await store.migrate(fixed)).toBe(1);
    await store.close();
  });
});
