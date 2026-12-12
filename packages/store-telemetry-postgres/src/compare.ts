import { type CompareAgents, type Group, QueryError, type SpanRecord } from "@tracepatrol/kernel";
import type { SQL } from "bun";
import { average, cost, evalScores, groupId, groupKey, matches, quantiles, total } from "./analytics-common";
import { duration, records } from "./read";

export async function compareAgents(sql: SQL, q: CompareAgents): Promise<{ groups: Group[]; truncated: boolean }> {
  if (q.groupBy.length > 3) throw new QueryError("groupBy takes at most 3 names");
  const data = await records(sql, q.scopes);
  const eligible = data.spans.filter(
    (s) => s.operation === "invoke_agent" && s.startedAt >= q.since && s.startedAt < q.until && matches(s, q.filters),
  );
  const groups = new Map<string, SpanRecord[]>();
  for (const s of eligible) {
    const id = groupId(groupKey(s, q.groupBy));
    groups.set(id, [...(groups.get(id) ?? []), s]);
  }
  const p = await quantiles(sql, groups);
  const result = [...groups].map(([id, spans]): Group => {
    const reported = spans.map((s) => s.reportedCostUsd).filter((v): v is number => v !== null);
    const queues = spans
      .map((s) => s.attributes["patrol.queue_seconds"])
      .filter((v) => v !== undefined && v !== "" && Number.isFinite(Number(v)))
      .map((v) => Number(v) * 1000);
    const toolCalls = data.spans.filter(
      (tool) =>
        tool.operation === "execute_tool" &&
        spans.some((s) => s.scope === tool.scope && s.traceId === tool.traceId && s.spanId === tool.parentSpanId),
    ).length;
    return {
      key: groupKey(spans[0] as SpanRecord, q.groupBy),
      executions: spans.length,
      failures: spans.filter((s) => s.status === "ERROR" || s.errorType !== null).length,
      inputTokens: total(spans.map((s) => s.usage.input)),
      outputTokens: total(spans.map((s) => s.usage.output)),
      cacheReadTokens: total(spans.map((s) => s.usage.cacheRead)),
      cacheWriteTokens: total(spans.map((s) => s.usage.cacheWrite)),
      cacheWrite1hTokens: total(spans.map((s) => s.usage.cacheWrite1h)),
      reasoningTokens: total(spans.map((s) => s.usage.reasoning)),
      ...cost(spans),
      reportedCostUsd: reported.length ? reported.reduce((a, b) => a + b, 0) : null,
      unpriced: spans.filter((s) => (s.usage.input !== null || s.usage.output !== null) && s.cost.usdMicros === null)
        .length,
      avgDurationMs: average(spans.map(duration)) as number,
      p50DurationMs: p.get(id)?.p50 ?? null,
      p95DurationMs: p.get(id)?.p95 ?? 0,
      avgQueueMs: average(queues),
      toolCalls,
      scores: evalScores(spans, data.evaluations),
    };
  });
  result.sort((a, b) => b.executions - a.executions || groupId(a.key).localeCompare(groupId(b.key)));
  return { groups: result.slice(0, 1000), truncated: result.length > 1000 };
}
