import type { AnalyzeTools, ToolGroup } from "@tracepatrol/kernel";

export type { AnalyzeTools, ToolGroup } from "@tracepatrol/kernel";

/**
 * Tool execution analytics over `execute_tool` spans joined with their parent `invoke_agent` spans.
 */
import type { ClickHouseClient } from "@clickhouse/client";
import { toolAttrExpr } from "./attributes";
import { instant, QueryError, rows } from "./read";

const MAX_GROUP_BY = 2;
const MAX_GROUPS = 500;

export async function analyzeTools(
  client: ClickHouseClient,
  q: AnalyzeTools,
): Promise<{ groups: ToolGroup[]; truncated: boolean }> {
  const groupBy = q.groupBy.length ? q.groupBy : ["gen_ai.tool.name"];
  if (groupBy.length > MAX_GROUP_BY) throw new QueryError(`groupBy takes at most ${MAX_GROUP_BY} names`);

  const params: Record<string, unknown> = {
    scopes: q.scopes,
    since: instant(q.since),
    until: instant(q.until),
  };
  const keys = groupBy.map((name, i) => `${toolAttrExpr(name, `group${i}`, params)} AS g${i}`);
  const filters = Object.entries(q.filters).map(([name, wanted], i) => {
    params[`wanted${i}`] = wanted;
    return `AND ${toolAttrExpr(name, `filter${i}`, params)} = {wanted${i}:String}`;
  });
  const groups = groupBy.map((_, i) => `g${i}`);
  const by = groups.length ? `GROUP BY ${groups.join(", ")}` : "";
  const select = keys.length ? `${keys.join(", ")}, ` : "";

  type RawTool = Record<string, string | null> & {
    calls: string;
    errors: string;
    executions: string;
    avg_duration: number;
    p50_duration: number;
    p95_duration: number;
    total_duration: string;
  };

  const found = await rows<RawTool>(
    client,
    `WITH parents AS (
       SELECT scope, trace_id, span_id,
         agent_name, provider_name, request_model, response_model,
         service_name, environment, attributes, resource_attributes
       FROM spans FINAL
       WHERE scope IN {scopes:Array(String)} AND operation = 'invoke_agent'
         AND ended_at >= {since:DateTime64(3)} AND started_at < {until:DateTime64(3)}
     ),
     tool_spans AS (
       SELECT scope, trace_id, parent_span_id,
         agent_name, provider_name, request_model, response_model,
         service_name, environment, status, error_type, started_at, ended_at,
         attributes, resource_attributes
       FROM spans FINAL
       WHERE scope IN {scopes:Array(String)} AND operation = 'execute_tool'
         AND started_at >= {since:DateTime64(3)} AND started_at < {until:DateTime64(3)}
     )
     SELECT ${select}
       count() AS calls,
       countIf(t.status = 'ERROR' OR t.error_type IS NOT NULL) AS errors,
       uniqExactIf((t.scope, t.trace_id, coalesce(t.parent_span_id, '')), t.parent_span_id IS NOT NULL) AS executions,
       avg(dateDiff('millisecond', t.started_at, t.ended_at)) AS avg_duration,
       quantileExact(0.5)(dateDiff('millisecond', t.started_at, t.ended_at)) AS p50_duration,
       quantileExact(0.95)(dateDiff('millisecond', t.started_at, t.ended_at)) AS p95_duration,
       sum(dateDiff('millisecond', t.started_at, t.ended_at)) AS total_duration
     FROM tool_spans AS t
     LEFT JOIN parents AS p
       ON p.scope = t.scope AND p.trace_id = t.trace_id AND p.span_id = t.parent_span_id
     WHERE 1 ${filters.join(" ")}
     ${by}
     HAVING count() > 0
     ORDER BY calls DESC${groups.map((g) => `, ${g}`).join("")}
     LIMIT ${MAX_GROUPS + 1}`,
    params,
  );

  return {
    truncated: found.length > MAX_GROUPS,
    groups: found.slice(0, MAX_GROUPS).map((row) => ({
      key: Object.fromEntries(groupBy.map((name, i) => [name, row[`g${i}`] ?? null])),
      calls: Number(row.calls),
      errors: Number(row.errors),
      executions: Number(row.executions),
      avgDurationMs: Number(row.avg_duration),
      p50DurationMs: Number(row.p50_duration),
      p95DurationMs: Number(row.p95_duration),
      totalDurationMs: Number(row.total_duration),
    })),
  };
}
