import { queryWords, type Recalled, type RecallQuery } from "@tracepatrol/kernel";
import type { SQL } from "bun";

type RecallRow = {
  document_key: string;
  content: string;
  tags: string[];
  session_key: string | null;
  occurred_at: Date;
  score: number;
  kind: string | null;
  proof_count: number;
};

/** The actual parameterized statement, shared with its execution-plan test. */
export function recallStatement(sql: SQL, query: RecallQuery) {
  const words = queryWords(query.query);
  return sql<RecallRow[]>`
    with eligible as (
      select d.*,
        (select substring(tag from 6) from jsonb_array_elements_text(d.tags) as tag
         where tag like 'kind:%' order by tag limit 1) as kind,
        case
          when nullif(btrim(d.metadata->>'cause_id'), '') is not null
            then jsonb_build_array('cause', d.metadata->>'cause_id')
          when d.tags ? 'kind:finding' and nullif(btrim(d.metadata->>'location'), '') is not null
            and nullif(btrim(d.metadata->>'category'), '') is not null
            and nullif(btrim(d.metadata->>'summary'), '') is not null
            then jsonb_build_array('finding', d.metadata->>'category', btrim(d.metadata->>'location'),
              lower(regexp_replace(btrim(d.metadata->>'summary'), '[[:space:]]+', ' ', 'g')))
          else jsonb_build_array('document', d.document_key)
        end as cause,
        (select count(*) from jsonb_array_elements_text(${JSON.stringify(words)}::text::jsonb) as word
          where position(word in lower(d.content || ' ' || d.context)) > 0)::float8 / greatest(${words.length}::int, 1) as score
      from memory_documents d
      where d.scope_id = ${query.scope}
        and d.tags @> ${JSON.stringify(query.tags)}::text::jsonb
        and not (d.tags ?| array['kind:ci-resolved', 'kind:ci-superseded'])
        and (not (d.tags ? 'kind:ci-failure') or d.document_key = (
          select c.document_key from memory_documents c
          where c.scope_id = d.scope_id and c.ci_key = d.ci_key
            and c.ci_key <> ''
            and case when jsonb_typeof(c.metadata->'ci_sequence') = 'number'
              then (c.metadata->>'ci_sequence')::numeric > 0
                and (c.metadata->>'ci_sequence')::numeric = trunc((c.metadata->>'ci_sequence')::numeric)
              else false end
            and c.tags ?| array['kind:ci-failure', 'kind:ci-resolved', 'kind:ci-superseded']
          order by (c.metadata->>'ci_sequence')::numeric desc, c.occurred_at desc, c.document_key desc
          limit 1
        ))
    ), proofs as (
      select cause, greatest(1, count(distinct nullif(btrim(metadata->>'issue'), '')))::int as proof_count
      from eligible group by cause
    ), best as (
      select distinct on (cause) * from eligible
      order by cause, occurred_at desc, score desc, document_key
    )
    select best.*, proofs.proof_count from best join proofs using (cause)
    order by proofs.proof_count desc, occurred_at desc, score desc, document_key limit ${query.limit}
  `;
}

/** Resolve current CI from the whole scope before applying filters or ranking its evidence. */
export function recallDocuments(sql: SQL): (query: RecallQuery) => Promise<Recalled[]> {
  return async (query) => {
    const rows = await recallStatement(sql, query);
    return rows.map((row) => ({
      scope: query.scope,
      documentId: row.document_key,
      text: row.content,
      tags: row.tags,
      sessionId: row.session_key,
      occurredAt: row.occurred_at,
      score: Math.round(row.score * 1000) / 1000,
      kind: row.kind,
      proofCount: row.proof_count,
    }));
  };
}
