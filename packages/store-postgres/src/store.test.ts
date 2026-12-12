/// <reference types="bun-types" />
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { MemoryRecord } from "@tracepatrol/kernel";
import type { SQL } from "bun";
import { testDatabase } from "../../../contract/database/testing";
import { hashSecret } from "./admin";
import { classifyPostgres, connectPostgres, type PostgresStore, SHELL_CREDENTIAL_ID } from "./index";

describe("Postgres store", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let store: PostgresStore;
  let sql: SQL;
  beforeAll(async () => {
    db = await testDatabase();
    sql = db.sql;
    store = connectPostgres(db.url);
    // Two processes starting together do not collide.
    await Promise.all([store.migrate(), store.migrate()]);
  });
  afterAll(async () => {
    await store?.close();
    await db?.drop();
  });

  const scope = async () => {
    const slug = `s${crypto.randomUUID().slice(0, 8)}`;
    await store.saveScope(slug, { name: "n" }, "operator");
    return slug;
  };
  const writer = async (slug: string) =>
    store.createCredential({ principal: "patrol", grants: [{ scope: slug, role: "write" }] }, "operator");
  const memory = (of: string, extra: Partial<MemoryRecord> = {}): MemoryRecord => ({
    scope: of,
    documentId: "doc",
    content: "c",
    context: "x",
    tags: ["a", "b"],
    occurredAt: new Date("2026-11-28T00:00:00Z"),
    sessionId: null,
    metadata: { issue: 7, nested: { list: [1, "2"] } },
    ...extra,
  });
  const documents = (of: string) =>
    sql`select content, context, tags, metadata, session_key as session_id from memory_documents where scope_id = ${of}`;

  test("the right token gives its roles", async () => {
    const [a, b] = [await scope(), await scope()];
    const { id, token } = await store.createCredential(
      {
        principal: "patrol",
        grants: [
          { scope: a, role: "write" },
          { scope: a, role: "read" },
          { scope: b, role: "read" },
        ],
      },
      "operator",
    );
    const caller = await store.authenticate(`Bearer ${token}`);
    expect(caller).toMatchObject({ credentialId: id, principal: "patrol" });
    expect([...(caller?.roles.get(a) ?? [])].sort()).toEqual(["read", "write"]);
    expect([...(caller?.roles.get(b) ?? [])]).toEqual(["read"]);
  });

  test("a wrong, unknown, revoked or malformed credential gives nothing", async () => {
    const { id, token } = await writer(await scope());
    const secret = token.slice(id.length + 1);
    for (const header of [
      null,
      "",
      token,
      "Bearer",
      "Basic abc",
      `Bearer ${id}`,
      `Bearer ${id}.short`,
      `Bearer ${id}.${secret.slice(0, -1)}x`,
      `Bearer cred_unknown.${secret}`,
    ])
      expect(await store.authenticate(header)).toBeNull();
    await store.revokeCredential(id, "operator");
    expect(await store.authenticate(`Bearer ${token}`)).toBeNull();
    expect(store.revokeCredential("cred_unknown", "operator")).rejects.toThrow("unknown credential");
  });

  test("a grant for a scope that does not exist is refused whole", async () => {
    expect(writer("missing-scope")).rejects.toThrow("unknown scope");
  });

  test("every administrative action leaves one audit row, without the secret", async () => {
    const slug = await scope();
    const { id, token } = await writer(slug);
    await store.revokeCredential(id, "operator");
    const rows = await sql`select actor, action, subject, detail::text as detail
      from audit_events where subject in (${slug}, ${id}) order by id`;
    expect(rows.map((r: { action: string }) => r.action)).toEqual([
      "scope.save",
      "credential.create",
      "credential.revoke",
    ]);
    expect(JSON.stringify(rows)).not.toContain(token.slice(id.length + 1));
  });

  test("memory sent again does not duplicate; an older one does not replace a newer", async () => {
    const s = await scope();
    const at = (n: number) => new Date(Date.UTC(2026, 10, 28, 0, 0, n));
    await store.saveMemory([{ acceptedAt: at(2), memory: memory(s, { content: "new" }) }]);
    await store.saveMemory([
      { acceptedAt: at(2), memory: memory(s, { content: "new" }) },
      { acceptedAt: at(1), memory: memory(s, { content: "old" }) },
    ]);
    expect(await documents(s)).toEqual([
      {
        content: "new",
        context: "x",
        tags: ["a", "b"],
        metadata: { issue: 7, nested: { list: [1, "2"] } },
        session_id: null,
      },
    ]);
  });

  test("a memory document of 730 days survives the telemetry retention", async () => {
    const s = await scope();
    const old = new Date(Date.now() - 730 * 86_400_000);
    await store.saveMemory([
      {
        acceptedAt: old,
        memory: memory(s, { documentId: "long-lived", occurredAt: old }),
      },
    ]);
    expect(await documents(s)).toHaveLength(1);
  });

  test("a NUL byte, which Postgres cannot hold, is dropped from the text", async () => {
    const s = await scope();
    await store.saveMemory([
      {
        acceptedAt: new Date(),
        memory: memory(s, {
          content: "a\u0000b",
          context: "c\u0000",
          tags: ["t\u0000"],
          metadata: { "k\u0000": ["v\u0000"] },
        }),
      },
    ]);
    expect((await documents(s))[0]).toMatchObject({
      content: "ab",
      context: "c",
      tags: ["t"],
      metadata: { k: ["v"] },
    });
  });

  test("memory for a scope that does not exist is permanent; a closed port is transient", async () => {
    const failure = (promise: Promise<unknown>) =>
      promise.then(
        () => "ok",
        (error) => classifyPostgres(error),
      );
    expect(await failure(store.saveMemory([{ acceptedAt: new Date(), memory: memory("nowhere") }]))).toBe("permanent");
    const closed = connectPostgres("postgres://u:p@127.0.0.1:1/db");
    expect(await failure(closed.authenticate("Bearer cred_x.0123456789abcdef"))).toBe("transient");
    expect(await closed.ping()).toBe(false);
    await closed.close();
    expect(await store.ping()).toBe(true);
  });

  test("a secret pasted into a name or principal is refused and written nowhere", async () => {
    const slug = await scope();
    const secret = "ghp_abcdefghijkl1234";
    for (const attempt of [
      store.saveScope(slug, { name: secret }, "operator"),
      store.createCredential({ principal: secret, grants: [] }, "operator"),
    ])
      await expect(attempt).rejects.toThrow("looks like a secret");
    const rows = await sql`select detail::text as detail from audit_events
      union all select name from scopes`;
    expect(JSON.stringify(rows)).not.toContain(secret);
  });

  test("a query held by a lock gives up in time, and waits for a retry", async () => {
    const quick = connectPostgres(db.url, { timeoutMs: 500 });
    const { token } = await writer(await scope());
    await sql.begin(async (tx) => {
      await tx`lock table credentials in access exclusive mode`;
      const started = Date.now();
      const failure = await quick.authenticate(`Bearer ${token}`).then(
        () => "answered",
        (error) => classifyPostgres(error),
      );
      expect(failure).toBe("transient");
      expect(Date.now() - started).toBeLessThan(5000);
    });
    expect(await quick.authenticate(`Bearer ${token}`)).not.toBeNull();
    await quick.close();
  });

  test("a secret used as a scope slug is refused and written nowhere", async () => {
    // Fits the slug rule and looks like a key.
    const slug = "sk-abcdefghijklmnopqrstuvwx";
    await expect(store.saveScope(slug, {}, "operator")).rejects.toThrow("looks like a secret");
    const rows = await sql`select id as value from scopes
      union all select subject from audit_events`;
    expect(JSON.stringify(rows)).not.toContain(slug);
  });

  test("lists the scopes asked for, and pages through their documents", async () => {
    const [a, b] = [await scope(), await scope()];
    expect(await store.listScopes([b, a, "nobody"])).toEqual([a, b].sort().map((slug) => ({ slug, name: "n" })));
    expect(await store.listScopes([])).toEqual([]);
    await store.saveMemory(
      ["3", "1", "2"].map((documentId) => ({
        acceptedAt: new Date("2026-11-28T00:00:00Z"),
        memory: memory(a, { documentId }),
      })),
    );
    const first = await store.documentsOf(a, null, 2);
    expect(first.map((d) => d.memory.documentId)).toEqual(["1", "2"]);
    expect(first[0]).toEqual({
      acceptedAt: new Date("2026-11-28T00:00:00Z"),
      memory: memory(a, { documentId: "1" }),
    });
    expect((await store.documentsOf(a, "2", 2)).map((d) => d.memory.documentId)).toEqual(["3"]);
  });

  test("lists scopes and credentials without their hashes", async () => {
    const slug = await scope();
    const { id, token } = await writer(slug);
    expect((await store.allScopes()).find((x) => x.slug === slug)).toEqual({
      slug,
      name: "n",
    });
    const listed = (await store.listCredentials()).find((c) => c.id === id);
    expect(listed).toEqual({
      id,
      principal: "patrol",
      createdAt: expect.any(Date),
      revokedAt: null,
      grants: [{ scope: slug, role: "write" }],
    });
    await store.revokeCredential(id, "operator");
    expect((await store.listCredentials()).find((c) => c.id === id)?.revokedAt).toBeInstanceOf(Date);
    expect(JSON.stringify(await store.listCredentials())).not.toContain(hashSecret(token.slice(id.length + 1)));
  });

  test("lists memories without index state and restricts scopes", async () => {
    const [a, b] = [await scope(), await scope()];
    await store.saveMemory([
      {
        acceptedAt: new Date("2026-11-28T00:00:00Z"),
        memory: memory(a, {
          documentId: "d1",
          content: "first",
          occurredAt: new Date("2026-11-28T01:00:00Z"),
          tags: ["harness:claude"],
          sessionId: "P-1",
        }),
      },
      {
        acceptedAt: new Date("2026-11-28T00:00:00Z"),
        memory: memory(a, {
          documentId: "d2",
          content: "second",
          occurredAt: new Date("2026-11-28T02:00:00Z"),
          tags: ["harness:codex"],
          sessionId: "P-2",
        }),
      },
      {
        acceptedAt: new Date("2026-11-28T00:00:00Z"),
        memory: memory(b, {
          documentId: "secret-b",
          content: "other scope",
          occurredAt: new Date("2026-11-28T03:00:00Z"),
        }),
      },
    ]);

    const p1 = await store.listMemories({ scopes: [a], limit: 1 });
    expect(p1.memories.map((m) => m.documentId)).toEqual(["d2"]);
    expect(p1.memories[0]).not.toHaveProperty("indexStates");
    expect(p1).not.toHaveProperty("indexSummary");
    expect(p1.nextCursor).not.toBeNull();

    const p2 = await store.listMemories({
      scopes: [a],
      limit: 1,
      cursor: p1.nextCursor ?? undefined,
    });
    expect(p2.memories.map((m) => m.documentId)).toEqual(["d1"]);
    expect(p2.nextCursor).toBeNull();

    const tagged = await store.listMemories({
      scopes: [a],
      tags: ["harness:claude"],
      limit: 10,
    });
    expect(tagged.memories.map((m) => m.documentId)).toEqual(["d1"]);

    await expect(store.listMemories({ scopes: [a], limit: 10, cursor: "bad-cursor" })).rejects.toThrow(
      "invalid cursor",
    );
  });

  test("shell read-only credential syncs idempotently, rotates cleanly, grants read across scopes, and never leaks", async () => {
    const token = randomBytes(32).toString("hex");
    const nextToken = randomBytes(32).toString("hex");
    const thirdToken = randomBytes(32).toString("hex");

    // Works regardless of how many scopes currently exist, granting read-only on all of them.
    await store.syncShellCredential(token, "deploy");
    const existingScopes = await store.allScopes();
    const beforeScopes = await store.authenticate(`Bearer ${token}`);
    expect(beforeScopes?.credentialId).toBe(SHELL_CREDENTIAL_ID);
    expect(beforeScopes?.principal).toBe("patrol-shell");
    expect(beforeScopes?.roles.size).toBe(existingScopes.length);
    for (const { slug } of existingScopes) {
      expect([...(beforeScopes?.roles.get(slug) ?? [])]).toEqual(["read"]);
      expect(beforeScopes?.roles.get(slug)?.has("write")).toBe(false);
    }

    // Scopes added after sync receive read-only access, never write.
    const [a, b] = [await scope(), await scope()];
    const afterScopes = await store.authenticate(`Bearer ${token}`);
    expect(afterScopes).toMatchObject({ credentialId: SHELL_CREDENTIAL_ID, principal: "patrol-shell" });
    expect([...(afterScopes?.roles.get(a) ?? [])]).toEqual(["read"]);
    expect([...(afterScopes?.roles.get(b) ?? [])]).toEqual(["read"]);
    expect(afterScopes?.roles.get(a)?.has("write")).toBe(false);

    // Idempotent repeat keeps a single row and keeps authenticating.
    await store.syncShellCredential(token, "deploy");
    const rows = await sql`select id from credentials where id = ${SHELL_CREDENTIAL_ID}`;
    expect(rows).toHaveLength(1);
    expect(await store.authenticate(`Bearer ${token}`)).not.toBeNull();

    // Rotation invalidates the previous token and activates the new one.
    await store.syncShellCredential(nextToken, "deploy");
    expect(await store.authenticate(`Bearer ${token}`)).toBeNull();
    const rotated = await store.authenticate(`Bearer ${nextToken}`);
    expect(rotated?.credentialId).toBe(SHELL_CREDENTIAL_ID);
    expect([...(rotated?.roles.get(a) ?? [])]).toEqual(["read"]);

    // Revoking disables access; syncing again restores it.
    await store.revokeCredential(SHELL_CREDENTIAL_ID, "operator");
    expect(await store.authenticate(`Bearer ${nextToken}`)).toBeNull();
    await store.syncShellCredential(thirdToken, "deploy");
    expect((await store.authenticate(`Bearer ${thirdToken}`))?.credentialId).toBe(SHELL_CREDENTIAL_ID);

    // Secrets never land in database tables or audit rows.
    const storedCredentials = await sql`select id, principal, secret_sha256 from credentials`;
    const auditRows = await sql`select actor, action, subject, detail::text as detail
      from audit_events where subject = ${SHELL_CREDENTIAL_ID} order by id`;
    expect(auditRows.map((r: { action: string }) => r.action)).toEqual([
      "credential.sync",
      "credential.sync",
      "credential.sync",
      "credential.revoke",
      "credential.sync",
    ]);
    const serialized = JSON.stringify({
      storedCredentials,
      auditRows,
      listed: await store.listCredentials(),
    });
    for (const secret of [token, nextToken, thirdToken]) expect(serialized).not.toContain(secret);

    // Malformed, wrong, or dotted forms against shell credential are refused.
    for (const badHeader of [
      `Bearer ${"0".repeat(64)}`,
      `Bearer ${SHELL_CREDENTIAL_ID}.${thirdToken}`,
      `Bearer ${thirdToken.slice(0, 62)}`,
      `Bearer ${"z".repeat(64)}`,
    ])
      expect(await store.authenticate(badHeader)).toBeNull();

    for (const badSecret of ["short", `${token.slice(0, 63)}g`, `${token} `, `${token}00`]) {
      const rejected = await store.syncShellCredential(badSecret, "deploy").catch((error: Error) => error.message);
      expect(typeof rejected).toBe("string");
      expect(rejected).toContain("64-character hex");
      expect(rejected).not.toContain(badSecret);
    }
  });
});
