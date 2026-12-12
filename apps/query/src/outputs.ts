/**
 * The shape of every answer, after dates have become text. What is not declared here does not leave: parsing keeps
 * only these fields. A 64-bit integer is a number while it is exact, and its digits beyond.
 */
import { STATS } from "@tracepatrol/kernel";
import { z } from "zod";

const text = z.string();
const instant = z.string();
const maybe = text.nullable();
const count = z.number();
const maybeNumber = z.number().nullable();
const integer = z.union([z.number(), z.string()]).nullable();
const attributes = z.record(text, text);
const nextCursor = maybe;
const score = z.object({ name: text, avg: maybeNumber, count });

export const listScopes = z.object({
  scopes: z.array(z.object({ slug: text, name: text })),
});

export const listSessions = z.object({
  sessions: z.array(
    z.object({
      sessionId: text,
      startedAt: instant,
      endedAt: instant,
      services: z.array(text),
      spans: count,
      errors: count,
      inputTokens: integer,
      outputTokens: integer,
      costUsd: maybeNumber,
      unpriced: count,
      scores: z.array(score),
    }),
  ),
  nextCursor,
});

export const searchSessions = z.object({
  sessions: z.array(
    z.object({
      scope: text,
      sessionId: text,
      issue: maybe,
      startedAt: instant,
      endedAt: instant,
      services: z.array(text),
      harnesses: z.array(text),
      models: z.array(text),
      stages: z.array(text),
      spans: count,
      executions: count,
      errors: count,
      inputTokens: integer,
      outputTokens: integer,
      cacheReadTokens: integer,
      costUsd: maybeNumber,
      unpriced: count,
      scores: z.array(score),
    }),
  ),
  nextCursor,
});

export const getSession = z.object({
  sessionId: text,
  spans: z.array(
    z.object({
      traceId: text,
      spanId: text,
      parentSpanId: maybe,
      name: text,
      kind: text,
      operation: maybe,
      agentName: maybe,
      providerName: maybe,
      requestModel: maybe,
      responseModel: maybe,
      finishReasons: z.array(text),
      serviceName: text,
      environment: maybe,
      startedAt: instant,
      endedAt: instant,
      status: text,
      statusMessage: maybe,
      errorType: maybe,
      usage: z.object({
        input: integer,
        output: integer,
        cacheRead: integer,
        cacheWrite: integer,
        cacheWrite1h: integer,
        reasoning: integer,
      }),
      costUsd: maybeNumber,
      pricingVersion: maybe,
      reportedCostUsd: maybeNumber,
      attributes,
      resourceAttributes: attributes,
      events: z.array(z.unknown()),
    }),
  ),
  logs: z.array(
    z.object({
      id: text,
      time: instant,
      eventName: maybe,
      severityNumber: z.number(),
      severityText: maybe,
      body: z.unknown(),
      traceId: maybe,
      spanId: maybe,
      attributes,
    }),
  ),
  evaluations: z.array(
    z.object({
      name: text,
      score: maybeNumber,
      label: maybe,
      explanation: maybe,
      time: instant,
      traceId: maybe,
      spanId: maybe,
      responseId: maybe,
    }),
  ),
  nextCursor,
});

export const queryMetrics = z.object({
  name: text,
  unit: maybe,
  type: z.enum(["sum", "gauge", "histogram", "exponential_histogram", "summary"]).nullable(),
  stat: z.enum(STATS),
  series: z.array(
    z.object({
      attributes: z.record(text, maybe),
      points: z.array(z.object({ time: instant, value: integer })),
    }),
  ),
});

export const compareAgents = z.object({
  groups: z.array(
    z.object({
      key: z.record(text, maybe),
      executions: count,
      failures: count,
      inputTokens: integer,
      outputTokens: integer,
      cacheReadTokens: integer,
      cacheWriteTokens: integer,
      cacheWrite1hTokens: integer,
      reasoningTokens: integer,
      costUsd: maybeNumber,
      avgCostUsd: maybeNumber,
      reportedCostUsd: maybeNumber,
      unpriced: count,
      avgDurationMs: maybeNumber,
      p50DurationMs: maybeNumber,
      p95DurationMs: maybeNumber,
      avgQueueMs: maybeNumber,
      toolCalls: count,
      scores: z.array(score),
    }),
  ),
  truncated: z.boolean(),
});

export const executionTrends = z.object({
  interval: count,
  truncated: z.boolean(),
  series: z.array(
    z.object({
      key: z.record(text, maybe),
      points: z.array(
        z.object({
          time: instant,
          executions: count,
          failures: count,
          inputTokens: integer,
          outputTokens: integer,
          cacheReadTokens: integer,
          cacheWriteTokens: integer,
          reasoningTokens: integer,
          costUsd: maybeNumber,
          unpriced: count,
          avgDurationMs: maybeNumber,
          p95DurationMs: maybeNumber,
          avgScore: maybeNumber,
          scoreCount: count,
        }),
      ),
    }),
  ),
});

export const analyzeTools = z.object({
  truncated: z.boolean(),
  groups: z.array(
    z.object({
      key: z.record(text, maybe),
      calls: count,
      errors: count,
      executions: count,
      avgDurationMs: maybeNumber,
      p50DurationMs: maybeNumber,
      p95DurationMs: maybeNumber,
      totalDurationMs: count,
    }),
  ),
});

export const listFacets = z.object({
  harnesses: z.array(text),
  providers: z.array(text),
  models: z.array(text),
  stages: z.array(text),
  agents: z.array(text),
  efforts: z.array(text),
  memoryStates: z.array(text),
  ciStates: z.array(text),
  configHashes: z.array(text),
  profileHashes: z.array(text),
  errorTypes: z.array(text),
  evaluationNames: z.array(text),
  toolNames: z.array(text),
  metricNames: z.array(text),
  services: z.array(text),
});

export const listMemories = z.object({
  memories: z.array(
    z.object({
      scope: text,
      documentId: text,
      content: text,
      context: text,
      tags: z.array(text),
      occurredAt: instant,
      sessionId: maybe,
      revision: count,
    }),
  ),
  nextCursor,
});

export const recallMemories = z.object({
  memories: z.array(
    z.object({
      documentId: text,
      text,
      kind: maybe,
      occurredAt: instant,
      tags: z.array(text),
      sessionId: maybe,
      proofCount: count,
      score: z.number(),
    }),
  ),
});
