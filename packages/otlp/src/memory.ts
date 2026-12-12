/** The GenAI memory span: `gen_ai.memory.records` of a write operation become memory records. */
import type { Attributes, MemoryRecord } from "@tracepatrol/kernel";
import { canonicalJson, IDENTIFIER_REASON, type Json, parseJson, text, unsafeIdentifier } from "./common";

const WRITES = new Set(["create_memory", "update_memory", "upsert_memory"]);
const MAX_ID = 256;
const MAX_CONTEXT = 512;
const MAX_TEXT = 32_000;
const MAX_TAGS = 32;
const MAX_TAG = 128;
const DEFAULT_CONTEXT = "gen_ai.memory.records";

export type MemoryOutcome = { records: MemoryRecord[] } | { reason: string };

function parse(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return null;
  try {
    const parsed = parseJson(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The distinct tags, or null when they are not a list of strings within the limits: nothing is dropped. */
function tagsOf(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((tag) => typeof tag === "string")) return null;
  const tags = [...new Set(raw.map((tag: string) => tag.trim()))].filter((tag) => tag !== "");
  return tags.length <= MAX_TAGS && tags.every((tag) => tag.length <= MAX_TAG) ? tags : null;
}

function isoDate(raw: unknown): Date | null {
  const millis = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(millis) ? new Date(millis) : null;
}

const MALFORMED = {
  reason:
    "a memory record is over a limit (id 256, content 32000, context 512, 32 tags of 128) or has a malformed field",
};

const isMap = (value: unknown): boolean => value !== null && typeof value === "object" && !Array.isArray(value);

export function memoryFromSpan(input: {
  scope: string;
  operation: string | null;
  attributes: Attributes;
  /** The same attributes with their types: ids and tags are text only when sent as text. */
  fields: Attributes;
  traceId: string;
  spanId: string;
  endedAt: Date;
}): MemoryOutcome {
  const raw = input.attributes["gen_ai.memory.records"];
  if (!input.operation || !WRITES.has(input.operation) || raw === undefined) return { records: [] };
  const given = input.fields["gen_ai.memory.store.id"];
  if (given !== undefined && text(given) !== input.scope)
    return { reason: "gen_ai.memory.store.id must equal the scope" };
  const parsed = parse(raw);
  if (!parsed)
    return {
      reason: "gen_ai.memory.records must be an array of memory records",
    };
  const session = text(input.fields["gen_ai.conversation.id"]) ?? text(input.fields["session.id"]);
  // The records as sent, type by type: `parsed` has the exact values, where large integers are already text.
  const sent = input.fields["gen_ai.memory.records"];
  const typed = (typeof sent === "string" ? JSON.parse(sent) : (sent ?? [])) as unknown[];

  const records: MemoryRecord[] = [];
  // All or nothing: a rejected span is counted, an item left out of an accepted one would not be.
  const unusable = {
    reason: "every item of gen_ai.memory.records needs content",
  };
  for (const [index, item] of parsed.entries()) {
    if (item === null || typeof item !== "object") return unusable;
    const record = item as Json;
    const content =
      typeof record.content === "string"
        ? record.content.trim()
        : record.content == null
          ? ""
          : canonicalJson(record.content);
    if (content === "") return unusable;
    if (record.metadata !== undefined && !isMap(record.metadata)) return MALFORMED;
    const { tags: _tags, context: _context, occurredAt: _occurredAt, ...metadata } = (record.metadata ?? {}) as Json;
    const asSent = (isMap(typed[index]) ? typed[index] : {}) as Json;
    const { tags, context, occurredAt } = (isMap(asSent.metadata) ? asSent.metadata : {}) as Json;
    const id = text(asSent.id);
    if (unsafeIdentifier(id)) return { reason: IDENTIFIER_REASON };
    const kept = tagsOf(tags);
    const at = occurredAt === undefined ? input.endedAt : isoDate(occurredAt);
    // Only a left out id gets a made-up one: a wrong one would create a second document.
    if (
      (asSent.id !== undefined && asSent.id !== null && id === null) ||
      !kept ||
      !at ||
      (context !== undefined && typeof context !== "string") ||
      (text(context)?.length ?? 0) > MAX_CONTEXT ||
      (id?.length ?? 0) > MAX_ID ||
      content.length > MAX_TEXT
    )
      return MALFORMED;
    records.push({
      scope: input.scope,
      documentId: id ?? `span:${input.traceId}:${input.spanId}:${index}`,
      content,
      context: text(context) ?? DEFAULT_CONTEXT,
      tags: kept,
      occurredAt: at,
      sessionId: session,
      metadata,
    });
  }
  return records.length > 0 ? { records } : unusable;
}
