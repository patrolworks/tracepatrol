import type { GetSession, ListSessions, Session, SessionSpan, SessionSummary } from "@tracepatrol/kernel";

export type {
  GetSession,
  ListSessions,
  Score,
  Session,
  SessionEvaluation,
  SessionLog,
  SessionSpan,
  SessionSummary,
} from "@tracepatrol/kernel";

/**
 * Sessions are queries over the spans. A log or an evaluation belongs to a session by its own session id, or else
 * by the span it points at, or else by its trace; the link is made here, at read.
 */
import type { ClickHouseClient } from "@clickhouse/client";
import { date, decodeCursor, encodeCursor, instant, integer, rows, usd } from "./read";

const isPosition = (v: unknown): v is [string, string] =>
  Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "string");

/**
 * Every span of every trace the sessions asked for appear in, whatever its own session: a link is settled over the
 * whole trace first, and only then filtered. What names a trace alone goes to the session that began it.
 */
const FIRST = "(started_at, span_id)";
const LINKS = `
  members AS (
    SELECT trace_id, span_id, session_id, started_at, attributes['gen_ai.response.id'] AS response_id
    FROM spans FINAL
    WHERE scope = {scope:String} AND trace_id IN (
      SELECT trace_id FROM spans FINAL
      WHERE scope = {scope:String} AND session_id IN {ids:Array(String)})
  ),
  traces AS (
    SELECT trace_id, argMin(session_id, ${FIRST}) AS first_session FROM members GROUP BY trace_id
  ),
  responses AS (
    SELECT response_id, argMin(session_id, ${FIRST}) AS first_session, argMin(span_id, ${FIRST}) AS first_span
    FROM members WHERE response_id != '' GROUP BY response_id
  )`;

/** The evaluations of those sessions, each with its session and the span it is about. */
const EVALUATIONS = `
  SELECT e.id AS id, e.name AS name, e.score AS score, e.label AS label, e.explanation AS explanation,
    e.time AS time, e.trace_id AS trace_id, e.response_id AS response_id,
    coalesce(e.span_id, nullIf(r.first_span, '')) AS span_id,
    coalesce(e.session_id, nullIf(m.session_id, ''), nullIf(t.first_session, ''), nullIf(r.first_session, '')) AS owner
  FROM (SELECT * FROM evaluations FINAL WHERE scope = {scope:String}) AS e
  LEFT JOIN members AS m ON m.trace_id = e.trace_id AND m.span_id = e.span_id
  LEFT JOIN traces AS t ON t.trace_id = e.trace_id
  LEFT JOIN responses AS r ON r.response_id = e.response_id
  WHERE owner IN {ids:Array(String)}`;

