/** OTLP/JSON values into plain ones, and what the three signals share. */
import { type Attributes, holdsSecret, redactText, type TelemetryRecord } from "@tracepatrol/kernel";
import { integerDigits, isDouble, type Json, typedAttributes, wire } from "./wire";

export type { Json } from "./wire";

export type Context = {
  /** The scope of a resource, or null when it cannot be told. */
  scopeFor(resource: Attributes): string | null;
  now: Date;
};

export type Decoded = {
  records: TelemetryRecord[];
  origins: number[];
  rejected: number;
  message: string | null;
};

const SCOPE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class Collector {
  readonly records: TelemetryRecord[] = [];
  /** For each record, the item of the request it came from: one span can make several. */
  readonly origins: number[] = [];
  private item = 0;
  private rejected = 0;
  private readonly reasons = new Set<string>();

  /** The records added from here on belong to another item. */
  next(): void {
    this.item += 1;
  }

  add(record: TelemetryRecord): void {
    this.records.push(record);
    this.origins.push(this.item);
  }

  reject(reason: string, count = 1): void {
    this.rejected += count;
    this.reasons.add(reason);
  }

  done(): Decoded {
    const message = this.reasons.size > 0 ? [...this.reasons].slice(0, 5).join("; ") : null;
    return {
      records: this.records,
      origins: this.origins,
      rejected: this.rejected,
      message,
    };
  }
}

const isMap = (raw: unknown): raw is Json => raw !== null && typeof raw === "object" && !Array.isArray(raw);

/** A list inside a canonical item. */
export const objects = (raw: unknown): Json[] => (Array.isArray(raw) ? raw.filter(isMap) : []);

export const object = (raw: unknown): Json => (isMap(raw) ? raw : {});

export const MALFORMED = "a field does not follow the OTLP schema";

/** A list of the envelope. Left out or null is empty; what is not a list of objects is counted. */
export function listed(raw: unknown, out: Collector): Json[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    out.reject(MALFORMED);
    return [];
  }
  return raw.filter((item): item is Json => {
    if (isMap(item)) return true;
    out.reject(MALFORMED);
    return false;
  });
}

/**
 * JSON with its numbers intact: a whole number too large for a double is read as its digits, which OTLP/JSON also
 * accepts, and a fraction a double would round to a whole number stays as it was written.
 */
export function parseJson(text: string): unknown {
  return JSON.parse(text, (_key, value, context?: { source: string }) => {
    if (typeof value !== "number" || !context) return value;
    const digits = integerDigits(context.source);
    if (digits !== null) return Number.isSafeInteger(value) ? value : (digits as unknown);
    return Number.isInteger(value) ? context.source : value;
  });
}

/**
 * An identifier decides what is the same record. Masking one would merge different things under one key, so a
 * record whose identifier carries a secret is refused.
 */
export const unsafeIdentifier = (...ids: (string | null)[]): boolean =>
  ids.some((id) => id !== null && redactText(id) !== id);

export const IDENTIFIER_REASON = "an identifier (session, response or document id) carries a secret";

function utf32(data: Buffer, bigEndian: boolean): string {
  let out = "";
  for (let i = 0; i + 4 <= data.length; i += 4) {
    const code = bigEndian ? data.readUInt32BE(i) : data.readUInt32LE(i);
    if (code <= 0x10ffff) out += String.fromCodePoint(code);
  }
  return out;
}

/** The text these bytes may be, in each encoding that is recognized. */
function readings(data: Buffer): string[] {
  const latin1 = data.toString("latin1");
  const out = [data.toString("utf8"), latin1];
  // UTF-16 and UTF-32 cannot write a letter of a secret without a zero byte.
  if (data.includes(0)) {
    const even = data.subarray(0, data.length - (data.length % 2));
    out.push(
      even.toString("utf16le"),
      Buffer.from(even).swap16().toString("utf16le"),
      utf32(data, false),
      utf32(data, true),
      latin1.replaceAll("\0", ""),
    );
  }
  return out;
}

