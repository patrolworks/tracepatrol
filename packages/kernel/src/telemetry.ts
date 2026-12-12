import type { MetricType, TelemetryRecord } from "./records";

export type Integer = number | string | null;
/** How telemetry is stored: PostgreSQL alone, or NATS and ClickHouse. */
export type Profile = "standard" | "scale";
export type TelemetryRow = { acceptedAt: Date; record: TelemetryRecord };
export type Envelope = { acceptedAt: Date; record: TelemetryRecord };
export type ConsumerStatus = {
  id: string;
  pending: number;
  oldestSeconds: number | null;
};

export const STATS = ["sum", "count", "avg", "max", "p50", "p95", "p99"] as const;
export type Stat = (typeof STATS)[number];

export type CompareAgents = {
  scopes: string[];
  since: Date;
  until: Date;
  groupBy: string[];
  filters: Record<string, string>;
};

export type Group = {
  key: Record<string, string | null>;
  executions: number;
  failures: number;
  inputTokens: Integer;
  outputTokens: Integer;
  cacheReadTokens: Integer;
  cacheWriteTokens: Integer;
  cacheWrite1hTokens: Integer;
  reasoningTokens: Integer;
  costUsd: number | null;
  avgCostUsd: number | null;
  reportedCostUsd: number | null;
  /** Executions with tokens whose cost is unknown: both costs leave them out. */
  unpriced: number;
  avgDurationMs: number;
  p50DurationMs: number | null;
  p95DurationMs: number;
  avgQueueMs: number | null;
  toolCalls: number;
  scores: Score[];
};

export type ListFacets = {
  scopes: string[];
  since: Date;
  until: Date;
};

export type Facets = {
  harnesses: string[];
  providers: string[];
  models: string[];
  stages: string[];
  agents: string[];
  efforts: string[];
  memoryStates: string[];
  ciStates: string[];
  configHashes: string[];
  profileHashes: string[];
  errorTypes: string[];
  evaluationNames: string[];
  toolNames: string[];
  metricNames: string[];
  services: string[];
};

export type QueryMetrics = {
  scope: string;
  name: string;
  since: Date;
  until?: Date;
  groupBy?: string[];
  stat: Stat;
  /** Seconds. */
  interval?: number;
};

export type MetricResult = {
  name: string;
  unit: string | null;
  type: MetricType | null;
  stat: Stat;
  series: Series[];
};

export type SearchSessions = {
  scopes: string[];
  since?: Date;
  until?: Date;
  filters: Record<string, string>;
  hasError?: boolean;
  query?: string;
  limit: number;
  cursor?: string;
};

export type CrossSessionSummary = {
  scope: string;
  sessionId: string;
  issue: string | null;
  startedAt: Date;
  endedAt: Date;
  services: string[];
  harnesses: string[];
  models: string[];
  stages: string[];
  spans: number;
  executions: number;
  errors: number;
  inputTokens: Integer;
  outputTokens: Integer;
  cacheReadTokens: Integer;
  costUsd: number | null;
  unpriced: number;
  scores: Score[];
};

export type Score = { name: string; avg: number | null; count: number };

export type SessionSummary = {
  sessionId: string;
  startedAt: Date;
  endedAt: Date;
  services: string[];
  spans: number;
  errors: number;
  inputTokens: Integer;
  outputTokens: Integer;
  costUsd: number | null;
  /** Spans with tokens whose cost is unknown: `costUsd` leaves them out. */
  unpriced: number;
  scores: Score[];
};

export type ListSessions = {
  scope: string;
  since?: Date;
  until?: Date;
  service?: string;
  hasError?: boolean;
  limit: number;
  cursor?: string;
};

export type SessionSpan = {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: string;
  operation: string | null;
  agentName: string | null;
  providerName: string | null;
  requestModel: string | null;
  responseModel: string | null;
  finishReasons: string[];
  serviceName: string;
  environment: string | null;
  startedAt: Date;
  endedAt: Date;
  status: string;
  statusMessage: string | null;
  errorType: string | null;
  usage: {
    input: Integer;
    output: Integer;
    cacheRead: Integer;
    cacheWrite: Integer;
    cacheWrite1h: Integer;
    reasoning: Integer;
  };
  costUsd: number | null;
  pricingVersion: string | null;
  reportedCostUsd: number | null;
  attributes: Record<string, string>;
  resourceAttributes: Record<string, string>;
  events: unknown[];
};

export type SessionLog = {
  id: string;
  time: Date;
  eventName: string | null;
  severityNumber: number;
  severityText: string | null;
  body: unknown;
  traceId: string | null;
  spanId: string | null;
  attributes: Record<string, string>;
};

export type SessionEvaluation = {
  name: string;
  score: number | null;
  label: string | null;
  explanation: string | null;
  time: Date;
  traceId: string | null;
  spanId: string | null;
  responseId: string | null;
};

export type GetSession = {
  scope: string;
  sessionId: string;
  traceId?: string;
  limit: number;
  cursor?: string;
};

export type Session = {
  sessionId: string;
  spans: SessionSpan[];
  logs: SessionLog[];
  evaluations: SessionEvaluation[];
  nextCursor: string | null;
};

export type AnalyzeTools = {
  scopes: string[];
  since: Date;
  until: Date;
  groupBy: string[];
  filters: Record<string, string>;
};

export type ToolGroup = {
  key: Record<string, string | null>;
  calls: number;
  errors: number;
  executions: number;
  avgDurationMs: number;
  p50DurationMs: number;
  p95DurationMs: number;
  totalDurationMs: number;
};

export type ExecutionTrends = {
  scopes: string[];
  since: Date;
  until: Date;
  interval: number;
  groupBy: string[];
  filters: Record<string, string>;
  scoreName?: string;
};

export type TrendPoint = {
  time: Date;
  executions: number;
  failures: number;
  inputTokens: Integer;
  outputTokens: Integer;
  cacheReadTokens: Integer;
  cacheWriteTokens: Integer;
  reasoningTokens: Integer;
  costUsd: number | null;
  unpriced: number;
  avgDurationMs: number;
  p95DurationMs: number;
  avgScore: number | null;
  scoreCount: number;
};

export type TrendSeries = {
  key: Record<string, string | null>;
  points: TrendPoint[];
};

export type Series = {
  attributes: Record<string, string | null>;
  /** An integer too large for a double is written as its digits. */
  points: { time: Date; value: number | string }[];
};

export interface TelemetryStore {
  migrate(): Promise<number>;
  insert(rows: readonly TelemetryRow[]): Promise<void>;
  retain(days: number): Promise<number>;
  listSessions(q: ListSessions): Promise<{ sessions: SessionSummary[]; nextCursor: string | null }>;
  searchSessions(q: SearchSessions): Promise<{ sessions: CrossSessionSummary[]; nextCursor: string | null }>;
  getSession(q: GetSession): Promise<Session>;
  compareAgents(q: CompareAgents): Promise<{ groups: Group[]; truncated: boolean }>;
  executionTrends(q: ExecutionTrends): Promise<{ interval: number; series: TrendSeries[]; truncated: boolean }>;
  analyzeTools(q: AnalyzeTools): Promise<{ groups: ToolGroup[]; truncated: boolean }>;
  listFacets(q: ListFacets): Promise<Facets>;
  queryMetrics(q: QueryMetrics): Promise<MetricResult>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}
export interface TelemetrySink {
  accept(envelopes: readonly Envelope[], signal?: AbortSignal): Promise<void>;
  status(): Promise<ConsumerStatus[]>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}