export async function listSessions(
  client: ClickHouseClient,
  q: ListSessions,
): Promise<{ sessions: SessionSummary[]; nextCursor: string | null }> {
  const position = decodeCursor(q.cursor, isPosition);
  const having = [
    q.since ? "last_at >= {since:DateTime64(3)}" : null,
    q.until ? "first_at < {until:DateTime64(3)}" : null,
    q.service ? "has(services, {service:String})" : null,
    q.hasError === undefined ? null : q.hasError ? "errors > 0" : "errors = 0",
    position ? "(last_at, session_id) < ({at:DateTime64(3)}, {after:String})" : null,
  ].filter(Boolean);
  const found = await rows<{
    session_id: string;
    first_at: string;
    last_at: string;
    services: string[];
    total: string;
    errors: string;
    input: string | null;
    output: string | null;
    cost: string | null;
    unpriced: string;
  }>(
    client,
    `SELECT session_id,
       min(started_at) AS first_at, max(ended_at) AS last_at,
       arraySort(groupUniqArray(service_name)) AS services,
       count() AS total,
       countIf(status = 'ERROR' OR error_type IS NOT NULL) AS errors,
       sum(usage_input) AS input, sum(usage_output) AS output,
       sum(cost_usd_micros) AS cost,
       countIf((usage_input IS NOT NULL OR usage_output IS NOT NULL) AND cost_usd_micros IS NULL) AS unpriced
     FROM spans FINAL
     WHERE scope = {scope:String}
     GROUP BY session_id
     ${having.length ? `HAVING ${having.join(" AND ")}` : ""}
     ORDER BY last_at DESC, session_id DESC
     LIMIT {limit:UInt32}`,
    {
      scope: q.scope,
      limit: q.limit + 1,
      ...(q.since ? { since: instant(q.since) } : {}),
      ...(q.until ? { until: instant(q.until) } : {}),
      ...(q.service ? { service: q.service } : {}),
      ...(position ? { at: position[0], after: position[1] } : {}),
    },
  );
  const page = found.slice(0, q.limit);
  const scores = page.length
    ? await rows<{
        owner: string;
        name: string;
        avg: number | null;
        count: string;
      }>(
        client,
        `WITH ${LINKS}
         SELECT owner, name, avg(score) AS avg, count() AS count
         FROM (${EVALUATIONS}) WHERE score IS NOT NULL
         GROUP BY owner, name ORDER BY owner, name`,
        { scope: q.scope, ids: page.map((row) => row.session_id) },
      )
    : [];
  const last = page.at(-1);
  return {
    sessions: page.map((row) => ({
      sessionId: row.session_id,
      startedAt: date(row.first_at),
      endedAt: date(row.last_at),
      services: row.services,
      spans: Number(row.total),
      errors: Number(row.errors),
      inputTokens: integer(row.input),
      outputTokens: integer(row.output),
      costUsd: usd(row.cost),
      unpriced: Number(row.unpriced),
      scores: scores
        .filter((score) => score.owner === row.session_id)
        .map(({ name, avg, count }) => ({ name, avg, count: Number(count) })),
    })),
    nextCursor: found.length > q.limit && last ? encodeCursor([last.last_at, last.session_id]) : null,
  };
}

/** Where each of the three lists goes on; `null` when it has ended. */
type Positions = {
  spans: [string, string, string] | null;
  logs: [string, string] | null;
  evaluations: [string, string] | null;
};

const isTexts = (value: unknown, length: number): boolean =>
  value === null || (Array.isArray(value) && value.length === length && value.every((x) => typeof x === "string"));

const isPositions = (v: unknown): v is Positions =>
  v !== null &&
  typeof v === "object" &&
  isTexts((v as Positions).spans, 3) &&
  isTexts((v as Positions).logs, 2) &&
  isTexts((v as Positions).evaluations, 2);

/** A row as ClickHouse returns it: its columns are the ones of the migrations, checked by the tests, not by types. */
// biome-ignore lint/suspicious/noExplicitAny: ClickHouse rows are untyped JSON and the tests check the columns
type Raw = Record<string, any>;

const toSpan = (r: Raw): SessionSpan => ({
  traceId: r.trace_id,
  spanId: r.span_id,
  parentSpanId: r.parent_span_id,
  name: r.name,
  kind: r.kind,
  operation: r.operation,
  agentName: r.agent_name,
  providerName: r.provider_name,
  requestModel: r.request_model,
  responseModel: r.response_model,
  finishReasons: r.finish_reasons,
  serviceName: r.service_name,
  environment: r.environment,
  startedAt: date(r.started_at),
  endedAt: date(r.ended_at),
  status: r.status,
  statusMessage: r.status_message,
  errorType: r.error_type,
  usage: {
    input: integer(r.usage_input),
    output: integer(r.usage_output),
    cacheRead: integer(r.usage_cache_read),
    cacheWrite: integer(r.usage_cache_write),
    cacheWrite1h: integer(r.usage_cache_write_1h),
    reasoning: integer(r.usage_reasoning),
  },
  costUsd: usd(r.cost_usd_micros),
  pricingVersion: r.pricing_version,
  reportedCostUsd: r.reported_cost_usd,
  attributes: r.attributes,
  resourceAttributes: r.resource_attributes,
  events: JSON.parse(r.events),
});

