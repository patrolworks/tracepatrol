/** Applies the numbered SQL files in `migrations/` via the shared database contract runner. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SQL } from "bun";
import { type Migration, migrate as runMigrations } from "../../../contract/database/migrate";

export const MIGRATIONS = join(import.meta.dir, "../migrations");

export function migrationFiles(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .map((name) => {
      const version = Number(/^(\d{4})_[a-z0-9_]+\.sql$/.exec(name)?.[1]);
      if (!version) throw new Error(`not a migration file name: ${name}`);
      return { version, sql: readFileSync(join(dir, name), "utf8") };
    })
    .sort((a, b) => a.version - b.version);
}

/** How many were applied now. */
export async function migrate(sql: SQL, dir = MIGRATIONS): Promise<number> {
  return runMigrations(sql, migrationFiles(dir));
}
