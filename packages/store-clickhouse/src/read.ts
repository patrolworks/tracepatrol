import { QueryError } from "@tracepatrol/kernel";

export { QueryError } from "@tracepatrol/kernel";

/**
 * What every read shares. Every table is read with `FINAL`, so a record sent twice counts once; every value goes as
 * a query parameter; every query has a time limit.
 */
import { type ClickHouseClient, ClickHouseLogLevel, createClient } from "@clickhouse/client";

export type ClickHouseOptions = {
  url: string;
  username: string;
  password: string;
  database: string;
};

export function readClient(options: ClickHouseOptions): ClickHouseClient {
  return createClient({
    ...options,
    log: { level: ClickHouseLogLevel.OFF },
    clickhouse_settings: {
      max_execution_time: 8,
      output_format_json_quote_64bit_integers: 1,
    },
  });
}

export async function rows<T>(client: ClickHouseClient, query: string, params: Record<string, unknown>): Promise<T[]> {
  const result = await client.query({
    query,
    query_params: params,
    format: "JSONEachRow",
  });
  return result.json<T>();
}

/** A 64-bit integer is a number while it is exact, and its digits beyond. */
export type Integer = number | string | null;

export const integer = (raw: string | number | null): Integer =>
  raw === null || !Number.isSafeInteger(Number(raw)) ? raw : Number(raw);

export const usd = (micros: string | number | null): number | null =>
  micros === null ? null : Number(micros) / 1_000_000;

/** A `DateTime64` column, which is in UTC. */
export const date = (raw: string): Date => new Date(`${raw.replace(" ", "T")}Z`);

/** A `DateTime64` parameter. */
export const instant = (value: Date): string => value.toISOString().replace("T", " ").replace("Z", "");

export const encodeCursor = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export function decodeCursor<T>(raw: string | undefined, valid: (value: unknown) => value is T): T | null {
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString());
    if (valid(value)) return value;
  } catch {}
  throw new QueryError("invalid cursor");
}
