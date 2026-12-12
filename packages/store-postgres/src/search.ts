/** Reads: scopes, the documents, and the search over them used when no index answers. */
import type { MemoryRecord } from "@tracepatrol/kernel";
import type { SQL } from "bun";
import type { AcceptedMemory } from "./memory";

export class InvalidCursorError extends Error {
  override name = "InvalidCursorError";
}

export type ListMemories = {
  scopes: readonly string[];
  tags?: readonly string[];
  sessionId?: string | null;
  limit: number;
  cursor?: string;
};

export type ListedMemory = {
  scope: string;
  documentId: string;
  content: string;
  context: string;
  tags: string[];
  occurredAt: Date;
  sessionId: string | null;
  revision: number;
};

const isMemoryCursor = (v: unknown): v is [string, string, string] =>
  Array.isArray(v) &&
  v.length === 3 &&
  v.every((x) => typeof x === "string") &&
  !Number.isNaN(Date.parse(v[0] as string));

function decodeMemoryCursor(raw: string | undefined): [Date, string, string] | null {
  if (raw === undefined) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString());
    if (isMemoryCursor(parsed)) return [new Date(parsed[0]), parsed[1], parsed[2]];
  } catch {}
  throw new InvalidCursorError("invalid cursor");
}

const encodeMemoryCursor = (at: Date, scope: string, documentId: string): string =>
  Buffer.from(JSON.stringify([at.toISOString(), scope, documentId])).toString("base64url");

type Document = {
  scope_id: string;
  document_key: string;
  content: string;
  context: string;
  tags: string[];
  occurred_at: Date;
  session_key: string | null;
  metadata: MemoryRecord["metadata"];
  accepted_at: Date;
};

/** A list as one parameter: no value is ever written into the statement. */
const list = (values: readonly string[]) => JSON.stringify(values);

export const search = (sql: SQL) => ({
  async listScopes(slugs: readonly string[]): Promise<{ slug: string; name: string }[]> {
    const rows: { slug: string; name: string }[] = await sql`
      select id as slug, name from scopes
      where id in (select jsonb_array_elements_text(${list(slugs)}::text::jsonb))
      order by id`;
    return rows.map(({ slug, name }) => ({ slug, name }));
  },

  async allScopes(): Promise<{ slug: string; name: string }[]> {
    return await sql`select id as slug, name from scopes order by id`;
  },

  /** Every credential with its grants; never its hash. */
  async listCredentials(): Promise<
    {
      id: string;
      principal: string;
      createdAt: Date;
      revokedAt: Date | null;
      grants: { scope: string; role: string }[];
    }[]
  > {
    const rows: Record<string, unknown>[] = await sql`
      select c.id, c.principal, c.created_at, c.revoked_at,
        coalesce(
          jsonb_agg(jsonb_build_object('scope', g.scope_id, 'role', g.role) order by g.scope_id, g.role)
            filter (where g.scope_id is not null),
          '[]'
        ) as grants
      from credentials c left join grants g on g.credential_id = c.id
      group by c.id order by c.created_at, c.id`;
    return rows.map((row) => ({
      id: row.id as string,
      principal: row.principal as string,
      createdAt: row.created_at as Date,
      revokedAt: (row.revoked_at as Date | null) ?? null,
      grants: row.grants as { scope: string; role: string }[],
    }));
  },

  /** In id order, after `after`: to send every document to an index again. */
  async documentsOf(scope: string, after: string | null, limit: number): Promise<AcceptedMemory[]> {
    const rows: Document[] = await sql`
      select * from memory_documents
      where scope_id = ${scope} and (${after}::text is null or document_key > ${after}::text)
      order by document_key
      limit ${limit}`;
    return rows.map((row) => ({
      acceptedAt: row.accepted_at,
      memory: {
        scope: row.scope_id,
        documentId: row.document_key,
        content: row.content,
        context: row.context,
        tags: row.tags,
        occurredAt: row.occurred_at,
        sessionId: row.session_key,
        metadata: row.metadata,
      },
    }));
  },

  /** Paginated documents and index health restricted strictly to the requested scopes. */
  async listMemories(query: ListMemories): Promise<{
    memories: ListedMemory[];
    nextCursor: string | null;
  }> {
    if (!query.scopes.length) {
      return { memories: [], nextCursor: null };
    }
    const position = decodeMemoryCursor(query.cursor);
    const tags = query.tags ?? [];
    const sessionId = query.sessionId ?? null;
    const afterAt = position?.[0] ?? null;
    const afterScope = position?.[1] ?? null;
    const afterDoc = position?.[2] ?? null;

    const docRows: {
      scope_id: string;
      document_key: string;
      content: string;
      context: string;
      tags: string[];
      occurred_at: Date;
      session_key: string | null;
      revision: string | number;
    }[] = await sql`
      select d.scope_id, d.document_key, d.content, d.context, d.tags, d.occurred_at, d.session_key, d.revision
      from memory_documents d
      where d.scope_id in (select jsonb_array_elements_text(${list(query.scopes)}::text::jsonb))
        and d.tags @> ${list(tags)}::text::jsonb
        and (${sessionId}::text is null or d.session_key = ${sessionId}::text)
        and (${afterAt}::timestamptz is null or (d.occurred_at, d.scope_id, d.document_key) < (${afterAt}::timestamptz, ${afterScope}::text, ${afterDoc}::text))
      order by d.occurred_at desc, d.scope_id desc, d.document_key desc
      limit ${query.limit + 1}`;

    const page = docRows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      memories: page.map((row) => ({
        scope: row.scope_id,
        documentId: row.document_key,
        content: row.content,
        context: row.context,
        tags: row.tags,
        occurredAt: row.occurred_at,
        sessionId: row.session_key,
        revision: Number(row.revision),
      })),
      nextCursor:
        docRows.length > query.limit && last
          ? encodeMemoryCursor(last.occurred_at, last.scope_id, last.document_key)
          : null,
    };
  },
});
