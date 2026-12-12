import { type AnalyzeTools, QueryError, type SpanRecord, type ToolGroup } from "@tracepatrol/kernel";
import type { SQL } from "bun";
import { average, groupId, quantiles } from "./analytics-common";
import { duration, keyOf, records } from "./read";

export async function analyzeTools(sql: SQL, q: AnalyzeTools): Promise<{ groups: ToolGroup[]; truncated: boolean }> {
  const names = q.groupBy.length ? q.groupBy : ["gen_ai.tool.name"];
  if (names.length > 2) throw new QueryError("groupBy takes at most 2 names");
  const data = await records(sql, q.scopes);
  const parents = new Map(
    data.spans.filter((s) => s.operation === "invoke_agent").map((s) => [`${s.scope}:${s.traceId}:${s.spanId}`, s]),
  );
  const groups = new Map<string, SpanRecord[]>();
  const keys = new Map<string, Record<string, string | null>>();
  for (const tool of data.spans) {
    if (tool.operation !== "execute_tool" || tool.startedAt < q.since || tool.startedAt >= q.until) continue;
    const parent = parents.get(`${tool.scope}:${tool.traceId}:${tool.parentSpanId}`);
    const value = (name: string) => keyOf(tool, name) ?? (parent ? keyOf(parent, name) : null);
    if (!Object.entries(q.filters).every(([name, wanted]) => value(name) === wanted)) continue;
    const key = Object.fromEntries(names.map((name) => [name, value(name)]));
    const id = groupId(key);
    groups.set(id, [...(groups.get(id) ?? []), tool]);
    keys.set(id, key);
  }
  const percentile = await quantiles(sql, groups);
  const result = [...groups].map(
    ([id, spans]): ToolGroup => ({
      key: keys.get(id) as Record<string, string | null>,
      calls: spans.length,
      errors: spans.filter((s) => s.status === "ERROR" || s.errorType !== null).length,
      executions: new Set(
        spans
          .filter((s) => parents.has(`${s.scope}:${s.traceId}:${s.parentSpanId}`))
          .map((s) => `${s.scope}:${s.traceId}:${s.parentSpanId}`),
      ).size,
      avgDurationMs: average(spans.map(duration)) as number,
      p50DurationMs: percentile.get(id)?.p50 ?? 0,
      p95DurationMs: percentile.get(id)?.p95 ?? 0,
      totalDurationMs: spans.reduce((n, s) => n + duration(s), 0),
    }),
  );
  result.sort((a, b) => b.calls - a.calls || groupId(a.key).localeCompare(groupId(b.key)));
  return { groups: result.slice(0, 500), truncated: result.length > 500 };
}