export async function getSession(client: ClickHouseClient, q: GetSession): Promise<Session> {
  const position = decodeCursor(q.cursor, isPositions);
  const params = {
    scope: q.scope,
    ids: [q.sessionId],
    limit: q.limit + 1,
    ...(q.traceId ? { trace: q.traceId } : {}),
  };
  const inTrace = q.traceId ? "AND trace_id = {trace:String}" : "";

  const wantSpans = position === null || position.spans !== null;
  const spanRows = wantSpans
    ? await rows<Raw>(
        client,
        `SELECT * FROM spans FINAL
         WHERE scope = {scope:String} AND session_id IN {ids:Array(String)} ${inTrace}
         ${position?.spans ? "AND (started_at, trace_id, span_id) > ({at:DateTime64(3)}, {afterTrace:String}, {afterSpan:String})" : ""}
         ORDER BY started_at, trace_id, span_id
         LIMIT {limit:UInt32}`,
        {
          ...params,
          ...(position?.spans
            ? {
                at: position.spans[0],
                afterTrace: position.spans[1],
                afterSpan: position.spans[2],
              }
            : {}),
        },
      )
    : [];

  const wantLogs = position === null || position.logs !== null;
  // A log with no session of its own takes that of its span, or else of its trace.
  const logRows = wantLogs
    ? await rows<Raw>(
        client,
        `WITH ${LINKS}
         SELECT l.id AS id, l.time AS time, l.event_name AS event_name,
           l.severity_number AS severity_number, l.severity_text AS severity_text, l.body AS body,
           l.trace_id AS trace_id, l.span_id AS span_id, l.attributes AS attributes,
           coalesce(l.session_id, nullIf(m.session_id, ''), nullIf(t.first_session, '')) AS owner
         FROM (SELECT * FROM logs FINAL WHERE scope = {scope:String} ${inTrace}) AS l
         LEFT JOIN members AS m ON m.trace_id = l.trace_id AND m.span_id = l.span_id
         LEFT JOIN traces AS t ON t.trace_id = l.trace_id
         WHERE owner IN {ids:Array(String)}
         ${position?.logs ? "AND (l.time, l.id) > ({at:DateTime64(3)}, {after:String})" : ""}
         ORDER BY time, id
         LIMIT {limit:UInt32}`,
        {
          ...params,
          ...(position?.logs ? { at: position.logs[0], after: position.logs[1] } : {}),
        },
      )
    : [];

  const wantEvaluations = position === null || position.evaluations !== null;
  const evaluationRows = wantEvaluations
    ? await rows<Raw>(
        client,
        `WITH ${LINKS}
         SELECT * FROM (${EVALUATIONS}) WHERE 1 ${inTrace}
         ${position?.evaluations ? "AND (time, id) > ({at:DateTime64(3)}, {after:String})" : ""}
         ORDER BY time, id
         LIMIT {limit:UInt32}`,
        {
          ...params,
          ...(position?.evaluations ? { at: position.evaluations[0], after: position.evaluations[1] } : {}),
        },
      )
    : [];

  const spans = spanRows.slice(0, q.limit);
  const logs = logRows.slice(0, q.limit);
  const lastSpan = spans.at(-1);
  const lastLog = logs.at(-1);
  const evaluations = evaluationRows.slice(0, q.limit);
  const lastEvaluation = evaluations.at(-1);
  const next: Positions = {
    spans: spanRows.length > q.limit && lastSpan ? [lastSpan.started_at, lastSpan.trace_id, lastSpan.span_id] : null,
    logs: logRows.length > q.limit && lastLog ? [lastLog.time, lastLog.id] : null,
    evaluations: evaluationRows.length > q.limit && lastEvaluation ? [lastEvaluation.time, lastEvaluation.id] : null,
  };
  return {
    sessionId: q.sessionId,
    spans: spans.map(toSpan),
    logs: logs.map((r) => ({
      id: r.id,
      time: date(r.time),
      eventName: r.event_name,
      severityNumber: r.severity_number,
      severityText: r.severity_text,
      body: JSON.parse(r.body),
      traceId: r.trace_id,
      spanId: r.span_id,
      attributes: r.attributes,
    })),
    evaluations: evaluations.map((r) => ({
      name: r.name,
      score: r.score,
      label: r.label,
      explanation: r.explanation,
      time: date(r.time),
      traceId: r.trace_id,
      spanId: r.span_id,
      responseId: r.response_id,
    })),
    nextCursor: next.spans || next.logs || next.evaluations ? encodeCursor(next) : null,
  };
}
