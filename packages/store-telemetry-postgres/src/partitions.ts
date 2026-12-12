import type { SQL } from "bun";

export const TABLES = ["spans", "logs", "evaluations", "metric_points"] as const;
export type Table = (typeof TABLES)[number];

export function partitions(sql: SQL) {
  const cache = new Set<string>();
  return {
    async ensure(tx: SQL, table: Table, at: Date) {
      const day = at.toISOString().slice(0, 10);
      const suffix = day.replaceAll("-", "");
      const key = `${table}_p${suffix}`;
      const next = new Date(`${day}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      await tx`select pg_advisory_xact_lock(hashtext(${key}))`;
      const present = cache.has(key) ? await tx`select to_regclass(${key}) as name` : [];
      if (!present[0]?.name)
        await tx.unsafe(
          `create table if not exists ${key} partition of ${table} for values from ('${day}') to ('${next.toISOString().slice(0, 10)}')`,
        );
      cache.add(key);
    },
    async retain(days: number) {
      if (!Number.isInteger(days) || days < 1) throw new Error("retention must be a positive integer");
      const cutoff = new Date();
      cutoff.setUTCHours(0, 0, 0, 0);
      cutoff.setUTCDate(cutoff.getUTCDate() - days);
      const threshold = cutoff.toISOString().slice(0, 10).replaceAll("-", "");
      const rows: { name: string }[] =
        await sql`select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid join pg_class p on p.oid = i.inhparent where p.relnamespace = current_schema()::regnamespace and p.relname in ('spans', 'logs', 'evaluations', 'metric_points')`;
      let dropped = 0;
      for (const { name } of rows) {
        const match = /^(spans|logs|evaluations|metric_points)_p(\d{8})$/.exec(name);
        if (match && (match[2] as string) < threshold) {
          await sql.begin(async (tx) => {
            await tx`select pg_advisory_xact_lock(hashtext(${name}))`;
            const existing = await tx`select to_regclass(${name}) as name`;
            if (existing[0]?.name) {
              await tx.unsafe(`drop table if exists ${name}`);
              dropped++;
            }
          });
          cache.delete(name);
        }
      }
      return dropped;
    },
  };
}
