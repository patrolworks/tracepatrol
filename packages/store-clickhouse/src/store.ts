import { ClickHouseLogLevel, createClient } from "@clickhouse/client";
import { MIGRATIONS, migrate } from "./migrate";
import { type Row, toRow } from "./rows";

export interface ClickHouseStore {
  /** Applies what is missing; how many. */
  migrate(dir?: string): Promise<number>;
  /** Resolves only once the rows are on disk. Inserting them again changes nothing a read sees. */
  insert(rows: readonly Row[]): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export function connectClickHouse(options: {
  url: string;
  username: string;
  password: string;
  database: string;
}): ClickHouseStore {
  const client = createClient({
    ...options,
    // The client's own log quotes the rows of a refused insert. Errors reach the caller, who logs codes only.
    log: { level: ClickHouseLogLevel.OFF },
    clickhouse_settings: {
      async_insert: 0,
      date_time_input_format: "best_effort",
    },
  });
  return {
    migrate: (dir = MIGRATIONS) => migrate(client, dir),
    async insert(rows) {
      const tables = new Map<string, Record<string, unknown>[]>();
      for (const { table, values } of rows.map(toRow)) {
        const members = tables.get(table);
        if (members) members.push(values);
        else tables.set(table, [values]);
      }
      for (const [table, values] of tables) await client.insert({ table, values, format: "JSONEachRow" });
    },
    async ping() {
      return (await client.ping({ select: true })).success;
    },
    close: () => client.close(),
  };
}
