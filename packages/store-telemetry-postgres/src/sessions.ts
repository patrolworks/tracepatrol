import {
  type EvaluationRecord,
  type GetSession,
  type ListSessions,
  type LogRecord,
  QueryError,
  type Score,
  type Session,
  type SessionSpan,
  type SessionSummary,
  type SpanRecord,
} from "@tracepatrol/kernel";
import type { SQL } from "bun";
import { cursor, encode, records, safeInt, strings } from "./read";

const first = (spans: SpanRecord[]) =>
  [...spans].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.spanId.localeCompare(b.spanId))[0];
function owner(
  record: LogRecord | EvaluationRecord,
  spans: SpanRecord[],
): { session: string | null; spanId: string | null } {
  const linked = spans.filter((s) => s.traceId === record.traceId);
  const bySpan = linked.find((s) => s.spanId === record.spanId);
  const response =
    "responseId" in record && record.responseId
      ? first(spans.filter((s) => s.attributes["gen_ai.response.id"] === record.responseId))
      : undefined;
  const span = bySpan ?? first(linked) ?? response;
  return {
    session: record.sessionId ?? span?.sessionId ?? null,
    spanId: record.spanId ?? response?.spanId ?? null,
  };
}
function scores(evals: EvaluationRecord[], spans: SpanRecord[], sessionId: string): Score[] {
  const groups = new Map<string, number[]>();
  for (const e of evals)
    if (e.score !== null && owner(e, spans).session === sessionId)
      groups.set(e.name, [...(groups.get(e.name) ?? []), e.score]);
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, values]) => ({
      name,
      count: values.length,
      avg: values.reduce((a, b) => a + b, 0) / values.length,
    }));
}
const sum = (vals: (number | bigint | null)[]) => {
  const present = vals.filter((v) => v !== null);
  return present.length ? present.reduce<bigint>((n, v) => n + BigInt(v), 0n) : null;
};
function summary(
  sessionId: string,
  spans: SpanRecord[],
  all: SpanRecord[],
  evaluations: EvaluationRecord[],
): SessionSummary {
  const cents = sum(spans.map((s) => s.cost.usdMicros));
  return {
    sessionId,
    startedAt: new Date(Math.min(...spans.map((s) => s.startedAt.getTime()))),
    endedAt: new Date(Math.max(...spans.map((s) => s.endedAt.getTime()))),
    services: [...new Set(spans.map((s) => s.serviceName))].sort(),
    spans: spans.length,
    errors: spans.filter((s) => s.status === "ERROR" || s.errorType !== null).length,
    inputTokens: safeInt(sum(spans.map((s) => s.usage.input))),
    outputTokens: safeInt(sum(spans.map((s) => s.usage.output))),
    costUsd: cents === null ? null : Number(cents) / 1_000_000,
    unpriced: spans.filter((s) => (s.usage.input !== null || s.usage.output !== null) && s.cost.usdMicros === null)
      .length,
    scores: scores(evaluations, all, sessionId),
  };
}
const validKey = (v: unknown, size: number): v is string[] =>
  Array.isArray(v) &&
  v.length === size &&
  v.every((x) => typeof x === "string") &&
  !Number.isNaN(Date.parse(v[0] as string));
