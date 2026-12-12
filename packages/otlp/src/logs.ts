/** Every LogRecord is a log, except `gen_ai.evaluation.result`, which is an evaluation and only that. */
import { type Attributes, sessionOf } from "@tracepatrol/kernel";
import * as c from "./common";
import { typedAttributes, typedValue, wire } from "./wire";

const EVALUATION = "gen_ai.evaluation.result";

/** What an evaluation reads. It keeps no attributes, so a field it cannot read would be lost. */
function unreadable(f: Attributes): boolean {
  const score = f["gen_ai.evaluation.score.value"];
  return (
    c.sentButNotText(f, [
      "gen_ai.evaluation.name",
      "gen_ai.evaluation.score.label",
      "gen_ai.evaluation.explanation",
      "gen_ai.response.id",
    ]) ||
    (score !== undefined && c.number(score) === null)
  );
}

function one(
  sent: c.Json,
  { scope, resource, resourceFields, identity }: c.Origin,
  context: c.Context,
  out: c.Collector,
): void {
  const raw = wire("LogRecord", sent);
  if (!raw) {
    out.reject(c.MALFORMED);
    return;
  }
  const trace = c.traceId(raw.traceId);
  const span = c.spanId(raw.spanId);
  if (span && !trace) {
    out.reject("a log record with a spanId needs a valid traceId");
    return;
  }
  const a = c.attributes(raw.attributes);
  const at = c.time(raw.timeUnixNano) ?? c.time(raw.observedTimeUnixNano) ?? context.now;
  const f = c.fields(raw.attributes);
  if (c.sentButNotText(f, c.SESSION_KEYS)) {
    out.reject("a session id has to be a string");
    return;
  }
  // No trace fallback: a log joins the session of its trace when it is read.
  const sessionId = sessionOf(f, null);
  const eventName = c.text(raw.eventName);
  const responseId = eventName === EVALUATION ? c.text(f["gen_ai.response.id"]) : null;
  if (c.unsafeIdentifier(sessionId, responseId)) {
    out.reject(c.IDENTIFIER_REASON);
    return;
  }

  if (eventName === EVALUATION) {
    const name = c.text(f["gen_ai.evaluation.name"]);
    const score = c.number(f["gen_ai.evaluation.score.value"]);
    const label = c.text(f["gen_ai.evaluation.score.label"]);
    if (unreadable(f) || !name || (score === null && !label) || !(sessionId || trace || responseId)) {
      out.reject(`${EVALUATION} needs a name, a score or label, and something it evaluates`);
      return;
    }
    out.add({
      kind: "evaluation",
      evaluation: {
        scope,
        id: span ? c.identity(trace, span, name) : c.identity(sessionId, trace, responseId, name),
        time: at,
        name,
        score,
        label,
        explanation: c.text(f["gen_ai.evaluation.explanation"]),
        traceId: trace,
        spanId: span,
        responseId,
        sessionId,
      },
    });
    return;
  }

  const body = c.anyValue(raw.body) ?? null;
  const severity = c.count(raw.severityNumber) ?? 0;
  out.add({
    kind: "log",
    log: {
      scope,
      // The origin is part of what was said: the same line from two services is two logs.
      id: c.identity(
        identity.resource,
        identity.library,
        trace,
        span,
        c.nanos(raw.timeUnixNano) ?? c.nanos(raw.observedTimeUnixNano),
        eventName,
        severity,
        c.text(raw.severityText),
        typedValue(c.object(raw.body)),
        typedAttributes(raw.attributes),
      ),
      serviceName: c.serviceOf(resourceFields),
      time: at,
      eventName,
      severityNumber: severity <= 24 ? severity : 0,
      severityText: c.text(raw.severityText),
      body,
      traceId: trace,
      spanId: span,
      sessionId,
      attributes: a,
      resourceAttributes: resource,
    },
  });
}

export function decodeLogs(body: unknown, context: c.Context): c.Decoded {
  const out = new c.Collector();
  const names = {
    resources: "resourceLogs",
    scopes: "scopeLogs",
    items: "logRecords",
  };
  c.walk(body, names, context, out, (item, origin) => {
    if (typeof origin === "string") out.reject(origin);
    else one(item, origin, context, out);
  });
  return out.done();
}
