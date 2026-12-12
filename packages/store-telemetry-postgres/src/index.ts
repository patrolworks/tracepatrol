import type { TelemetryStore } from "@tracepatrol/kernel";
import { SQL } from "bun";
import { compareAgents } from "./compare";
import { listFacets } from "./facets";
import { queryMetrics } from "./metrics";
import { migrate } from "./migrate";
import { searchSessions } from "./search-sessions";
import { sessions } from "./sessions";
import { analyzeTools } from "./tools";
import { executionTrends } from "./trends";
import { writer } from "./write";

export { classifyPostgresTelemetry } from "./failure";
export function connectPostgresTelemetry(url: string): TelemetryStore {
  const sql = new SQL({
    url,
    connectionTimeout: 5,
    connection: { statement_timeout: "8000", lock_timeout: "5000" },
  });
  const write = writer(sql);
  return {
    ...write,
    ...sessions(sql),
    migrate: () => migrate(sql),
    searchSessions: (q) => searchSessions(sql, q),
    compareAgents: (q) => compareAgents(sql, q),
    executionTrends: (q) => executionTrends(sql, q),
    analyzeTools: (q) => analyzeTools(sql, q),
    listFacets: (q) => listFacets(sql, q),
    queryMetrics: (q) => queryMetrics(sql, q),
    async ping() {
      try {
        await sql`select 1`;
        return true;
      } catch {
        return false;
      }
    },
    close: () => sql.end(),
  };
}
