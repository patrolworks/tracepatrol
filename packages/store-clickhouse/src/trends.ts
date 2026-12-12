import type { ExecutionTrends, TrendSeries } from "@tracepatrol/kernel";

export type {
  ExecutionTrends,
  TrendPoint,
  TrendSeries,
} from "@tracepatrol/kernel";

/**
 * Time-series execution trends over `invoke_agent` spans, optionally joined with a chosen evaluation metric.
 */
import type { ClickHouseClient } from "@clickhouse/client";
import { attrExpr, finiteOrNull } from "./attributes";
import { date, instant, integer, QueryError, rows, usd } from "./read";

const MAX_GROUP_BY = 2;
const MAX_POINTS = 2000;

export async function executionTrends(
  client: ClickHouseClient,
  q: ExecutionTrends,
): Promise<{
  interval: number;
  series: TrendSeries[];
  truncated: boolean;
}> {
  if (q.groupBy.length > MAX_GROUP_BY) throw new QueryError(`groupBy takes at most ${MAX_GROUP_BY} names`);
  const params: Record<string, unknown> = {
    scopes: q.scopes,
    since: instant(q.since),
    until: instant(q.until),
    interval: q.interval,
    ...(q.scoreName ? { scoreName: q.scoreName } : {}),
  };
  const keys = q.groupBy.map((name, i) => `${attrExpr(name, `group${i}`, params)} AS g${i}`);
  const filters = Object.entries(q.filters).map(([name, wanted], i) => {
    params[`wanted${i}`] = wanted;
    return `AND ${attrExpr(name, `filter${i}`, params)} = {wanted${i}:String}`;
  });
  const groups = q.groupBy.map((_, i) => `g${i}`);
  const groupExpr = groups.length ? `, ${groups.join(", ")}` : "";
  const selectGroups = groups.map((g) => `${g}, `).join("");

  const executions = `
    executions AS (
      SELECT
        toStartOfInterval(started_at, toIntervalSecond({interval:UInt32})) AS bucket,
        ${keys.map((k) => `${k}, `).join("")}
        scope, trace_id, span_id,
        attributes['gen_ai.response.id'] AS response_id,
        status = 'ERROR' OR error_type IS NOT NULL AS failed,
        usage_input, usage_output, usage_cache_read, usage_cache_write, usage_reasoning,
        cost_usd_micros,
        dateDiff('millisecond', started_at, ended_at) AS duration
      FROM spans FINAL
      WHERE scope IN {scopes:Array(String)} AND operation = 'invoke_agent'
        AND started_at >= {since:DateTime64(3)} AND started_at < {until:DateTime64(3)}
        ${filters.join(" ")}
    )`;

  type RawBucket = Record<string, string | null> & {
    bucket: string;
    executions: string;
    failures: string;
    input: string | null;
    output: string | null;
    cache_read: string | null;
    cache_write: string | null;
    reasoning: string | null;
    cost: string | null;
    unpriced: string;
    avg_duration: number;
    p95_duration: number;
  };
  type RawScore = Record<string, string | null> & {
    bucket: string;
    avg: number | null;
    count: string;
  };

  const [buckets, scores] = await Promise.all([
    rows<RawBucket>(
      client,
      `WITH ${executions}
       SELECT bucket, ${selectGroups}
         count() AS executions,
         countIf(failed) AS failures,
         sum(usage_input) AS input,
         sum(usage_output) AS output,
         sum(usage_cache_read) AS cache_read,
         sum(usage_cache_write) AS cache_write,
         sum(usage_reasoning) AS reasoning,
         sum(cost_usd_micros) AS cost,
         countIf((usage_input IS NOT NULL OR usage_output IS NOT NULL) AND cost_usd_micros IS NULL) AS unpriced,
         avg(duration) AS avg_duration,
         quantileExact(0.95)(duration) AS p95_duration
       FROM executions
       GROUP BY bucket${groupExpr}
       ORDER BY bucket ASC${groupExpr}
       LIMIT ${MAX_POINTS + 1}`,
      params,
    ),
    q.scoreName
      ? rows<RawScore>(
          client,
          `WITH ${executions},
           responses AS (
             SELECT scope, response_id, any(trace_id) AS trace_id, any(span_id) AS span_id
             FROM executions WHERE response_id != '' GROUP BY scope, response_id
           ),
           targets AS (
             SELECT e.scope AS scope, e.score AS score,
               coalesce(e.trace_id, nullIf(r.trace_id, '')) AS trace_id,
               coalesce(e.span_id, nullIf(r.span_id, '')) AS span_id
             FROM (
               SELECT * FROM evaluations FINAL
               WHERE scope IN {scopes:Array(String)} AND name = {scoreName:String} AND score IS NOT NULL
             ) AS e
             LEFT JOIN responses AS r ON r.scope = e.scope AND r.response_id = e.response_id
           )
           SELECT x.bucket AS bucket, ${groups.map((g) => `x.${g} AS ${g}, `).join("")}
             avg(t.score) AS avg, count() AS count
           FROM executions AS x
           INNER JOIN targets AS t
             ON t.scope = x.scope AND t.trace_id = x.trace_id AND t.span_id = x.span_id
           GROUP BY x.bucket${groups.map((g) => `, x.${g}`).join("")}
           ORDER BY x.bucket ASC`,
          params,
        )
      : Promise.resolve([] as RawScore[]),
  ]);

  const truncated = buckets.length > MAX_POINTS;
  const page = buckets.slice(0, MAX_POINTS);
  const seriesKey = (row: Record<string, unknown>) => JSON.stringify(groups.map((g) => row[g] ?? null));
  const pointKey = (row: Record<string, unknown>) => JSON.stringify([row.bucket, ...groups.map((g) => row[g] ?? null)]);

  const scoreByBucket = new Map(scores.map((s) => [pointKey(s), { avg: finiteOrNull(s.avg), count: Number(s.count) }]));

  const grouped = new Map<string, TrendSeries>();
  for (const row of page) {
    const sk = seriesKey(row);
    let target = grouped.get(sk);
    if (!target) {
      target = {
        key: Object.fromEntries(q.groupBy.map((name, i) => [name, row[`g${i}`] ?? null])),
        points: [],
      };
      grouped.set(sk, target);
    }
    const sc = scoreByBucket.get(pointKey(row));
    target.points.push({
      time: date(row.bucket),
      executions: Number(row.executions),
      failures: Number(row.failures),
      inputTokens: integer(row.input ?? null),
      outputTokens: integer(row.output ?? null),
      cacheReadTokens: integer(row.cache_read ?? null),
      cacheWriteTokens: integer(row.cache_write ?? null),
      reasoningTokens: integer(row.reasoning ?? null),
      costUsd: usd(row.cost ?? null),
      unpriced: Number(row.unpriced),
      avgDurationMs: Number(row.avg_duration),
      p95DurationMs: Number(row.p95_duration),
      avgScore: sc?.avg ?? null,
      scoreCount: sc?.count ?? 0,
    });
  }

  return {
    interval: q.interval,
    series: [...grouped.values()],
    truncated,
  };
}
