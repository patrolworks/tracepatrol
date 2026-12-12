/**
 * OpenTelemetry GenAI conformance: the single source of `docs/semconv.md` (bun run semconv:doc) and of the probe
 * test, which sends each entry alone through the decoder and looks for it where the entry says.
 */

export const SEMCONV = {
  repository: "https://github.com/open-telemetry/semantic-conventions-genai",
  commit: "81b5d438519f868a186bff088d9de24aefdb2f6b",
  date: "2026-11-25",
  status: "Development (no schemaUrl published yet)",
} as const;

export const SIGNALS = [
  "resource",
  "span",
  "memory span",
  "inference event",
  "evaluation event",
  "log",
  "metric",
] as const;
export type Signal = (typeof SIGNALS)[number];
export type Level = "required" | "conditional" | "recommended" | "opt-in" | "field" | "extension";
/**
 * reads: parsed into a typed field. preserves: kept in the stored attributes. moved: content taken off the span,
 * into a log or a memory record. stripped: never stored. out: not kept.
 */
export type Support = "reads" | "preserves" | "moved" | "stripped" | "out";

export type Probe = {
  /** The kind of record that comes out, and the field of it. `attributes.<name>` takes the rest as one key. */
  record: "span" | "log" | "evaluation" | "metric" | "memory";
  field: string;
  /** What is sent; a string by default. */
  value?: unknown;
  /** What is found there; what was sent by default. */
  expected?: unknown;
  /** For a field of the span or log record itself instead of an attribute. */
  item?: Record<string, unknown>;
};

export type Entry = {
  name: string;
  signal: Signal;
  level: Level;
  support: Support;
  note?: string;
  probe?: Probe;
};

type Extra = Partial<Probe> & { note?: string };

const entry = (
  signal: Signal,
  record: Probe["record"],
  support: Support,
  name: string,
  level: Level,
  field: string,
  { note, ...probe }: Extra = {},
): Entry => ({
  name,
  signal,
  level,
  support,
  ...(note ? { note } : {}),
  probe: { record, field, ...probe },
});

const resource = (name: string, level: Level, field: string, extra?: Extra) =>
  entry("resource", "span", "reads", name, level, field, extra);

const span = (name: string, level: Level, field: string, extra?: Extra) =>
  entry("span", "span", "reads", name, level, field, extra);

const kept = (signal: Signal, record: Probe["record"], name: string, level: Level, extra?: Extra) =>
  entry(signal, record, "preserves", name, level, `attributes.${name}`, extra);

const out = (signal: Signal, name: string, level: Level, note: string): Entry => ({
  name,
  signal,
  level,
  support: "out",
  note,
});

const CONTENT = ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.system_instructions"];

const METRICS = [
  "gen_ai.client.inference.duration",
  "gen_ai.client.inference.time_to_first_chunk",
  "gen_ai.client.inference.time_per_output_chunk",
  "gen_ai.client.inference.usage.input_tokens",
  "gen_ai.client.inference.usage.output_tokens",
  "gen_ai.client.inference.usage.cache_read.input_tokens",
  "gen_ai.client.inference.usage.cache_write.input_tokens",
  "gen_ai.client.inference.usage.reasoning.output_tokens",
  "gen_ai.client.inference.operation.input_tokens",
  "gen_ai.client.inference.operation.output_tokens",
  "gen_ai.client.invoke_agent.duration",
  "gen_ai.invoke_agent.duration",
  "gen_ai.invoke_agent.inference_calls",
  "gen_ai.invoke_agent.tool_calls",
  "gen_ai.execute_tool.duration",
  "gen_ai.client.operation.duration",
  "gen_ai.server.request.duration",
  "gen_ai.server.time_to_first_token",
  "gen_ai.server.time_per_output_token",
];

