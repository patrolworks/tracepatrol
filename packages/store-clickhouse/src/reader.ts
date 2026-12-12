import type { TelemetryStore } from "@tracepatrol/kernel";
import { type CompareAgents, compareAgents } from "./compare";
import { type ListFacets, listFacets } from "./facets";
import { type QueryMetrics, queryMetrics } from "./metrics";
import { type ClickHouseOptions, readClient } from "./read";
import { type SearchSessions, searchSessions } from "./search-sessions";
import { type GetSession, getSession, type ListSessions, listSessions } from "./sessions";
import { connectClickHouse } from "./store";
import { type AnalyzeTools, analyzeTools } from "./tools";
import { type ExecutionTrends, executionTrends } from "./trends";

export function reader(options: ClickHouseOptions) {
  const client = readClient(options);
  return {
    listSessions: (query: ListSessions) => listSessions(client, query),
    searchSessions: (query: SearchSessions) => searchSessions(client, query),
    getSession: (query: GetSession) => getSession(client, query),
    compareAgents: (query: CompareAgents) => compareAgents(client, query),
    executionTrends: (query: ExecutionTrends) => executionTrends(client, query),
    analyzeTools: (query: AnalyzeTools) => analyzeTools(client, query),
    listFacets: (query: ListFacets) => listFacets(client, query),
    queryMetrics: (query: QueryMetrics) => queryMetrics(client, query),
    async ping() {
      return (await client.ping({ select: true })).success;
    },
    close: () => client.close(),
  };
}

export type Reader = ReturnType<typeof reader>;

/** The time column each table expires by. */
const EXPIRES_BY: Record<string, string> = {
  spans: "started_at",
  logs: "time",
  evaluations: "time",
  metric_points: "time",
};

export function connectClickHouseTelemetry(options: ClickHouseOptions): TelemetryStore {
  const writer = connectClickHouse(options);
  const reads = reader(options);
  // Only for the retention: a client of its own avoids mixing a DDL session with the reads and the writes.
  const ttl = readClient(options);
  return {
    ...reads,
    migrate: () => writer.migrate(),
    insert: (rows) => {
      return writer.insert(
        rows.map(({ acceptedAt, record }) => {
          if (record.kind === "memory") throw new Error("memory is not telemetry");
          return { acceptedAt, record };
        }),
      );
    },
    /** ClickHouse expires by itself, so nothing is dropped here; a new window is applied when it differs. */
    async retain(days) {
      if (!Number.isInteger(days) || days < 1) throw new Error("retention must be a positive integer");
      const result = await ttl.query({
        query: `select name, engine_full from system.tables where database = currentDatabase() and name in (${Object.keys(
          EXPIRES_BY,
        )
          .map((t) => `'${t}'`)
          .join(", ")})`,
        format: "JSONEachRow",
      });
      const current = new Map(
        (await result.json<{ name: string; engine_full: string }>()).map((row) => [
          row.name,
          Number(/toIntervalDay\((\d+)\)/.exec(row.engine_full)?.[1]),
        ]),
      );
      for (const [table, column] of Object.entries(EXPIRES_BY)) {
        if (current.get(table) === days) continue;
        await ttl.command({
          query: `ALTER TABLE ${table} MODIFY TTL toDateTime(${column}) + INTERVAL ${days} DAY`,
        });
      }
      return 0;
    },
    async close() {
      await Promise.all([writer.close(), reads.close(), ttl.close()]);
    },
  };
}
