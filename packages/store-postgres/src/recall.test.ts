import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { testDatabase } from "../../../contract/database/testing";
import { connectPostgres } from "./index";
import { recallDocuments, recallStatement } from "./recall";

describe("recall documents", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let sql: SQL;
  let store: ReturnType<typeof connectPostgres>;
  let scope: string;
  beforeAll(async () => {
    db = await testDatabase();
    sql = db.sql;
    store = connectPostgres(db.url);
    await store.migrate();
  });
  afterAll(async () => {
    await store?.close();
    await db?.drop();
  });
  const setup = async () => {
    scope = `s${crypto.randomUUID().slice(0, 8)}`;
    await store.saveScope(scope, {}, "operator");
  };
  const put = async (
    id: string,
    options: {
      tags?: string[];
      metadata?: Record<string, string | number>;
      text?: string;
      day?: number;
      accepted?: number;
    } = {},
  ) => {
    await store.saveMemory([
      {
        acceptedAt: new Date(Date.UTC(2026, 0, options.accepted ?? 1)),
        memory: {
          scope,
          documentId: id,
          content: options.text ?? id,
          context: "",
          tags: options.tags ?? ["kind:finding", "phase:plan"],
          occurredAt: new Date(Date.UTC(2026, 0, options.day ?? 1)),
          sessionId: null,
          metadata: options.metadata ?? {},
        },
      },
    ]);
  };
  const ask = (query = "words", tags = ["phase:plan"]) => recallDocuments(sql)({ scope, query, tags, limit: 50 });
  const finding = (issue: string) => ({
    issue,
    category: "bug",
    location: "a.ts:1",
    summary: "same cause",
  });
  test("one line per cause, counting distinct issues", async () => {
    await setup();
    for (const [id, issue] of [
      ["a", "7"],
      ["b", "7"],
      ["c", "9"],
    ] as const)
      await put(id, { metadata: finding(issue) });
    expect(await ask()).toHaveLength(1);
    expect((await ask())[0]?.proofCount).toBe(2);
  });
  test("phase tags are all required", async () => {
    await setup();
    await put("a", { tags: ["kind:finding", "phase:build"] });
    expect(await ask()).toEqual([]);
  });
  test("only the latest unresolved CI failure of a key appears", async () => {
    await setup();
    await put("a", {
      tags: ["kind:ci-failure", "phase:plan"],
      metadata: { ci_key: "x", ci_sequence: 1 },
    });
    await put("b", {
      tags: ["kind:ci-resolved", "phase:plan"],
      metadata: { ci_key: "x", ci_sequence: 2 },
    });
    expect(await ask()).toEqual([]);
    await put("c", {
      tags: ["kind:ci-failure", "phase:plan"],
      metadata: { ci_key: "x", ci_sequence: 3 },
    });
    expect((await ask()).map((x) => x.documentId)).toEqual(["c"]);
  });
  test("a resolution outside the asked tags still suppresses the failure", async () => {
    await setup();
    await put("a", {
      tags: ["kind:ci-failure", "phase:build"],
      metadata: { ci_key: "x", ci_sequence: 1 },
    });
    await put("b", {
      tags: ["kind:ci-resolved"],
      metadata: { ci_key: "x", ci_sequence: 2 },
    });
    expect(await ask("words", ["phase:build"])).toEqual([]);
  });
  test("ranking is proof, then recency, then words", async () => {
    await setup();
    await put("a", { metadata: finding("7") });
    await put("b", { metadata: finding("9") });
    await put("c", { text: "all words", day: 2, metadata: { issue: "10" } });
    expect((await ask("all words")).map((x) => x.proofCount)).toEqual([2, 1]);
  });
  test("a question without useful words still answers by proof and recency", async () => {
    await setup();
    await put("a");
    await put("b", { day: 2 });
    expect((await ask("?!")).map((x) => [x.documentId, x.score])).toEqual([
      ["b", 0],
      ["a", 0],
    ]);
  });
  test("a rewritten document is recalled with its new content", async () => {
    await setup();
    await put("a", { text: "old" });
    await put("a", { text: "new", accepted: 2 });
    expect((await ask())[0]?.text).toBe("new");
    expect(
      Number(
        (await sql`select revision from memory_documents where scope_id = ${scope} and document_key = 'a'`)[0]
          ?.revision,
      ),
    ).toBe(2);
  });
  test("cause ids group any kind and missing issues count as one", async () => {
    await setup();
    await put("a", {
      tags: ["kind:gate", "phase:plan"],
      metadata: { cause_id: "shared" },
    });
    await put("b", {
      tags: ["kind:gate", "phase:plan"],
      metadata: { cause_id: "shared" },
      day: 2,
    });
    expect((await ask()).map((x) => [x.documentId, x.proofCount])).toEqual([["b", 1]]);
  });
  test("score has three decimal places", async () => {
    await setup();
    await put("a", { text: "alpha" });
    expect((await ask("alpha beta gamma"))[0]?.score).toBe(0.333);
  });
  test("the CI rule uses the ci_key index", async () => {
    await setup();
    await sql`insert into memory_documents (scope_id, document_key, content, context, tags, occurred_at, metadata, accepted_at)
      select ${scope}, n::text, 'failure', '', '["kind:ci-failure", "phase:plan"]'::jsonb, now(),
        jsonb_build_object('ci_key', n::text, 'ci_sequence', 1), now()
      from generate_series(1, 5000) n`;
    await sql`analyze memory_documents`;
    await sql.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      const statement = recallStatement(tx, {
        scope,
        query: "words",
        tags: ["phase:plan"],
        limit: 50,
      });
      const plan = await tx`explain (format json) ${statement}`;
      const nodes = JSON.stringify(plan);
      expect(nodes).toContain("memory_documents_scope_id_ci_key_idx");
      expect(nodes).toMatch(/Index Cond[^}]*ci_key/);
    });
  });
});
