import {
  type ExecutionTrends,
  QueryError,
  type SpanRecord,
  type TrendPoint,
  type TrendSeries,
} from "@tracepatrol/kernel";
import type { SQL } from "bun";
import { average, cost, evalScores, groupId, groupKey, matches, quantiles, total } from "./analytics-common";
import { duration, records } from "./read";

export async function executionTrends(
  sql: SQL,
  q: ExecutionTrends,
): Promise<{ interval: number; series: TrendSeries[]; truncated: boolean }> {
  if (q.groupBy.length > 2) throw new QueryError("groupBy takes at most 2 names");
  const data = await records(sql, q.scopes);
  const groups = new Map<string, SpanRecord[]>();
  for (const s of data.spans) {
    if (s.operation !== "invoke_agent" || s.startedAt < q.since || s.startedAt >= q.until || !matches(s, q.filters))
      continue;
    const bucket = Math.floor(s.startedAt.getTime() / (q.interval * 1000)) * q.interval * 1000;
    const id = JSON.stringify([groupId(groupKey(s, q.groupBy)), bucket]);
    groups.set(id, [...(groups.get(id) ?? []), s]);
  }
  const percentile = await quantiles(sql, groups);
  const series = new Map<string, TrendSeries>();
  for (const [id, spans] of groups) {
    const [group, bucket] = JSON.parse(id) as [string, number];
    const scores = q.scoreName ? evalScores(spans, data.evaluations).find((s) => s.name === q.scoreName) : undefined;
    const point: TrendPoint = {
      time: new Date(bucket),
      executions: spans.length,
      failures: spans.filter((s) => s.status === "ERROR" || s.errorType !== null).length,
      inputTokens: total(spans.map((s) => s.usage.input)),
      outputTokens: total(spans.map((s) => s.usage.output)),
      cacheReadTokens: total(spans.map((s) => s.usage.cacheRead)),
      cacheWriteTokens: total(spans.map((s) => s.usage.cacheWrite)),
      reasoningTokens: total(spans.map((s) => s.usage.reasoning)),
      costUsd: cost(spans).costUsd,
      unpriced: spans.filter((s) => (s.usage.input !== null || s.usage.output !== null) && s.cost.usdMicros === null)
        .length,
      avgDurationMs: average(spans.map(duration)) as number,
      p95DurationMs: percentile.get(id)?.p95 ?? 0,
      avgScore: scores?.avg ?? null,
      scoreCount: scores?.count ?? 0,
    };
    const entry = series.get(group) ?? {
      key: groupKey(spans[0] as SpanRecord, q.groupBy),
      points: [],
    };
    entry.points.push(point);
    series.set(group, entry);
  }
  const entries = [...series.values()].sort((a, b) => groupId(a.key).localeCompare(groupId(b.key)));
  for (const entry of entries) entry.points.sort((a, b) => a.time.getTime() - b.time.getTime());
  const count = entries.reduce((n, e) => n + e.points.length, 0);
  let room = 2000;
  const limited = entries
    .map((entry) => {
      const points = entry.points.slice(0, room);
      room -= points.length;
      return { ...entry, points };
    })
    .filter((entry) => entry.points.length);
  return { interval: q.interval, series: limited, truncated: count > 2000 };
}
