/** One record on its way from the gateway to a store: how it is written, and how large one message may be. */
import type { Envelope } from "./telemetry";

/** JSON has no big integers, and writes `null` for numbers that are not finite. Dates it writes itself. */
const written = (_key: string, value: unknown): unknown => {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  return value;
};

export const encode = (value: unknown): string => JSON.stringify(value, written);

export const encodeEnvelope = (envelope: Envelope): Uint8Array => new TextEncoder().encode(encode(envelope));

/** A message may use all of the queue's 8 MB but a margin for the protocol. */
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024 - 64 * 1024;