const compareKey = (a: string[], b: string[]) => {
  for (let i = 0; i < a.length; i++) {
    const c = (a[i] as string).localeCompare(b[i] as string);
    if (c) return c;
  }
  return 0;
};
function spanOutput(s: SpanRecord): SessionSpan {
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId,
    name: s.name,
    kind: s.kind,
    operation: s.operation,
    agentName: s.agentName,
    providerName: s.providerName,
    requestModel: s.requestModel,
    responseModel: s.responseModel,
    finishReasons: s.finishReasons,
    serviceName: s.serviceName,
    environment: s.environment,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    status: s.status,
    statusMessage: s.statusMessage,
    errorType: s.errorType,
    usage: s.usage,
    costUsd: s.cost.usdMicros === null ? null : Number(s.cost.usdMicros) / 1_000_000,
    pricingVersion: s.cost.pricingVersion,
    reportedCostUsd: s.reportedCostUsd,
    attributes: strings(s.attributes),
    resourceAttributes: strings(s.resourceAttributes),
    events: s.events,
  };
}
export function sessions(sql: SQL) {
  return {
    async listSessions(q: ListSessions) {
      const data = await records(sql, [q.scope]);
      const groups = new Map<string, SpanRecord[]>();
      for (const s of data.spans) groups.set(s.sessionId, [...(groups.get(s.sessionId) ?? []), s]);
      const results = [...groups]
        .map(([id, spans]) => summary(id, spans, data.spans, data.evaluations))
        .filter(
          (s) =>
            (!q.since || s.endedAt >= q.since) &&
            (!q.until || s.startedAt < q.until) &&
            (!q.service || s.services.includes(q.service)) &&
            (q.hasError === undefined || s.errors > 0 === q.hasError),
        )
        .sort((a, b) => b.endedAt.getTime() - a.endedAt.getTime() || b.sessionId.localeCompare(a.sessionId));
      const position = cursor(q.cursor);
      if (position !== null && !validKey(position, 2)) throw new QueryError("invalid cursor");
      const rest =
        position === null
          ? results
          : results.filter(
              (item) =>
                compareKey(
                  [item.endedAt.toISOString(), item.sessionId],
                  [new Date((position as string[])[0] as string).toISOString(), (position as string[])[1] as string],
                ) < 0,
            );
      const page = rest.slice(0, q.limit);
      const last = page.at(-1);
      return {
        sessions: page,
        nextCursor: rest.length > q.limit && last ? encode([last.endedAt.toISOString(), last.sessionId]) : null,
      };
    },
    async getSession(q: GetSession): Promise<Session> {
      const data = await records(sql, [q.scope]);
      const spans = data.spans
        .filter((s) => s.sessionId === q.sessionId && (!q.traceId || s.traceId === q.traceId))
        .sort(
          (a, b) =>
            a.startedAt.getTime() - b.startedAt.getTime() ||
            a.traceId.localeCompare(b.traceId) ||
            a.spanId.localeCompare(b.spanId),
        );
      const logs = data.logs
        .filter((l) => owner(l, data.spans).session === q.sessionId && (!q.traceId || l.traceId === q.traceId))
        .sort((a, b) => a.time.getTime() - b.time.getTime() || a.id.localeCompare(b.id));
      const evals = data.evaluations
        .filter((e) => owner(e, data.spans).session === q.sessionId && (!q.traceId || e.traceId === q.traceId))
        .sort((a, b) => a.time.getTime() - b.time.getTime() || a.id.localeCompare(b.id));
      const raw = cursor(q.cursor);
      type Positions = {
        spans: string[] | null;
        logs: string[] | null;
        evaluations: string[] | null;
      };
      if (
        raw !== null &&
        (typeof raw !== "object" ||
          Array.isArray(raw) ||
          !("spans" in raw) ||
          !("logs" in raw) ||
          !("evaluations" in raw))
      )
        throw new QueryError("invalid cursor");
      const positions = raw as Positions | null;
      if (
        positions &&
        ((positions.spans !== null && !validKey(positions.spans, 3)) ||
          (positions.logs !== null && !validKey(positions.logs, 2)) ||
          (positions.evaluations !== null && !validKey(positions.evaluations, 2)))
      )
        throw new QueryError("invalid cursor");
      const slice = <T>(items: T[], key: (item: T) => string[], position: string[] | null | undefined) => {
        if (positions && position === null) return { page: [] as T[], next: null };
        const normalized = position ? [new Date(position[0] as string).toISOString(), ...position.slice(1)] : null;
        const remaining = normalized ? items.filter((item) => compareKey(key(item), normalized) > 0) : items;
        const page = remaining.slice(0, q.limit);
        const last = page.at(-1);
        return {
          page,
          next: remaining.length > q.limit && last ? key(last) : null,
        };
      };
      const spanPage = slice(spans, (v) => [v.startedAt.toISOString(), v.traceId, v.spanId], positions?.spans);
      const logPage = slice(logs, (v) => [v.time.toISOString(), v.id], positions?.logs);
      const evaluationPage = slice(evals, (v) => [v.time.toISOString(), v.id], positions?.evaluations);
      const next = {
        spans: spanPage.next,
        logs: logPage.next,
        evaluations: evaluationPage.next,
      };
      return {
        sessionId: q.sessionId,
        spans: spanPage.page.map(spanOutput),
        logs: logPage.page.map((l) => ({
          id: l.id,
          time: l.time,
          eventName: l.eventName,
          severityNumber: l.severityNumber,
          severityText: l.severityText,
          body: l.body,
          traceId: l.traceId,
          spanId: l.spanId,
          attributes: strings(l.attributes),
        })),
        evaluations: evaluationPage.page.map((e) => ({
          name: e.name,
          score: e.score,
          label: e.label,
          explanation: e.explanation,
          time: e.time,
          traceId: e.traceId,
          spanId: owner(e, data.spans).spanId,
          responseId: e.responseId,
        })),
        nextCursor: Object.values(next).some((v) => v !== null) ? encode(next) : null,
      };
    },
  };
}