/**
 * Base64 hides a secret from the mask, so bytes are read as text. Bytes that hold one are dropped whole.
 * Compressed, encrypted and other encodings are not opened.
 */
function maskedBytes(encoded: string): string {
  const data = Buffer.from(encoded, "base64");
  return readings(data).some(holdsSecret) ? "[redacted]" : encoded;
}

/** A value of a canonical `AnyValue`. An int64 stays a number while it is exact, a decimal string beyond. */
export function anyValue(raw: unknown): unknown {
  const value = object(raw);
  if ("stringValue" in value) return value.stringValue;
  if ("boolValue" in value) return value.boolValue;
  if ("intValue" in value) {
    const exact = Number(value.intValue);
    return Number.isSafeInteger(exact) ? exact : value.intValue;
  }
  if ("doubleValue" in value) return value.doubleValue;
  if ("bytesValue" in value) return maskedBytes(value.bytesValue as string);
  if ("arrayValue" in value) return objects(object(value.arrayValue).values).map(anyValue);
  if ("kvlistValue" in value) return attributes(object(value.kvlistValue).values);
  return undefined;
}

export function attributes(raw: unknown): Attributes {
  const out: [string, unknown][] = [];
  for (const item of objects(raw)) {
    if (typeof item.key !== "string" || item.key === "") continue;
    const value = anyValue(item.value);
    if (value !== undefined) out.push([item.key, value]);
  }
  // `fromEntries` defines each key, `__proto__` included: the map stays a plain map.
  return Object.fromEntries(out);
}

/** Stands for a value that is neither text nor a number: whoever reads a field sees something it cannot use. */
const OTHER: object = Object.freeze({});

function fieldValue(raw: unknown): unknown {
  const value = object(raw);
  if ("intValue" in value) {
    const exact = Number(value.intValue);
    return Number.isSafeInteger(exact) ? exact : OTHER;
  }
  if ("bytesValue" in value) return OTHER;
  if ("arrayValue" in value) return objects(object(value.arrayValue).values).map(fieldValue);
  if ("kvlistValue" in value) return fields(object(value.kvlistValue).values);
  return anyValue(value);
}

/**
 * The attributes as the semantic fields read them. `attributes` is what gets stored, where bytes and large
 * integers become text; here a string is only what was sent as a string.
 */
export function fields(raw: unknown): Attributes {
  const out: [string, unknown][] = [];
  for (const item of objects(raw)) {
    if (typeof item.key !== "string" || item.key === "") continue;
    const value = fieldValue(item.value);
    if (value !== undefined) out.push([item.key, value]);
  }
  return Object.fromEntries(out);
}

/** One of these keys came with a value that is not a string. */
export const sentButNotText = (read: Attributes, keys: string[]): boolean =>
  keys.some((key) => read[key] !== undefined && typeof read[key] !== "string");

/** Only what was sent as an integer: a token count is one, whatever a double or a string may say. */
export function integers(raw: unknown): Attributes {
  return Object.fromEntries(
    objects(raw)
      .filter((item) => "intValue" in object(item.value))
      .map((item) => [item.key as string, fieldValue(item.value)]),
  );
}

export const SESSION_KEYS = ["gen_ai.conversation.id", "session.id"];

export function scopeOf(resource: Attributes, context: Context): string | null {
  const scope = context.scopeFor(resource);
  return scope !== null && SCOPE.test(scope) ? scope : null;
}

export const SCOPE_REASON = "missing or invalid scope (resource service.namespace)";

/** Where an item came from. `identity` are hashes that keep the OTLP types. */
export type Origin = {
  scope: string;
  resource: Attributes;
  resourceFields: Attributes;
  library: { name: string; version: string; attributes: Attributes };
  identity: { resource: string; library: string };
};

/** Copied into every record of its group, so it cannot be long: names, not content. */
const MAX_SHARED_NAME = 1024;
const TOO_LONG = "a service, environment or instrumentation name is too long";

