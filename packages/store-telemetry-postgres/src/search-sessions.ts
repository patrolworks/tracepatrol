import { type CrossSessionSummary, QueryError, type SearchSessions, type SpanRecord } from "@tracepatrol/kernel";
import type { SQL } from "bun";
import { matches, total } from "./analytics-common";
import { cursor, encode, keyOf, records } from "./read";
import { sessions } from "./sessions";

export async function searchSessions(
  sql: SQL,
  q: SearchSessions,
): Promise<{ sessions: CrossSessionSummary[]; nextCursor: string | null }> {
  const data = await records(sql, q.scopes);
  const found: CrossSessionSummary[] = [];
  const unique = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => !!v))].sort();
  for (const scope of q.scopes) {
    const all = data.spans.filter((s) => s.scope === scope);
    const grouped = new Map<string, SpanRecord[]>();
    for (const s of all) grouped.set(s.sessionId, [...(grouped.get(s.sessionId) ?? []), s]);
    const summaries = await sessions(sql).listSessions({
      scope,
      limit: 1_000_000,
    });
    for (const [sessionId, spans] of grouped) {
      const relevant = spans.filter((s) => (!q.since || s.startedAt >= q.since) && (!q.until || s.startedAt < q.until));
      if (Object.keys(q.filters).length && !relevant.some((s) => matches(s, q.filters))) continue;
      const summary = summaries.sessions.find((s) => s.sessionId === sessionId);
      if (!summary || (q.since && summary.endedAt < q.since) || (q.until && summary.startedAt >= q.until)) continue;
      const issue = unique(spans.map((s) => keyOf(s, "patrol.issue")))[0] ?? null;
      if (q.query && !`${sessionId} ${issue ?? ""}`.toLowerCase().includes(q.query.toLowerCase())) continue;
      if (q.hasError !== undefined && summary.errors > 0 !== q.hasError) continue;
      found.push({
        scope,
        sessionId,
        issue,
        startedAt: summary.startedAt,
        endedAt: summary.endedAt,
        services: summary.services,
        harnesses: unique(spans.map((s) => keyOf(s, "patrol.harness"))),
        models: unique(spans.map((s) => s.responseModel ?? s.requestModel)),
        stages: unique(spans.map((s) => keyOf(s, "patrol.stage"))),
        spans: summary.spans,
        executions: spans.filter((s) => s.operation === "invoke_agent").length,
        errors: summary.errors,
        inputTokens: summary.inputTokens,
        outputTokens: summary.outputTokens,
        cacheReadTokens: total(spans.map((s) => s.usage.cacheRead)),
        costUsd: summary.costUsd,
        unpriced: summary.unpriced,
        scores: summary.scores,
      });
    }
  }
  found.sort(
    (a, b) =>
      b.endedAt.getTime() - a.endedAt.getTime() ||
      b.scope.localeCompare(a.scope) ||
      b.sessionId.localeCompare(a.sessionId),
  );
  const parsed = cursor(q.cursor);
  if (
    parsed !== null &&
    (!Array.isArray(parsed) ||
      parsed.length !== 3 ||
      parsed.some((x) => typeof x !== "string") ||
      Number.isNaN(Date.parse(parsed[0])))
  )
    throw new QueryError("invalid cursor");
  const rest =
    parsed === null
      ? found
      : found.filter(
          (s) =>
            s.endedAt.getTime() < Date.parse(parsed[0]) ||
            (s.endedAt.getTime() === Date.parse(parsed[0]) &&
              (s.scope < parsed[1] || (s.scope === parsed[1] && s.sessionId < parsed[2]))),
        );
  const page = rest.slice(0, q.limit);
  const last = page.at(-1);
  return {
    sessions: page,
    nextCursor: rest.length > q.limit && last ? encode([last.endedAt.toISOString(), last.scope, last.sessionId]) : null,
  };
}
