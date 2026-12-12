import type { MemoryRecord } from "@tracepatrol/kernel";
import type { SQL } from "bun";

export type AcceptedMemory = { acceptedAt: Date; memory: MemoryRecord };

/** Postgres holds no NUL byte, in text or in JSON. */
const clean = <T>(value: T): T => {
  if (typeof value === "string") return value.replaceAll("\u0000", "") as T;
  if (Array.isArray(value)) return value.map(clean) as T;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, member]) => [clean(key), clean(member)])) as T;
  return value;
};

export const memory = (sql: SQL) => ({
  /** Idempotent by (scope, document). A message accepted earlier never replaces one accepted later. */
  async saveMemory(items: readonly AcceptedMemory[]) {
    await sql.begin(async (tx) => {
      for (const { acceptedAt, memory: m } of items) {
        await tx`insert into memory_documents
            (scope_id, document_key, content, context, tags, occurred_at, session_key, metadata, accepted_at)
          values (${m.scope}, ${m.documentId}, ${clean(m.content)}, ${clean(m.context)},
            ${JSON.stringify(clean(m.tags))}::text::jsonb, ${m.occurredAt}, ${m.sessionId},
            ${JSON.stringify(clean(m.metadata))}::text::jsonb, ${acceptedAt})
          on conflict (scope_id, document_key) do update set
            content = excluded.content, context = excluded.context, tags = excluded.tags,
            occurred_at = excluded.occurred_at, session_key = excluded.session_key,
            metadata = excluded.metadata, accepted_at = excluded.accepted_at
          where excluded.accepted_at >= memory_documents.accepted_at`;
      }
    });
  },
});
