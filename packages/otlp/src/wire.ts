/**
 * Input is untrusted. Each item is checked against the official schema and rewritten into one canonical form, the
 * same for JSON and protobuf, so that nothing after this point guesses at types:
 * 64-bit integers are decimal strings, other integers and doubles are numbers, enums are numbers, ids are strings.
 * Unknown fields are ignored (OTLP requires it); a known field of the wrong type fails the item.
 */
import protobuf from "protobufjs";
import schema from "./generated/schema.json";

const root = protobuf.Root.fromJSON(schema as protobuf.INamespace);
root.resolveAll();

export type Json = Record<string, unknown>;

const TYPES = {
  Resource: "opentelemetry.proto.resource.v1.Resource",
  InstrumentationScope: "opentelemetry.proto.common.v1.InstrumentationScope",
  KeyValue: "opentelemetry.proto.common.v1.KeyValue",
  AnyValue: "opentelemetry.proto.common.v1.AnyValue",
  Span: "opentelemetry.proto.trace.v1.Span",
  LogRecord: "opentelemetry.proto.logs.v1.LogRecord",
  Metric: "opentelemetry.proto.metrics.v1.Metric",
  NumberDataPoint: "opentelemetry.proto.metrics.v1.NumberDataPoint",
  HistogramDataPoint: "opentelemetry.proto.metrics.v1.HistogramDataPoint",
  ExponentialHistogramDataPoint: "opentelemetry.proto.metrics.v1.ExponentialHistogramDataPoint",
  SummaryDataPoint: "opentelemetry.proto.metrics.v1.SummaryDataPoint",
} as const;
export type Message = keyof typeof TYPES;

/** Deeper than any real attribute, shallow enough for every later walk. */
const MAX_DEPTH = 128;
const IDS = new Set(["traceId", "spanId", "parentSpanId"]);
const INVALID = Symbol("invalid");

const RANGES: Record<string, [bigint, bigint]> = {
  int32: [-(2n ** 31n), 2n ** 31n - 1n],
  sint32: [-(2n ** 31n), 2n ** 31n - 1n],
  sfixed32: [-(2n ** 31n), 2n ** 31n - 1n],
  uint32: [0n, 2n ** 32n - 1n],
  fixed32: [0n, 2n ** 32n - 1n],
  int64: [-(2n ** 63n), 2n ** 63n - 1n],
  sint64: [-(2n ** 63n), 2n ** 63n - 1n],
  sfixed64: [-(2n ** 63n), 2n ** 63n - 1n],
  uint64: [0n, 2n ** 64n - 1n],
  fixed64: [0n, 2n ** 64n - 1n],
};

/**
 * The digits of a number that is a whole one, however it was written (`5`, `5.0`, `9.007199254740993e15`), or
 * null when it is not whole or does not fit in 64 bits. ProtoJSON allows all these forms.
 */
export function integerDigits(text: string): string | null {
  // No 64-bit integer is written this long, and the patterns below must not run on one that is.
  if (text.length > 100) return null;
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!parts) return null;
  const [, sign, whole = "", fraction = "", exponent = "0"] = parts;
  const all = whole + fraction;
  const leading = all.length - all.replace(/^0+/, "").length;
  if (leading === all.length) return "0";
  const point = whole.length + Number(exponent);
  const significant = all.replace(/0+$/, "").length;
  if (significant > point || point - leading > 20) return null;
  return `${sign}${all.slice(leading, point).padEnd(point - leading, "0")}`;
}

const DECIMAL = /^-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** The forms ProtoJSON has for a double: a number, its decimal text, or one of the three non-finite names. */
export const isDouble = (raw: unknown): boolean =>
  typeof raw === "number" || (typeof raw === "string" && (DECIMAL.test(raw) || /^(NaN|-?Infinity)$/.test(raw)));

function integer(raw: unknown, type: string): unknown {
  const readable = typeof raw === "string" || (typeof raw === "number" && Number.isSafeInteger(raw));
  const digits = readable ? integerDigits(String(raw)) : null;
  if (digits === null) return INVALID;
  const [min, max] = RANGES[type] as [bigint, bigint];
  const value = BigInt(digits);
  if (value < min || value > max) return INVALID;
  return type.endsWith("64") ? value.toString() : Number(value);
}

