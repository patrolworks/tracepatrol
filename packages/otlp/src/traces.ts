/**
 * Spans stay light: content that came on a span becomes one inference-detail log, and memory records become
 * memory.
 */
import {
  type Attributes,
  priceUsage,
  SPAN_KINDS,
  type SpanKind,
  type SpanStatus,
  sessionOf,
  type Usage,
} from "@tracepatrol/kernel";
import * as c from "./common";
import { memoryFromSpan } from "./memory";
import { typedAttributes, wire } from "./wire";

const MESSAGE_ATTRS = ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.system_instructions"];
const MEMORY_ATTRS = ["gen_ai.memory.records", "gen_ai.memory.query.text"];

const kindOf = (raw: unknown): SpanKind => SPAN_KINDS[raw as number] ?? "UNSPECIFIED";

function statusOf(raw: unknown): SpanStatus {
  const code = c.object(raw).code;
  if (code === 2) return "ERROR";
  return code === 1 ? "OK" : "UNSET";
}

function usageOf(a: Attributes): Usage {
  return {
    input: c.count(a["gen_ai.usage.input_tokens"]),
    output: c.count(a["gen_ai.usage.output_tokens"]),
    cacheRead: c.count(a["gen_ai.usage.cache_read.input_tokens"]),
    cacheWrite: c.count(a["gen_ai.usage.cache_write.input_tokens"]),
    cacheWrite1h: c.count(a["tracepatrol.usage.cache_write.1h_input_tokens"]),
    reasoning: c.count(a["gen_ai.usage.reasoning.output_tokens"]),
  };
}

const without = (a: Attributes, keys: string[]): Attributes =>
  Object.fromEntries(Object.entries(a).filter(([key]) => !keys.includes(key)));

function strings(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((item): item is string => typeof item === "string" && item !== "");
}

function one(sent: c.Json, { scope, resource, resourceFields }: c.Origin, context: c.Context, out: c.Collector): void {
  const raw = wire("Span", sent);
  if (!raw) {
    out.reject(c.MALFORMED);
    return;
  }
  const trace = c.traceId(raw.traceId);
  const id = c.spanId(raw.spanId);
  if (!trace || !id || c.malformedId(raw.parentSpanId, 16)) {
    out.reject("invalid traceId, spanId or parentSpanId");
    return;
  }

  const a = c.attributes(raw.attributes);
  const f = c.fields(raw.attributes);
  const operation = c.text(f["gen_ai.operation.name"]);
  if (c.sentButNotText(f, c.SESSION_KEYS)) {
    out.reject("a session id has to be a string");
    return;
  }
  const sessionId = sessionOf(f, trace) as string;
  if (c.unsafeIdentifier(sessionId)) {
    out.reject(c.IDENTIFIER_REASON);
    return;
  }
  const startedAt = c.time(raw.startTimeUnixNano) ?? context.now;
  const end = c.time(raw.endTimeUnixNano) ?? startedAt;
  const endedAt = new Date(Math.max(end.getTime(), startedAt.getTime()));
  const memory = memoryFromSpan({
    scope,
    operation,
    attributes: a,
    fields: f,
    traceId: trace,
    spanId: id,
    endedAt,
  });
  if ("reason" in memory) {
    out.reject(memory.reason);
    return;
  }

  const provider = c.text(f["gen_ai.provider.name"]);
  const requestModel = c.text(f["gen_ai.request.model"]);
  const responseModel = c.text(f["gen_ai.response.model"]);
  const usage = usageOf(c.integers(raw.attributes));
  const reported = c.number(f["tracepatrol.usage.cost"]);
  const serviceName = c.serviceOf(resourceFields);

  out.add({
    kind: "span",
    span: {
      scope,
      traceId: trace,
      spanId: id,
      parentSpanId: c.spanId(raw.parentSpanId),
      sessionId,
      serviceName,
      environment: c.text(resourceFields["deployment.environment.name"]),
      name: c.text(raw.name) ?? operation ?? "span",
      kind: kindOf(raw.kind),
      operation,
      agentName: c.text(f["gen_ai.agent.name"]),
      providerName: provider,
      requestModel,
      responseModel,
      finishReasons: strings(f["gen_ai.response.finish_reasons"]),
      startedAt,
      endedAt,
      status: statusOf(raw.status),
      statusMessage: c.text(c.object(raw.status).message),
      errorType: c.text(f["error.type"]),
      usage,
      cost: priceUsage({
        providerName: provider,
        model: responseModel ?? requestModel,
        usage,
        endedAt,
      }),
      reportedCostUsd: reported !== null && reported >= 0 ? reported : null,
      attributes: without(a, [...MESSAGE_ATTRS, ...MEMORY_ATTRS]),
      resourceAttributes: resource,
      events: c.objects(raw.events).map((event) => ({
        name: c.text(event.name) ?? "",
        time: c.time(event.timeUnixNano) ?? startedAt,
        attributes: c.attributes(event.attributes),
      })),
    },
  });

  const content = Object.fromEntries(MESSAGE_ATTRS.flatMap((key) => (a[key] === undefined ? [] : [[key, a[key]]])));
  if (Object.keys(content).length > 0) {
    const eventName = "gen_ai.client.inference.operation.details";
    out.add({
      kind: "log",
      log: {
        scope,
        // With the OTLP types, as for a log that came as one.
        id: c.identity(
          trace,
          id,
          eventName,
          typedAttributes(c.objects(raw.attributes).filter((item) => MESSAGE_ATTRS.includes(item.key as string))),
        ),
        serviceName,
        time: endedAt,
        eventName,
        severityNumber: 0,
        severityText: null,
        body: null,
        traceId: trace,
        spanId: id,
        sessionId,
        attributes: content,
        resourceAttributes: resource,
      },
    });
  }
  for (const record of memory.records) out.add({ kind: "memory", memory: record });
}

export function decodeTraces(body: unknown, context: c.Context): c.Decoded {
  const out = new c.Collector();
  const names = {
    resources: "resourceSpans",
    scopes: "scopeSpans",
    items: "spans",
  };
  c.walk(body, names, context, out, (item, origin) => {
    if (typeof origin === "string") out.reject(origin);
    else one(item, origin, context, out);
  });
  return out.done();
}
