import type { CompareAgents, Group } from "@tracepatrol/kernel";

export type { CompareAgents, Group } from "@tracepatrol/kernel";

/**
 * Executions side by side: one `invoke_agent` span is one execution, its tools are the `execute_tool` spans under
 * it and its scores the evaluations about it. Grouping and filtering take any attribute; none is known here beyond
 * the ones of the standard that have a column.
 */
import type { ClickHouseClient } from "@clickhouse/client";
import { attrExpr, finiteOrNull } from "./attributes";
import { instant, integer, QueryError, rows, usd } from "./read";

const MAX_GROUP_BY = 3;
const MAX_GROUPS = 1000;

export async function compareAgents(
  client: ClickHouseClient,
  q: CompareAgents,
): Promise<{ groups: Group[]; truncated: boolean }> {
  if (q.groupBy.length > MAX_GROUP_BY) throw new QueryError(`groupBy takes at most ${MAX_GROUP_BY} names`);
  const params: Record<string, unknown> = {
    scopes: q.scopes,
    since: instant(q.since),
    until: instant(q.until),
  };
  const keys = q.groupBy.map((name, i) => `${attrExpr(name, `group${i}`, params)} AS g${i}`);
  const filters = Object.entries(q.filters).map(([name, wanted], i) => {
    params[`wanted${i}`] = wanted;
    return `AND ${attrExpr(name, `filter${i}`, params)} = {wanted${i}:String}`;
  });
  const groups = q.groupBy.map((_, i) => `g${i}`);
  const by = (extra: string[] = []) => {
    const list = [...groups, ...extra];
    return list.length ? `GROUP BY ${list.join(", ")}` : "";
  };
  const select = groups.map((g) => `${g}, `).join("");

  const executions = `
    executions AS (
      SELECT ${keys.map((k) => `${k}, `).join("")}
        scope, trace_id, span_id,
        attributes['gen_ai.response.id'] AS response_id,
        status = 'ERROR' OR error_type IS NOT NULL AS failed,
        usage_input, usage_output, usage_cache_read,
        usage_cache_write, usage_cache_write_1h, usage_reasoning,
        cost_usd_micros, reported_cost_usd,
        toFloat64OrNull(attributes['patrol.queue_seconds']) * 1000 AS queue_ms,
        dateDiff('millisecond', started_at, ended_at) AS duration
      FROM spans FINAL
      WHERE scope IN {scopes:Array(String)} AND operation = 'invoke_agent'
        AND started_at >= {since:DateTime64(3)} AND started_at < {until:DateTime64(3)}
        ${filters.join(" ")}
    )`;

  const [totals, scores] = await Promise.all([
    rows<
      Record<string, string | null> & {
        avg_duration: number;
        p50_duration: number | null;
        p95_duration: number;
        avg_cost: number | null;
        reported_cost: number | null;
        avg_queue: number | null;
      }
    >(
      client,
      `WITH ${executions},
       tools AS (
         SELECT scope, trace_id, parent_span_id, count() AS calls
         FROM spans FINAL
         WHERE scope IN {scopes:Array(String)} AND operation = 'execute_tool'
         GROUP BY scope, trace_id, parent_span_id
       )
       SELECT ${select}
         count() AS executions, countIf(failed) AS failures,
         sum(usage_input) AS input, sum(usage_output) AS output,
         sum(usage_cache_read) AS cache_read,
         sum(usage_cache_write) AS cache_write,
         sum(usage_cache_write_1h) AS cache_write_1h,
         sum(usage_reasoning) AS reasoning,
         sum(cost_usd_micros) AS cost, avg(cost_usd_micros) AS avg_cost,
         sumOrNull(reported_cost_usd) AS reported_cost,
         countIf((usage_input IS NOT NULL OR usage_output IS NOT NULL) AND cost_usd_micros IS NULL) AS unpriced,
         avg(duration) AS avg_duration,
         quantileExact(0.5)(duration) AS p50_duration,
         quantileExact(0.95)(duration) AS p95_duration,
         avgOrNull(queue_ms) AS avg_queue,
         sum(t.calls) AS tool_calls
       FROM executions AS x
       LEFT JOIN tools AS t
         ON t.scope = x.scope AND t.trace_id = x.trace_id AND t.parent_span_id = x.span_id
       ${by()}
       HAVING count() > 0
       ORDER BY executions DESC${groups.map((g) => `, ${g}`).join("")}
       LIMIT ${MAX_GROUPS + 1}`,
      params,
    ),
    rows<Record<string, string | null> & { avg: number | null; count: string }>(
      client,
      `WITH ${executions},
       responses AS (
         SELECT scope, response_id, any(trace_id) AS trace_id, any(span_id) AS span_id
         FROM executions WHERE response_id != '' GROUP BY scope, response_id
       ),
       targets AS (
         SELECT e.scope AS scope, e.name AS name, e.score AS score,
           coalesce(e.trace_id, nullIf(r.trace_id, '')) AS trace_id,
           coalesce(e.span_id, nullIf(r.span_id, '')) AS span_id
         FROM (SELECT * FROM evaluations FINAL WHERE scope IN {scopes:Array(String)}) AS e
         LEFT JOIN responses AS r ON r.scope = e.scope AND r.response_id = e.response_id
         WHERE e.score IS NOT NULL
       )
       SELECT ${select} name, avg(score) AS avg, count() AS count
       FROM executions AS x
       INNER JOIN targets AS t
         ON t.scope = x.scope AND t.trace_id = x.trace_id AND t.span_id = x.span_id
       ${by(["name"])}
       ORDER BY name`,
      params,
    ),
  ]);

  const keyOf = (row: Record<string, unknown>) => JSON.stringify(groups.map((g) => row[g] ?? null));
  return {
    truncated: totals.length > MAX_GROUPS,
    groups: totals.slice(0, MAX_GROUPS).map((row) => ({
      key: Object.fromEntries(q.groupBy.map((name, i) => [name, row[`g${i}`] ?? null])),
      executions: Number(row.executions),
      failures: Number(row.failures),
      inputTokens: integer(row.input ?? null),
      outputTokens: integer(row.output ?? null),
      cacheReadTokens: integer(row.cache_read ?? null),
      cacheWriteTokens: integer(row.cache_write ?? null),
      cacheWrite1hTokens: integer(row.cache_write_1h ?? null),
      reasoningTokens: integer(row.reasoning ?? null),
      costUsd: usd(row.cost ?? null),
      avgCostUsd: usd(row.avg_cost),
      reportedCostUsd: finiteOrNull(row.reported_cost),
      unpriced: Number(row.unpriced),
      avgDurationMs: Number(row.avg_duration),
      p50DurationMs: finiteOrNull(row.p50_duration),
      p95DurationMs: Number(row.p95_duration),
      avgQueueMs: finiteOrNull(row.avg_queue),
      toolCalls: Number(row.tool_calls ?? 0),
      scores: scores
        .filter((score) => keyOf(score) === keyOf(row))
        .map((score) => ({
          name: score.name as string,
          avg: score.avg,
          count: Number(score.count),
        })),
    })),
  };
}
