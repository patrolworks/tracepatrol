/** One record on its way from the gateway to the stores, and how it is written to the stream. */
import { type Envelope, encode, type TelemetryRecord } from "@tracepatrol/kernel";

export {
  type Envelope,
  encodeEnvelope,
  MAX_MESSAGE_BYTES,
} from "@tracepatrol/kernel";

type Fields = Record<string, unknown>;

const dates = (target: Fields, ...keys: string[]): void => {
  for (const key of keys) target[key] = new Date(target[key] as string);
};

const integers = (target: Fields, ...keys: string[]): void => {
  for (const key of keys) if (target[key] !== null) target[key] = BigInt(target[key] as string);
};

/**
 * Dates and big integers come back by the fields of each kind, never by marks inside the JSON: an attribute that
 * looks like one stays what it is.
 */
const REVIVE: Record<TelemetryRecord["kind"], (record: Fields) => void> = {
  span: ({ span }) => {
    const s = span as Fields;
    dates(s, "startedAt", "endedAt");
    for (const event of s.events as Fields[]) dates(event, "time");
    integers(s.cost as Fields, "usdMicros");
  },
  log: ({ log }) => dates(log as Fields, "time"),
  evaluation: ({ evaluation }) => dates(evaluation as Fields, "time"),
  metric: ({ point }) => {
    const p = point as Fields;
    integers(p, "startTimeUnixNano", "timeUnixNano", "intValue", "count");
    const counts = p.bucketCounts as string[] | null;
    if (counts) p.bucketCounts = counts.map(BigInt);
    for (const exemplar of p.exemplars as Fields[]) integers(exemplar, "timeUnixNano", "intValue");
  },
  memory: ({ memory }) => dates(memory as Fields, "occurredAt"),
};

/** Throws on bytes that are not a message. */
export function decodeEnvelope(bytes: Uint8Array): Envelope {
  const envelope = JSON.parse(new TextDecoder().decode(bytes));
  const kind = envelope?.record?.kind;
  if (!Object.hasOwn(REVIVE, kind)) throw new Error("not a telemetry message");
  dates(envelope, "acceptedAt");
  REVIVE[kind as TelemetryRecord["kind"]](envelope.record);
  return envelope as Envelope;
}

const scopeOf = (record: TelemetryRecord): string => {
  switch (record.kind) {
    case "span":
      return record.span.scope;
    case "log":
      return record.log.scope;
    case "evaluation":
      return record.evaluation.scope;
    case "metric":
      return record.point.scope;
    case "memory":
      return record.memory.scope;
  }
};

export const subjectOf = (record: TelemetryRecord): string => `telemetry.${record.kind}.${scopeOf(record)}`;

/** The same record gives the same id, so an immediate resend is not stored twice in the stream. */
export const messageId = (record: TelemetryRecord): string =>
  new Bun.CryptoHasher("sha256").update(`${subjectOf(record)}\n${encode(record)}`).digest("hex");
