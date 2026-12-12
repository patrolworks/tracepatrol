import type { TelemetryRow } from "@tracepatrol/kernel";
import type { SQL } from "bun";
import { partitions, TABLES, type Table } from "./partitions";
import { toRow } from "./rows";

const KEYS: Record<Table, string[]> = {
  spans: ["scope", "trace_id", "span_id", "started_at"],
  logs: ["scope", "id", "time"],
  evaluations: ["scope", "id", "time"],
  metric_points: ["scope", "name", "service_name", "series_id", "time", "time_ns"],
};
const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

export function writer(sql: SQL) {
  const days = partitions(sql);
  return {
    retain: days.retain,
    async insert(rows: readonly TelemetryRow[]) {
      for (const row of rows) {
        if (row.record.kind === "memory") throw new Error("memory is not telemetry");
        const encoded = toRow({
          acceptedAt: row.acceptedAt,
          record: row.record,
        });
        if (!TABLES.includes(encoded.table as Table)) throw new Error("unknown telemetry table");
        const table = encoded.table as Table;
        const at =
          row.record.kind === "span"
            ? row.record.span.startedAt
            : row.record.kind === "metric"
              ? new Date(Number(row.record.point.timeUnixNano / 1_000_000n))
              : row.record.kind === "log"
                ? row.record.log.time
                : row.record.evaluation.time;
        const values = {
          ...encoded.values,
          ...(row.record.kind === "metric" ? { time_ns: row.record.point.timeUnixNano.toString() } : {}),
          data: JSON.parse(json(row.record)),
        };
        const columns = Object.keys(values);
        const updates = columns
          .filter((column) => !KEYS[table].includes(column))
          .map((column) => `${column} = excluded.${column}`)
          .join(", ");
        await sql.begin(async (tx) => {
          await days.ensure(tx, table, at);
          const identityKeys =
            table === "metric_points"
              ? KEYS[table]
              : KEYS[table].filter((key) => key !== "time" && key !== "started_at");
          const identity = JSON.stringify([table, ...identityKeys.map((key) => encoded.values[key])]);
          await tx`select pg_advisory_xact_lock(hashtextextended(${identity}, 0))`;
          const predicate = identityKeys.map((key, i) => `${key} = $${i + 1}`).join(" and ");
          const identityValues = identityKeys.map((key) => encoded.values[key]);
          const existing: { accepted_at: Date }[] = await tx.unsafe(
            `select accepted_at from ${table} where ${predicate} order by accepted_at desc limit 1`,
            identityValues,
          );
          if (existing[0] && existing[0].accepted_at >= row.acceptedAt) return;
          if (existing.length) await tx.unsafe(`delete from ${table} where ${predicate}`, identityValues);
          await tx.unsafe(
            `insert into ${table} (${columns.join(", ")}) select ${columns.join(", ")} from jsonb_populate_record(null::${table}, $1::text::jsonb) on conflict (${KEYS[table].join(", ")}) do update set ${updates} where excluded.accepted_at > ${table}.accepted_at`,
            [json(values)],
          );
        });
      }
    },
  };
}
