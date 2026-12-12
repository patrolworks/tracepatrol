/**
 * Applies the numbered files of `migrations/`. There is no transaction, so every file can run again, and it is
 * recorded only after its last statement. Two processes at once do the same harmless thing twice.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClickHouseClient } from "@clickhouse/client";
import { type Migration, pending, statements } from "@tracepatrol/kernel";

export const MIGRATIONS = join(import.meta.dir, "../migrations");

function migrationFiles(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .map((name) => {
      const version = Number(/^(\d{4})_[a-z0-9_]+\.sql$/.exec(name)?.[1]);
      if (!version) throw new Error(`not a migration file name: ${name}`);
      const sql = readFileSync(join(dir, name), "utf8");
      const sha256 = createHash("sha256").update(sql).digest("hex");
      return { version, name, sha256, sql };
    });
}

/** How many were applied now. */
export async function migrate(client: ClickHouseClient, dir: string): Promise<number> {
  const files = migrationFiles(dir);
  await client.command({
    query: `CREATE TABLE IF NOT EXISTS schema_migrations (
      version UInt32, name String, sha256 String, applied_at DateTime DEFAULT now()
    ) ENGINE = ReplacingMergeTree(applied_at) ORDER BY version
    SETTINGS fsync_after_insert = 1, fsync_part_directory = 1`,
  });
  const result = await client.query({
    query: "SELECT version, sha256 FROM schema_migrations FINAL",
    format: "JSONEachRow",
  });
  const todo = pending(files, await result.json());
  for (const file of todo) {
    for (const query of statements(file.sql)) await client.command({ query: query.replace(/;\s*$/, "") });
    await client.insert({
      table: "schema_migrations",
      values: [{ version: file.version, name: file.name, sha256: file.sha256 }],
      format: "JSONEachRow",
    });
  }
  return todo.length;
}