/** Standard or URL-safe, padded or not. `Buffer` alone drops what it cannot read, so the form is checked. */
function base64(raw: string): unknown {
  const data = raw.replace(/={1,2}$/, "");
  const alphabet = /^[A-Za-z0-9+/]*$/.test(data) || /^[A-Za-z0-9_-]*$/.test(data);
  const padded = data.length !== raw.length;
  return alphabet && data.length % 4 !== 1 && !(padded && raw.length % 4 !== 0)
    ? Buffer.from(data, "base64").toString("base64")
    : INVALID;
}

function scalar(field: protobuf.Field, raw: unknown): unknown {
  const type = field.type;
  if (type === "string") return typeof raw === "string" ? raw : INVALID;
  if (type === "bool") return typeof raw === "boolean" ? raw : INVALID;
  if (type === "double" || type === "float") return isDouble(raw) ? Number(raw) : INVALID;
  if (type === "bytes") {
    if (typeof raw !== "string") return INVALID;
    // Ids are hex and the receivers check them; other bytes are base64, in either alphabet.
    if (IDS.has(field.name)) return raw;
    return base64(raw);
  }
  return integer(raw, type);
}

function enumeration(type: protobuf.Enum, raw: unknown): unknown {
  if (typeof raw !== "string") return integer(raw, "int32");
  return Object.hasOwn(type.values, raw) ? type.values[raw] : INVALID;
}

function value(field: protobuf.Field, raw: unknown, depth: number): unknown {
  const resolved = field.resolvedType;
  if (resolved instanceof protobuf.Type) return message(resolved, raw, depth + 1);
  if (resolved instanceof protobuf.Enum) return enumeration(resolved, raw);
  return scalar(field, raw);
}

/** "Attribute keys MUST be unique": keeping one of two values would drop the other in silence. */
function repeatsKey(field: protobuf.Field, items: unknown[]): boolean {
  if (field.resolvedType?.name !== "KeyValue") return false;
  const keys = (items as Json[]).map((item) => item.key).filter(Boolean);
  return new Set(keys).size !== keys.length;
}

function message(type: protobuf.Type, raw: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return INVALID;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return INVALID;
  const out: Json = {};
  const taken = new Set<protobuf.OneOf>();
  for (const field of type.fieldsArray) {
    if (!Object.hasOwn(raw, field.name)) continue;
    const sent = (raw as Json)[field.name];
    // ProtoJSON: null is the field left out.
    if (sent === null || sent === undefined) continue;
    const oneof = field.partOf;
    if (oneof && oneof.oneof.length > 1) {
      if (taken.has(oneof)) return INVALID;
      taken.add(oneof);
    }
    let result: unknown;
    if (field.repeated) {
      if (!Array.isArray(sent)) return INVALID;
      const items = sent.map((item) => value(field, item, depth));
      result = items.includes(INVALID) || repeatsKey(field, items) ? INVALID : items;
    } else result = value(field, sent, depth);
    if (result === INVALID) return INVALID;
    out[field.name] = result;
  }
  return out;
}

/** The canonical form of one item, or null when it does not follow the schema. Left out means empty. */
export function wire(name: Message, raw: unknown): Json | null {
  const out = message(root.lookupType(TYPES[name]), raw ?? {}, 0);
  return out === INVALID ? null : (out as Json);
}

const entries = (raw: unknown): Json[] => (Array.isArray(raw) ? raw : []);

/** A canonical `AnyValue` as something to hash: the type stays, and key order does not matter. */
export function typedValue(any: Json): unknown {
  if ("arrayValue" in any)
    return {
      array: entries((any.arrayValue as Json).values).map(typedValue),
    };
  if ("kvlistValue" in any) return { kvlist: typedAttributes((any.kvlistValue as Json).values) };
  // As text: JSON has one `null` for NaN and both infinities.
  if ("doubleValue" in any) return { doubleValue: String(any.doubleValue) };
  return any;
}

export const typedAttributes = (list: unknown): Json =>
  Object.fromEntries(
    entries(list)
      .filter((item) => typeof item.key === "string" && item.key !== "")
      .map((item) => [item.key as string, typedValue((item.value ?? {}) as Json)]),
  );
