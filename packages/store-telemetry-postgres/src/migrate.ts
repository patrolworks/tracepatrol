import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pending, statements } from "@tracepatrol/kernel";
import type { SQL } from "bun";

export async function migrate(sql: SQL): Promise<number> {
  const name = "0001_init.sql";
  const source = readFileSync(join(import.meta.dir, "../migrations", name), "utf8");
  const migration = {
    version: 1,
    name,
    sql: source,
    sha256: createHash("sha256").update(source).digest("hex"),
  };
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('tracepatrol.telemetry.schema'))`;
    await tx`create table if not exists telemetry_schema_migrations (version int primary key, name text not null, sha256 text not null, applied_at timestamptz not null default now())`;
    const todo = pending([migration], await tx`select version, sha256 from telemetry_schema_migrations`);
    for (const file of todo) {
      for (const statement of statements(file.sql)) await tx.unsafe(statement);
      await tx`insert into telemetry_schema_migrations (version, name, sha256) values (${file.version}, ${file.name}, ${file.sha256})`;
    }
    return todo.length;
  });
}
