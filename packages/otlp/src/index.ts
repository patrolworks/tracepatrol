/** OTLP bytes or JSON into domain records, validated, masked and priced. */
import { redactValue, type TelemetryRecord } from "@tracepatrol/kernel";
import { type Context, type Decoded, parseJson } from "./common";
import { decodeLogs } from "./logs";
import { decodeMetrics } from "./metrics";
import { decodeRequest, type OtlpSignal } from "./protobuf";
import { decodeTraces } from "./traces";

export type { Context, Decoded } from "./common";
export * from "./protobuf";
export { typedAttributes, wire } from "./wire";
export type Signal = OtlpSignal;

const DECODERS = {
  traces: decodeTraces,
  logs: decodeLogs,
  metrics: decodeMetrics,
} as const;

/** The request body as the OTLP/JSON shape. Size limits and gzip belong to whoever received the bytes. */
export function readBody(signal: Signal, bytes: Uint8Array, contentType: string): unknown {
  if (bytes.byteLength === 0) return {};
  const protobuf = /application\/(x-)?protobuf/i.test(contentType);
  try {
    const body = protobuf ? decodeRequest(signal, bytes) : parseJson(new TextDecoder().decode(bytes));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body;
  } catch (cause) {
    throw new Error(`invalid OTLP ${protobuf ? "protobuf" : "JSON"} payload`, {
      cause,
    });
  }
}

/** Parts that all the records of a resource and library point to: the same object in each. */
const SHARED = ["resourceAttributes", "instrumentationScope"];

type Body = Record<string, unknown>;
const bodyOf = (r: TelemetryRecord) => Object.values(r).find((v) => typeof v === "object") as unknown as Body;

/**
 * Content is masked. The scope is not content: it was validated, and it is how the record is routed and isolated.
 * What records share is masked once and shared again: masking it per record would multiply a small request into
 * gigabytes of work and memory.
 */
function masker() {
  const done = new Map<unknown, unknown>();
  return (record: TelemetryRecord): TelemetryRecord => {
    const body = bodyOf(record);
    const own = { ...body };
    const shared = SHARED.filter((key) => key in body);
    for (const key of shared) own[key] = null;
    const clean = redactValue({ ...record, ...wrapped(record, own) });
    const out = bodyOf(clean);
    out.scope = body.scope;
    for (const key of shared) {
      const value = body[key];
      if (!done.has(value)) done.set(value, redactValue(value));
      out[key] = done.get(value);
    }
    return clean;
  };
}

/** The record with another body under the same name. */
const wrapped = (record: TelemetryRecord, body: Body) =>
  Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, typeof value === "object" ? body : value]),
  ) as unknown as TelemetryRecord;

/** Every record that leaves here is masked: this is what gets written to the stream. */
export function decode(signal: Signal, body: unknown, context: Context): Decoded {
  const out = DECODERS[signal](body, context);
  return { ...out, records: out.records.map(masker()) };
}
