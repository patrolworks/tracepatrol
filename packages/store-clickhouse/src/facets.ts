import type { Facets, ListFacets } from "@tracepatrol/kernel";

export type { Facets, ListFacets } from "@tracepatrol/kernel";

/**
 * Facet discovery across spans, evaluations and metric points within authorized scopes and time window.
 */
import type { ClickHouseClient } from "@clickhouse/client";
import { instant, rows } from "./read";

const LIMIT = 200;
const unique = (expr: string) =>
  `arraySlice(arraySort(arrayFilter(x -> x != '', groupUniqArray(${expr}))), 1, ${LIMIT})`;

export async function listFacets(client: ClickHouseClient, q: ListFacets): Promise<Facets> {
  const params = {
    scopes: q.scopes,
    since: instant(q.since),
    until: instant(q.until),
  };
  const spanWindow =
    "scope IN {scopes:Array(String)} AND started_at >= {since:DateTime64(3)} AND started_at < {until:DateTime64(3)}";

  const [agentRows, toolRows, evalRows, metricRows] = await Promise.all([
    rows<Omit<Facets, "toolNames" | "evaluationNames" | "metricNames">>(
      client,
      `SELECT
         ${unique("attributes['patrol.harness']")} AS harnesses,
         ${unique("coalesce(provider_name, '')")} AS providers,
         ${unique("coalesce(response_model, request_model, '')")} AS models,
         ${unique("attributes['patrol.stage']")} AS stages,
         ${unique("coalesce(agent_name, '')")} AS agents,
         ${unique("attributes['patrol.effort']")} AS efforts,
         ${unique("attributes['patrol.memory']")} AS memoryStates,
         ${unique("attributes['patrol.ci.state']")} AS ciStates,
         ${unique("attributes['patrol.config_hash']")} AS configHashes,
         ${unique("attributes['patrol.profile.sha256']")} AS profileHashes,
         ${unique("coalesce(error_type, '')")} AS errorTypes,
         ${unique("service_name")} AS services
       FROM spans FINAL
       WHERE ${spanWindow} AND operation = 'invoke_agent'`,
      params,
    ),
    rows<{ names: string[] }>(
      client,
      `SELECT ${unique("attributes['gen_ai.tool.name']")} AS names
       FROM spans FINAL
       WHERE ${spanWindow} AND operation = 'execute_tool'`,
      params,
    ),
    rows<{ names: string[] }>(
      client,
      `SELECT ${unique("name")} AS names
       FROM evaluations FINAL
       WHERE scope IN {scopes:Array(String)}
         AND time >= {since:DateTime64(3)} AND time < {until:DateTime64(3)}`,
      params,
    ),
    rows<{ names: string[] }>(
      client,
      `SELECT ${unique("name")} AS names
       FROM metric_points FINAL
       WHERE scope IN {scopes:Array(String)}
         AND time >= {since:DateTime64(3)} AND time < {until:DateTime64(3)}`,
      params,
    ),
  ]);

  const a = agentRows[0];
  return {
    harnesses: a?.harnesses ?? [],
    providers: a?.providers ?? [],
    models: a?.models ?? [],
    stages: a?.stages ?? [],
    agents: a?.agents ?? [],
    efforts: a?.efforts ?? [],
    memoryStates: a?.memoryStates ?? [],
    ciStates: a?.ciStates ?? [],
    configHashes: a?.configHashes ?? [],
    profileHashes: a?.profileHashes ?? [],
    errorTypes: a?.errorTypes ?? [],
    services: a?.services ?? [],
    toolNames: toolRows[0]?.names ?? [],
    evaluationNames: evalRows[0]?.names ?? [],
    metricNames: metricRows[0]?.names ?? [],
  };
}