function originOf(resourceRaw: unknown, libraryRaw: unknown, context: Context): Origin | string {
  const resource = wire("Resource", resourceRaw);
  const library = wire("InstrumentationScope", libraryRaw);
  if (!resource || !library) return MALFORMED;
  const resourceFields = fields(resource.attributes);
  const scope = scopeOf(resourceFields, context);
  if (!scope) return SCOPE_REASON;
  const shared = [
    resourceFields["service.name"],
    resourceFields["deployment.environment.name"],
    library.name,
    library.version,
  ];
  if (shared.some((v) => typeof v === "string" && v.length > MAX_SHARED_NAME)) return TOO_LONG;
  const named = {
    name: text(library.name) ?? "",
    version: text(library.version) ?? "",
  };
  return {
    scope,
    resource: attributes(resource.attributes),
    resourceFields,
    library: { ...named, attributes: attributes(library.attributes) },
    // Hashed here, once: every record of the group puts these in its identity.
    identity: {
      resource: identity(typedAttributes(resource.attributes)),
      library: identity({
        ...named,
        attributes: typedAttributes(library.attributes),
      }),
    },
  };
}

/**
 * The envelope the three signals share: resource, instrumentation scope, items. `each` gets every item with its
 * origin, or with the reason its whole group is refused.
 */
export function walk(
  body: unknown,
  names: { resources: string; scopes: string; items: string },
  context: Context,
  out: Collector,
  each: (item: Json, origin: Origin | string) => void,
): void {
  for (const group of listed(object(body)[names.resources], out))
    for (const scoped of listed(group[names.scopes], out)) {
      const origin = originOf(group.resource, scoped.scope, context);
      for (const item of listed(scoped[names.items], out)) {
        out.next();
        each(item, origin);
      }
    }
}

export const text = (raw: unknown): string | null => (typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null);

export const serviceOf = (resource: Attributes): string => text(resource["service.name"]) ?? "unknown";

/** A finite number, or null. Only a number or its decimal text is one. */
export function number(raw: unknown): number | null {
  if (!isDouble(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** A count is a whole number, not negative, and small enough to be exact. */
export function count(raw: unknown): number | null {
  const digits = typeof raw === "string" ? integerDigits(raw) : raw;
  const value = typeof digits === "number" || typeof digits === "string" ? Number(digits) : null;
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Nothing later than this fits the nanosecond columns of the store. */
const TOO_LATE = BigInt(Date.UTC(2262, 0, 1)) * 1_000_000n;

/** Unix nanoseconds as digits, every one of them. Zero and times from 2262 on are "not sent". */
export function nanos(raw: unknown): string | null {
  return typeof raw === "string" && /^[1-9]\d*$/.test(raw) && BigInt(raw) < TOO_LATE ? raw : null;
}

/** Unix nanoseconds, to the millisecond. */
export function time(raw: unknown): Date | null {
  const digits = nanos(raw);
  if (digits === null) return null;
  const millis = Number(BigInt(digits) / 1_000_000n);
  return millis > 0 ? new Date(millis) : null;
}

function hexId(raw: unknown, length: number): string | null {
  if (typeof raw !== "string" || raw.length !== length || !/^[0-9a-fA-F]+$/.test(raw)) return null;
  return /^0+$/.test(raw) ? null : raw.toLowerCase();
}

/** Sent, and not the right number of hex digits. Empty means there is none. */
export const malformedId = (raw: unknown, length: 16 | 32): boolean =>
  typeof raw === "string" && raw !== "" && !(raw.length === length && /^[0-9a-fA-F]+$/.test(raw));

export const traceId = (raw: unknown): string | null => hexId(raw, 32);
export const spanId = (raw: unknown): string | null => hexId(raw, 16);

/** Key order does not change what was said. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const map = value as Json;
    return `{${Object.keys(map)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(map[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export const identity = (...parts: unknown[]): string =>
  new Bun.CryptoHasher("sha256").update(canonicalJson(parts)).digest("hex").slice(0, 32);
