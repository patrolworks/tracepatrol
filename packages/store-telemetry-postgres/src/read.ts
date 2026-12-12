import type { EvaluationRecord, LogRecord, SpanRecord } from "@tracepatrol/kernel";
import { QueryError } from "@tracepatrol/kernel";
import type { SQL } from "bun";

export type Records = {
  spans: SpanRecord[];
  logs: LogRecord[];
  evaluations: EvaluationRecord[];
};
export async function records(sql: SQL, scopes: string[]): Promise<Records> {
  if (!scopes.length) return { spans: [], logs: [], evaluations: [] };
  const scopeJson = JSON.stringify(scopes);
  const [spanRows, logRows, evaluationRows] = await Promise.all([
    sql<
      { data: { span: SpanRecord } }[]
    >`select data from spans where scope in (select jsonb_array_elements_text(${scopeJson}::text::jsonb))`,
    sql<
      { data: { log: LogRecord } }[]
    >`select data from logs where scope in (select jsonb_array_elements_text(${scopeJson}::text::jsonb))`,
    sql<
      { data: { evaluation: EvaluationRecord } }[]
    >`select data from evaluations where scope in (select jsonb_array_elements_text(${scopeJson}::text::jsonb))`,
  ]);
  return {
    spans: spanRows.map(({ data }) => {
      const s = data.span as SpanRecord;
      s.startedAt = new Date(s.startedAt);
      s.endedAt = new Date(s.endedAt);
      if (s.cost.usdMicros !== null) s.cost.usdMicros = BigInt(s.cost.usdMicros);
      return s;
    }),
    logs: logRows.map(({ data }) => {
      const l = data.log as LogRecord;
      l.time = new Date(l.time);
      return l;
    }),
    evaluations: evaluationRows.map(({ data }) => {
      const e = data.evaluation as EvaluationRecord;
      e.time = new Date(e.time);
      return e;
    }),
  };
}
export const safeInt = (n: bigint | number | null): number | string | null =>
  n === null ? null : Number.isSafeInteger(Number(n)) ? Number(n) : String(n);
export const strings = (obj: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(obj).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]),
  );
export const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
export function cursor(raw?: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString());
  } catch {
    throw new QueryError("invalid cursor");
  }
}
export const duration = (s: SpanRecord) => s.endedAt.getTime() - s.startedAt.getTime();
export const keyOf = (s: SpanRecord, key: string): string | null => {
  const columns: Record<string, string | null> = {
    scope: s.scope,
    "service.name": s.serviceName,
    "gen_ai.agent.name": s.agentName,
    "gen_ai.provider.name": s.providerName,
    "gen_ai.request.model": s.requestModel,
    "gen_ai.response.model": s.responseModel,
    "gen_ai.operation.name": s.operation,
  };
  if (Object.hasOwn(columns, key)) return columns[key] ?? null;
  const value = s.attributes[key] ?? s.resourceAttributes[key];
  return value === undefined || value === null ? null : typeof value === "string" ? value : JSON.stringify(value);
};