export const MATRIX: readonly Entry[] = [
  resource("service.name", "recommended", "serviceName"),
  resource("service.namespace", "required", "scope", {
    value: "probe-scope",
    note: "the scope; required by this gateway",
  }),
  resource("deployment.environment.name", "recommended", "environment"),
  resource("(other resource attributes)", "field", "resourceAttributes.(other resource attributes)"),

  span("span.kind", "field", "kind", {
    item: { kind: 3 },
    expected: "CLIENT",
  }),
  span("span.status.message", "field", "statusMessage", {
    item: { status: { code: 2, message: "boom" } },
    expected: "boom",
  }),
  out("span", "span.links", "field", "not stored"),
  out("span", "instrumentation scope", "field", "not stored for spans"),
  out("span", "schemaUrl", "field", "not stored"),
  span("gen_ai.operation.name", "required", "operation", { value: "chat" }),
  span("gen_ai.provider.name", "required", "providerName"),
  span("gen_ai.conversation.id", "conditional", "sessionId"),
  span("session.id", "recommended", "sessionId", {
    note: "after gen_ai.conversation.id; without either, the traceId",
  }),
  span("gen_ai.request.model", "conditional", "requestModel"),
  span("gen_ai.response.model", "recommended", "responseModel"),
  kept("span", "span", "gen_ai.response.id", "recommended"),
  span("gen_ai.response.finish_reasons", "recommended", "finishReasons", {
    value: ["stop"],
  }),
  span("gen_ai.usage.input_tokens", "recommended", "usage.input", {
    value: 12,
  }),
  span("gen_ai.usage.output_tokens", "recommended", "usage.output", {
    value: 34,
  }),
  span("gen_ai.usage.cache_read.input_tokens", "recommended", "usage.cacheRead", { value: 7 }),
  span("gen_ai.usage.cache_write.input_tokens", "recommended", "usage.cacheWrite", { value: 3 }),
  span("gen_ai.usage.reasoning.output_tokens", "recommended", "usage.reasoning", { value: 5 }),
  span("tracepatrol.usage.cache_write.1h_input_tokens", "extension", "usage.cacheWrite1h", {
    value: 2,
    note: "the part of cache_write kept for an hour",
  }),
  span("tracepatrol.usage.cost", "extension", "reportedCostUsd", {
    value: 0.25,
    note: "what the producer says it paid; the gateway computes its own cost",
  }),
  kept("span", "span", "gen_ai.usage.text.input_tokens", "recommended", {
    value: 4,
    note: "as every other gen_ai.usage.* by modality",
  }),
  span("gen_ai.agent.name", "conditional", "agentName"),
  kept("span", "span", "gen_ai.agent.id", "conditional"),
  kept("span", "span", "gen_ai.agent.version", "conditional"),
  kept("span", "span", "gen_ai.agent.description", "conditional"),
  kept("span", "span", "gen_ai.tool.name", "required", {
    note: "on execute_tool spans",
  }),
  kept("span", "span", "gen_ai.tool.call.id", "recommended"),
  kept("span", "span", "gen_ai.tool.type", "recommended"),
  kept("span", "span", "server.address", "recommended"),
  span("error.type", "conditional", "errorType"),
  ...CONTENT.map((name) =>
    entry("span", "log", "moved", name, "opt-in", `attributes.${name}`, {
      note: "into one inference-detail log; never on the stored span",
    }),
  ),

  entry("memory span", "memory", "moved", "gen_ai.memory.records", "opt-in", "content", {
    value: '[{"content":"remember this"}]',
    expected: "remember this",
    note: "each record becomes a memory document",
  }),
  entry("memory span", "memory", "reads", "gen_ai.memory.store.id", "conditional", "scope", {
    value: "probe-scope",
    note: "must equal the scope",
  }),
  kept("memory span", "span", "gen_ai.memory.record.count", "recommended"),
  kept("memory span", "span", "gen_ai.memory.record.id", "conditional"),
  entry("memory span", "span", "stripped", "gen_ai.memory.query.text", "opt-in", "attributes.gen_ai.memory.query.text"),

  ...[
    ...CONTENT,
    "gen_ai.operation.name",
    "gen_ai.provider.name",
    "gen_ai.request.model",
    "gen_ai.response.model",
    "gen_ai.response.id",
    "gen_ai.agent.name",
    "gen_ai.usage.input_tokens",
  ].map((name) =>
    kept("inference event", "log", name, "recommended", {
      note: "an inference event is a log like any other",
    }),
  ),
  entry("inference event", "log", "reads", "gen_ai.conversation.id", "conditional", "sessionId"),

  ...(
    [
      ["gen_ai.evaluation.name", "required", "name", "probe-name"],
      ["gen_ai.evaluation.score.value", "conditional", "score", 0.75],
      ["gen_ai.evaluation.score.label", "conditional", "label", "pass"],
      ["gen_ai.evaluation.explanation", "recommended", "explanation", "why"],
      ["gen_ai.response.id", "recommended", "responseId", "resp-1"],
      ["gen_ai.conversation.id", "conditional", "sessionId", "c-1"],
    ] as const
  ).map(([name, level, field, value]) =>
    entry("evaluation event", "evaluation", "reads", name, level, field, {
      value,
    }),
  ),
  out(
    "evaluation event",
    "error.type",
    "conditional",
    "an evaluation keeps no attributes; one without a score or label is rejected",
  ),

  ...(
    [
      ["LogRecord.body", "body", { body: { stringValue: "b" } }, "b"],
      ["LogRecord.severityText", "severityText", { severityText: "WARN" }, "WARN"],
      ["LogRecord.severityNumber", "severityNumber", { severityNumber: 13 }, 13],
      ["LogRecord.eventName", "eventName", { eventName: "probe.event" }, "probe.event"],
    ] as const
  ).map(([name, field, item, expected]) => entry("log", "log", "reads", name, "field", field, { item, expected })),
  kept("log", "log", "probe.attribute", "field", {
    note: "every log attribute",
  }),

  ...METRICS.map((name) =>
    entry("metric", "metric", "reads", name, "recommended", "name", {
      value: name,
      note: "points stored as sent",
    }),
  ),
];
