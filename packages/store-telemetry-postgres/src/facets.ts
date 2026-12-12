import type { Facets, ListFacets, MetricPoint } from "@tracepatrol/kernel";
import type { SQL } from "bun";
import { keyOf, records } from "./read";

export async function listFacets(sql: SQL, q: ListFacets): Promise<Facets> {
  const data = await records(sql, q.scopes);
  const spans = data.spans.filter((s) => s.startedAt >= q.since && s.startedAt < q.until);
  const selected = JSON.stringify(q.scopes);
  const metrics = await sql<
    { data: { point: MetricPoint } }[]
  >`select data from metric_points where scope in (select jsonb_array_elements_text(${selected}::text::jsonb)) and time >= ${q.since} and time < ${q.until}`;
  const unique = (values: (string | null | undefined)[]) =>
    [...new Set(values.filter((v): v is string => !!v))].sort().slice(0, 200);
  const attr = (name: string) => unique(spans.map((s) => keyOf(s, name)));
  return {
    harnesses: attr("patrol.harness"),
    providers: unique(spans.map((s) => s.providerName)),
    models: unique(spans.map((s) => s.responseModel ?? s.requestModel)),
    stages: attr("patrol.stage"),
    agents: unique(spans.map((s) => s.agentName)),
    efforts: attr("patrol.effort"),
    memoryStates: attr("patrol.memory"),
    ciStates: attr("patrol.ci.state"),
    configHashes: attr("patrol.config_hash"),
    profileHashes: attr("patrol.profile.sha256"),
    errorTypes: unique(spans.map((s) => s.errorType)),
    evaluationNames: unique(data.evaluations.filter((e) => e.time >= q.since && e.time < q.until).map((e) => e.name)),
    toolNames: unique(spans.filter((s) => s.operation === "execute_tool").map((s) => keyOf(s, "gen_ai.tool.name"))),
    metricNames: unique(metrics.map((m) => m.data.point.name)),
    services: unique(spans.map((s) => s.serviceName)),
  };
}
