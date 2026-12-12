import type { CrossSessionSummary, SearchSessions } from "@tracepatrol/kernel";

export type { CrossSessionSummary, SearchSessions } from "@tracepatrol/kernel";

/**
 * Cross-scope session search with attribute filtering, substring query on session/issue and keyset pagination.
 */
import type { ClickHouseClient } from "@clickhouse/client";
import { attrExpr } from "./attributes";
import { date, decodeCursor, encodeCursor, instant, integer, rows, usd } from "./read";

const isPosition = (v: unknown): v is [string, string, string] =>
  Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "string");

export async function searchSessions(
  client: ClickHouseClient,
  q: SearchSessions,
): Promise<{ sessions: CrossSessionSummary[]; nextCursor: string | null }> {
  const position = decodeCursor(q.cursor, isPosition);
  const params: Record<string, unknown> = {
    scopes: q.scopes,
    limit: q.limit + 1,
    ...(q.since ? { since: instant(q.since) } : {}),
    ...(q.until ? { until: instant(q.until) } : {}),
    ...(q.query ? { query: q.query } : {}),
    ...(position ? { at: position[0], afterScope: position[1], afterSession: position[2] } : {}),
  };

  const filterEntries = Object.entries(q.filters);
  const filterSql = filterEntries.map(([name, wanted], i) => {
    params[`wanted${i}`] = wanted;
    return `AND ${attrExpr(name, `filter${i}`, params)} = {wanted${i}:String}`;
  });
  const matchedCte = filterSql.length
    ? `matched AS (
         SELECT DISTINCT scope, session_id
         FROM spans FINAL
         WHERE scope IN {scopes:Array(String)}
           ${q.since ? "AND started_at >= {since:DateTime64(3)}" : ""}
           ${q.until ? "AND started_at < {until:DateTime64(3)}" : ""}
           ${filterSql.join(" ")}
       ),`
    : "";
  const matchJoin = filterSql.length ? "INNER JOIN matched USING (scope, session_id)" : "";

  const having = [
    q.since ? "last_at >= {since:DateTime64(3)}" : null,
    q.until ? "first_at < {until:DateTime64(3)}" : null,
    q.hasError === undefined ? null : q.hasError ? "errors > 0" : "errors = 0",
    q.query
      ? "(positionCaseInsensitive(session_id, {query:String}) > 0 OR coalesce(positionCaseInsensitive(issue, {query:String}), 0) > 0)"
      : null,
    position ? "(last_at, scope, session_id) < ({at:DateTime64(3)}, {afterScope:String}, {afterSession:String})" : null,
  ].filter(Boolean);

  const found = await rows<{
    scope: string;
    session_id: string;
    issue: string | null;
    first_at: string;
    last_at: string;
    services: string[];
    harnesses: string[];
    models: string[];
    stages: string[];
    total: string;
    executions: string;
    errors: string;
    input: string | null;
    output: string | null;
    cache_read: string | null;
    cost: string | null;
    unpriced: string;
  }>(
    client,
    `WITH ${matchedCte}
     base AS (
       SELECT scope, session_id,
         anyIf(nullIf(attributes['patrol.issue'], ''), mapContains(attributes, 'patrol.issue')) AS issue,
         min(started_at) AS first_at, max(ended_at) AS last_at,
         arraySort(groupUniqArray(service_name)) AS services,
         arraySort(arrayFilter(x -> x != '', groupUniqArray(attributes['patrol.harness']))) AS harnesses,
         arraySort(arrayFilter(x -> x != '', groupUniqArray(coalesce(response_model, request_model, '')))) AS models,
         arraySort(arrayFilter(x -> x != '', groupUniqArray(attributes['patrol.stage']))) AS stages,
         count() AS total,
         countIf(operation = 'invoke_agent') AS executions,
         countIf(status = 'ERROR' OR error_type IS NOT NULL) AS errors,
         sum(usage_input) AS input, sum(usage_output) AS output,
         sum(usage_cache_read) AS cache_read,
         sum(cost_usd_micros) AS cost,
         countIf((usage_input IS NOT NULL OR usage_output IS NOT NULL) AND cost_usd_micros IS NULL) AS unpriced
       FROM spans FINAL
       ${matchJoin}
       WHERE scope IN {scopes:Array(String)}
       GROUP BY scope, session_id
       ${having.length ? `HAVING ${having.join(" AND ")}` : ""}
       ORDER BY last_at DESC, scope DESC, session_id DESC
       LIMIT {limit:UInt32}
     )
     SELECT * FROM base`,
    params,
  );

  const page = found.slice(0, q.limit);
  const pageIds = [...new Set(page.map((row) => row.session_id))];
  const pageScopes = [...new Set(page.map((row) => row.scope))];
  const scores = page.length
    ? await rows<{
        scope: string;
        owner: string;
        name: string;
        avg: number | null;
        count: string;
      }>(
        client,
        `WITH members AS (
           SELECT scope, trace_id, span_id, session_id, started_at, attributes['gen_ai.response.id'] AS response_id
           FROM spans FINAL
           WHERE scope IN {pageScopes:Array(String)} AND trace_id IN (
             SELECT trace_id FROM spans FINAL
             WHERE scope IN {pageScopes:Array(String)} AND session_id IN {ids:Array(String)}
           )
         ),
         traces AS (
           SELECT scope, trace_id, argMin(session_id, (started_at, span_id)) AS first_session
           FROM members GROUP BY scope, trace_id
         ),
         responses AS (
           SELECT scope, response_id, argMin(session_id, (started_at, span_id)) AS first_session
           FROM members WHERE response_id != '' GROUP BY scope, response_id
         )
         SELECT e.scope AS scope,
           coalesce(e.session_id, nullIf(m.session_id, ''), nullIf(t.first_session, ''), nullIf(r.first_session, '')) AS owner,
           e.name AS name, avg(e.score) AS avg, count() AS count
         FROM (SELECT * FROM evaluations FINAL WHERE scope IN {pageScopes:Array(String)} AND score IS NOT NULL) AS e
         LEFT JOIN members AS m ON m.scope = e.scope AND m.trace_id = e.trace_id AND m.span_id = e.span_id
         LEFT JOIN traces AS t ON t.scope = e.scope AND t.trace_id = e.trace_id
         LEFT JOIN responses AS r ON r.scope = e.scope AND r.response_id = e.response_id
         WHERE owner IN {ids:Array(String)}
         GROUP BY e.scope, owner, e.name
         ORDER BY e.scope, owner, e.name`,
        { pageScopes, ids: pageIds },
      )
    : [];

  const last = page.at(-1);
  return {
    sessions: page.map((row) => ({
      scope: row.scope,
      sessionId: row.session_id,
      issue: row.issue || null,
      startedAt: date(row.first_at),
      endedAt: date(row.last_at),
      services: row.services,
      harnesses: row.harnesses,
      models: row.models,
      stages: row.stages,
      spans: Number(row.total),
      executions: Number(row.executions),
      errors: Number(row.errors),
      inputTokens: integer(row.input),
      outputTokens: integer(row.output),
      cacheReadTokens: integer(row.cache_read),
      costUsd: usd(row.cost),
      unpriced: Number(row.unpriced),
      scores: scores
        .filter((s) => s.scope === row.scope && s.owner === row.session_id)
        .map(({ name, avg, count }) => ({ name, avg, count: Number(count) })),
    })),
    nextCursor: found.length > q.limit && last ? encodeCursor([last.last_at, last.scope, last.session_id]) : null,
  };
}
