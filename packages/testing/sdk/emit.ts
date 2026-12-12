/**
 * Emits one agent run with the official JavaScript SDKs over OTLP/HTTP, as protobuf (default) or JSON
 * (`OTEL_EXPORTER_OTLP_PROTOCOL=http/json`). JavaScript has no GenAI utility library, so the GenAI attributes are
 * set by hand, following the content capture mode of `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`.
 */
import { context, SpanKind, trace } from "@opentelemetry/api";
import { SeverityNumber } from "@opentelemetry/api-logs";
import { OTLPLogExporter as JsonLogs } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPLogExporter as ProtoLogs } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPMetricExporter as JsonMetrics } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPMetricExporter as ProtoMetrics } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter as JsonTraces } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPTraceExporter as ProtoTraces } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";

const json = process.env.OTEL_EXPORTER_OTLP_PROTOCOL === "http/json";
const mode = process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
const onSpan = mode === "SPAN_ONLY" || mode === "SPAN_AND_EVENT";
const onEvent = mode === "EVENT_ONLY" || mode === "SPAN_AND_EVENT";

const resource = resourceFromAttributes({
  "service.name": "sdk-js",
  "service.namespace": "patrol-app",
});
const traces = new BasicTracerProvider({
  resource,
  spanProcessors: [new BatchSpanProcessor(json ? new JsonTraces() : new ProtoTraces())],
});
const logs = new LoggerProvider({
  resource,
  processors: [
    new BatchLogRecordProcessor({
      exporter: json ? new JsonLogs() : new ProtoLogs(),
    }),
  ],
});
const metrics = new MeterProvider({
  resource,
  readers: [
    new PeriodicExportingMetricReader({
      exporter: json ? new JsonMetrics() : new ProtoMetrics(),
    }),
  ],
});

const tracer = traces.getTracer("sdk.conformance", "1.0.0");
const conversation = { "gen_ai.conversation.id": "sdk#js" };
const content = {
  "gen_ai.input.messages": JSON.stringify([
    { role: "user", parts: [{ type: "text", content: "Plan the migration." }] },
  ]),
  "gen_ai.output.messages": JSON.stringify([
    {
      role: "assistant",
      parts: [{ type: "text", content: "Add the column first." }],
    },
  ]),
};
const model = {
  "gen_ai.operation.name": "chat",
  "gen_ai.provider.name": "anthropic",
  "gen_ai.request.model": "claude-opus-5-5",
};

const agent = tracer.startSpan("invoke_agent planner", {
  kind: SpanKind.CLIENT,
  attributes: {
    ...conversation,
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": "planner",
  },
});
const inAgent = trace.setSpan(context.active(), agent);
const chat = tracer.startSpan(
  "chat claude-opus-5-5",
  {
    kind: SpanKind.CLIENT,
    attributes: {
      ...conversation,
      ...model,
      "gen_ai.response.id": "msg_js_1",
      "gen_ai.usage.input_tokens": 1200,
      "gen_ai.usage.output_tokens": 300,
      ...(onSpan ? content : {}),
    },
  },
  inAgent,
);
const inChat = trace.setSpan(inAgent, chat);
const logger = logs.getLogger("sdk.conformance");
if (onEvent) {
  logger.emit({
    eventName: "gen_ai.client.inference.operation.details",
    attributes: { ...conversation, ...model, ...content },
    context: inChat,
  });
}
logger.emit({
  severityNumber: SeverityNumber.INFO,
  severityText: "INFO",
  body: "plan ready",
  context: inChat,
});
logger.emit({
  eventName: "gen_ai.evaluation.result",
  attributes: {
    "gen_ai.evaluation.name": "correctness",
    "gen_ai.evaluation.score.value": 0.9,
  },
  context: inChat,
});
chat.end();
tracer
  .startSpan(
    "execute_tool bash",
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        ...conversation,
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "bash",
      },
    },
    inAgent,
  )
  .end();
agent.end();

metrics
  .getMeter("sdk.conformance")
  .createCounter("gen_ai.client.inference.usage.input_tokens", {
    unit: "{token}",
  })
  .add(1200, { ...model, "gen_ai.token.modality": "text" });

await traces.shutdown();
await logs.shutdown();
await metrics.shutdown();
