import type { EvaluationRecord, Score, SpanRecord } from "@tracepatrol/kernel";
import type { SQL } from "bun";
import { duration, keyOf, safeInt } from "./read";

export const average = (values: number[]): number | null =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
export const total = (values: (number | bigint | null)[]) => {
  const present = values.filter((v): v is number | bigint => v !== null);
  return present.length ? safeInt(present.reduce<bigint>((a, b) => a + BigInt(b), 0n)) : null;
};
export const cost = (spans: SpanRecord[]) => {
  const values = spans
    .map((s) => s.cost.usdMicros)
    .filter((v): v is bigint => v !== null)
    .map(Number);
  return {
    costUsd: values.length ? values.reduce((a, b) => a + b, 0) / 1_000_000 : null,
    avgCostUsd: values.length ? (average(values) as number) / 1_000_000 : null,
  };
};
export const groupKey = (span: SpanRecord, names: string[]) =>
  Object.fromEntries(names.map((name) => [name, keyOf(span, name)]));
export const matches = (span: SpanRecord, filters: Record<string, string>) =>
  Object.entries(filters).every(([key, value]) => keyOf(span, key) === value);
export const groupId = (key: Record<string, string | null>) => JSON.stringify(Object.values(key));
export function evalScores(spans: SpanRecord[], evaluations: EvaluationRecord[]): Score[] {
  const groups = new Map<string, number[]>();
  for (const e of evaluations) {
    if (e.score === null) continue;
    const found = spans.find(
      (s) =>
        s.scope === e.scope &&
        ((e.traceId !== null && e.spanId !== null && s.traceId === e.traceId && s.spanId === e.spanId) ||
          (e.responseId !== null &&
            s.attributes["gen_ai.response.id"] === e.responseId &&
            (e.traceId === null || e.traceId === s.traceId) &&
            (e.spanId === null || e.spanId === s.spanId))),
    );
    if (found) groups.set(e.name, [...(groups.get(e.name) ?? []), e.score]);
  }
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, v]) => ({ name, avg: average(v), count: v.length }));
}
export async function quantiles(
  sql: SQL,
  groups: Map<string, SpanRecord[]>,
): Promise<Map<string, { p50: number; p95: number }>> {
  const input = [...groups].flatMap(([id, spans]) => spans.map((s) => ({ id, v: duration(s) })));
  if (!input.length) return new Map();
  const rows = await sql<{ id: string; p50: number; p95: number }[]>`select id,
    (array_agg(v order by v))[least(floor(0.5 * count(*))::int + 1, count(*)::int)]::float8 as p50,
    (array_agg(v order by v))[least(floor(0.95 * count(*))::int + 1, count(*)::int)]::float8 as p95
    from jsonb_to_recordset(${JSON.stringify(input)}::text::jsonb) as x(id text, v double precision) group by id`;
  return new Map(rows.map((r) => [r.id, { p50: r.p50, p95: r.p95 }]));
}
