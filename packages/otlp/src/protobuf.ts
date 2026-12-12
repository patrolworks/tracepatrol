/**
 * OTLP/HTTP protobuf, from the official `.proto` files (opentelemetry-proto, pinned in README.md) compiled to
 * static code in `src/generated/` (`bun run generate`). Decoding returns the OTLP/JSON shape
 * (https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding), so the receivers handle one shape only:
 * camelCase fields, trace and span ids as lowercase hex, other bytes as base64, 64-bit integers as decimal strings,
 * enums as numbers.
 */
import { google, opentelemetry } from "./generated/otlp.js";

const collector = opentelemetry.proto.collector;

export type OtlpSignal = "traces" | "logs" | "metrics";

const HEX_ID_FIELDS = new Set(["traceId", "spanId", "parentSpanId"]);

const TO_OBJECT = {
  longs: String,
  enums: Number,
  defaults: false,
  arrays: false,
  oneofs: false,
} as const;

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** protobufjs leaves bytes as Uint8Array: ids become hex, every other bytes field base64 (OTLP/JSON rules). */
function toJsonShape(value: unknown, key?: string): unknown {
  if (value instanceof Uint8Array) {
    return key && HEX_ID_FIELDS.has(key) ? hex(value) : Buffer.from(value).toString("base64");
  }
  if (Array.isArray(value)) return value.map((item) => toJsonShape(item));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = toJsonShape(v, k);
    return out;
  }
  return value;
}

export function decodeTracesRequest(bytes: Uint8Array): Record<string, unknown> {
  const type = collector.trace.v1.ExportTraceServiceRequest;
  return toJsonShape(type.toObject(type.decode(bytes), TO_OBJECT)) as Record<string, unknown>;
}

export function decodeLogsRequest(bytes: Uint8Array): Record<string, unknown> {
  const type = collector.logs.v1.ExportLogsServiceRequest;
  return toJsonShape(type.toObject(type.decode(bytes), TO_OBJECT)) as Record<string, unknown>;
}

export function decodeMetricsRequest(bytes: Uint8Array): Record<string, unknown> {
  const type = collector.metrics.v1.ExportMetricsServiceRequest;
  return toJsonShape(type.toObject(type.decode(bytes), TO_OBJECT)) as Record<string, unknown>;
}

export function decodeRequest(signal: OtlpSignal, bytes: Uint8Array): Record<string, unknown> {
  if (signal === "traces") return decodeTracesRequest(bytes);
  if (signal === "logs") return decodeLogsRequest(bytes);
  return decodeMetricsRequest(bytes);
}

/** The export response; `partialSuccess` only when something was rejected. */
export function encodeExportResponse(
  signal: OtlpSignal,
  partial?: { rejected: number; errorMessage?: string },
): Uint8Array {
  // A message with nothing rejected is a warning, which OTLP allows.
  const partialSuccess =
    partial && (partial.rejected > 0 || partial.errorMessage)
      ? { errorMessage: partial.errorMessage ?? "" }
      : undefined;
  if (signal === "traces") {
    return collector.trace.v1.ExportTraceServiceResponse.encode({
      partialSuccess: partialSuccess && {
        ...partialSuccess,
        rejectedSpans: partial?.rejected,
      },
    }).finish();
  }
  if (signal === "logs") {
    return collector.logs.v1.ExportLogsServiceResponse.encode({
      partialSuccess: partialSuccess && {
        ...partialSuccess,
        rejectedLogRecords: partial?.rejected,
      },
    }).finish();
  }
  return collector.metrics.v1.ExportMetricsServiceResponse.encode({
    partialSuccess: partialSuccess && {
      ...partialSuccess,
      rejectedDataPoints: partial?.rejected,
    },
  }).finish();
}

/** `google.rpc.Status`, the body OTLP/HTTP requires for a failed protobuf request. */
export function encodeStatus(status: { code: number; message: string }): Uint8Array {
  return google.rpc.Status.encode({
    code: status.code,
    message: status.message,
  }).finish();
}

export function decodeStatus(bytes: Uint8Array): {
  code: number;
  message: string;
} {
  const status = google.rpc.Status.decode(bytes);
  return { code: status.code, message: status.message };
}

/** Encoders for tests and clients: OTLP/JSON-shaped object in, protobuf out. */
export function encodeRequest(signal: OtlpSignal, payload: Record<string, unknown>): Uint8Array {
  const plain = fromJsonShape(payload) as Record<string, unknown>;
  if (signal === "traces") {
    const type = collector.trace.v1.ExportTraceServiceRequest;
    return type.encode(type.fromObject(plain)).finish();
  }
  if (signal === "logs") {
    const type = collector.logs.v1.ExportLogsServiceRequest;
    return type.encode(type.fromObject(plain)).finish();
  }
  const type = collector.metrics.v1.ExportMetricsServiceRequest;
  return type.encode(type.fromObject(plain)).finish();
}

/** The inverse of `toJsonShape`: hex ids back to bytes (protobufjs `fromObject` reads base64 strings itself). */
function fromJsonShape(value: unknown, key?: string): unknown {
  if (typeof value === "string" && key && HEX_ID_FIELDS.has(key)) {
    return Buffer.from(value, "hex");
  }
  if (Array.isArray(value)) return value.map((item) => fromJsonShape(item));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = fromJsonShape(v, k);
    return out;
  }
  return value;
}
