/// <reference types="bun-types" />
/**
 * End to end: what enters through the gateway comes out of the query service. Needs `bun run test:integration`;
 * skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startGateway } from "@tracepatrol/gateway/server";
import { startIngester } from "@tracepatrol/ingester/server";
import { startQuery } from "@tracepatrol/query/server";
import { connectPostgres } from "@tracepatrol/store-postgres";
import { testDatabase } from "../../../contract/database/testing";

const env = process.env;
const enabled = Boolean(env.TRACEPATROL_TEST_NATS_URL);
const FIXTURES = `${import.meta.dir}/../../contract/fixtures`;
const EXECUTION = "b7ad6b7169203331";
const SESSION = "example-host-t5x2k1/P-7";
const SINCE = "2026-11-01T00:00:00Z";

const nats = () => ({
  url: env.TRACEPATROL_TEST_NATS_URL as string,
  user: env.TRACEPATROL_TEST_NATS_USER as string,
  password: env.TRACEPATROL_TEST_NATS_PASSWORD as string,
});
const clickhouse = () => ({
  url: env.TRACEPATROL_TEST_CLICKHOUSE_URL as string,
  username: env.TRACEPATROL_TEST_CLICKHOUSE_USER as string,
  password: env.TRACEPATROL_TEST_CLICKHOUSE_PASSWORD as string,
  database: "tracepatrol",
});

describe.skipIf(!enabled)("from the gateway to the query service", () => {
  const scope = `q-${crypto.randomUUID().slice(0, 8)}`;
  const stops: (() => Promise<void>)[] = [];
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let gateway: string;
  let query: string;
  let token: string;

  beforeAll(async () => {
    db = await testDatabase();
    const postgresUrl = db.url;
    const postgres = connectPostgres(postgresUrl);
    await postgres.migrate();
    await postgres.saveScope(scope, {}, "test");
    ({ token } = await postgres.createCredential(
      {
        principal: "e2e",
        grants: [
          { scope, role: "write" },
          { scope, role: "read" },
        ],
      },
      "test",
    ));
    await postgres.close();

    const g = await startGateway({
      profile: "scale",
      retentionDays: 90,
      nats: nats(),
      postgresUrl,
      host: "127.0.0.1",
      port: 0,
      maxBodyBytes: 4 * 1024 * 1024,
      retryAfterSeconds: 1,
    });
    const ingester = await startIngester({
      profile: "scale",
      retentionDays: 90,
      nats: nats(),
      postgresUrl,
      clickhouse: clickhouse(),

      batch: { size: 500, waitMs: 1000 },
    });
    const settings = {
      profile: "scale" as const,
      postgresUrl,
      clickhouse: clickhouse(),

      host: "127.0.0.1",
      port: 0,
    };
    const service = await startQuery(settings);
    gateway = g.url;
    query = service.url;
    stops.push(ingester.stop, g.stop, service.stop);
    await send();
  }, 120_000);

  afterAll(async () => {
    for (const stop of stops) await stop();
    await db?.drop();
  });

  const headers = () => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });

  /** The fixtures, with each harness as an execution of its own and points dated now. */
  async function send() {
    const now = `${Date.now()}000000`;
    const other: Record<string, string> = {
      "agent-codex.json": "c0de000000000001",
      "agent-opencode.json": "0c00000000000002",
      "agent-pi.json": "9100000000000003",
    };
    // The `/improve` example is a session of its own (`I-<n>`, no card): this story is one card's session.
    for (const file of [...new Bun.Glob("*.json").scanSync(FIXTURES)].sort()) {
      if (file === "agent-improve.json") continue;
      let text = (await Bun.file(`${FIXTURES}/${file}`).text()).replaceAll("patrol-acme_calc", scope);
      const id = other[file];
      if (id) text = text.replaceAll(EXECUTION, id);
      if (file === "metrics.json") text = text.replaceAll('"1795836042000000000"', `"${now}"`);
      const { signal, body } = JSON.parse(text);
      const response = await fetch(`${gateway}/v1/${signal}`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(body),
      });
      expect(await response.json()).toEqual({});
    }
  }

  async function ask<T>(base: string, path: string, body?: unknown) {
    const response = await fetch(`${base}${path}`, {
      method: body ? "POST" : "GET",
      headers: headers(),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as T;
  }

  /** Reading is eventual: ask until the answer is complete. */
  async function eventually<T>(read: () => Promise<T>, complete: (value: T) => boolean): Promise<T> {
    const until = Date.now() + 60_000;
    for (;;) {
      const value = await read();
      if (complete(value) || Date.now() > until) return value;
      await Bun.sleep(500);
    }
  }

  type Session = {
    spans: { spanId: string; operation: string; costUsd: number | null }[];
    logs: unknown[];
    evaluations: { name: string; spanId: string }[];
  };

  test("recall answers the contract example", async () => {
    const fixture = await Bun.file(`${FIXTURES}/memory.json`).json();
    const expected = {
      memories: fixture.recall.response.memories.map((m: { occurredAt: string }) => ({
        ...m,
        occurredAt: new Date(m.occurredAt).toISOString(),
      })),
    };
    const result = await eventually(
      () =>
        ask<{ memories: unknown[] }>(query, "/v1/memories/recall", {
          ...fixture.recall.request,
          scope,
        }),
      (r) => r.memories.length === expected.memories.length,
    );
    expect(result).toEqual(expected);
  }, 90_000);

  test("a session with instance, epoch and card is accepted and kept whole", async () => {
    const sessionId = "example-host-t5x2k1/P-7";
    const result = await eventually(
      () =>
        ask<{
          sessionId: string;
          spans: { attributes: Record<string, string> }[];
        }>(query, `/v1/scopes/${scope}/sessions/${encodeURIComponent(sessionId)}`),
      (r) => r.spans.length > 0,
    );
    expect(result.sessionId).toBe(sessionId);
    expect(result.spans.some((s) => s.attributes["patrol.instance"] === "example-host")).toBe(true);
  }, 90_000);

  test("the whole session, with its logs and evaluations", async () => {
    const session = await eventually(
      () => ask<Session>(query, `/v1/scopes/${scope}/sessions/${encodeURIComponent(SESSION)}`),
      (s) => s.spans.length === 7 && s.logs.length === 1,
    );
    expect(session.spans.map((s) => s.operation).sort()).toEqual([
      "execute_tool",
      "invoke_agent",
      "invoke_agent",
      "invoke_agent",
      "invoke_agent",
      "invoke_workflow",
      "upsert_memory",
    ]);
    expect(session.logs).toHaveLength(1);
    expect(session.evaluations).toMatchObject([{ name: "build.tests", spanId: EXECUTION }]);
    const list = await ask<{ sessions: { sessionId: string }[] }>(query, `/v1/scopes/${scope}/sessions`);
    expect(list.sessions.map((s) => s.sessionId)).toEqual([SESSION]);
  }, 90_000);

  test("the four harnesses side by side", async () => {
    type Group = {
      key: Record<string, string>;
      executions: number;
      toolCalls: number;
      inputTokens: number;
      costUsd: number | null;
      scores: { name: string }[];
    };
    const { groups } = await eventually(
      () =>
        ask<{ groups: Group[] }>(query, "/v1/compare", {
          scopes: [scope],
          since: SINCE,
          groupBy: ["patrol.harness"],
        }),
      (r) => r.groups.length === 4,
    );
    const by = Object.fromEntries(groups.map((g) => [g.key["patrol.harness"], g]));
    expect(Object.keys(by).sort()).toEqual(["claude", "codex", "opencode", "pi"]);
    for (const group of groups) {
      expect(group.executions).toBe(1);
      expect(group.inputTokens).toBeGreaterThan(0);
    }
    expect(by.claude?.toolCalls).toBe(1);
    expect(by.claude?.costUsd).toBeGreaterThan(0);
    expect(by.claude?.scores.map((s) => s.name)).toEqual(["build.tests"]);
    expect(by.pi?.scores).toEqual([]);
  }, 90_000);

  test("a metric of the producer, and the same over MCP", async () => {
    const since = new Date(Date.now() - 3600_000).toISOString();
    const name = "gen_ai.client.inference.usage.input_tokens";
    type Metric = { series: { points: { value: number }[] }[] };
    const rest = await eventually(
      () => ask<Metric>(query, `/v1/scopes/${scope}/metrics?name=${name}&stat=sum&since=${since}`),
      (m) => m.series.length > 0,
    );
    expect(rest.series[0]?.points[0]?.value).toBeGreaterThan(0);
    const mcp = await ask<{ result: { structuredContent: Metric } }>(query, "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "query_metrics",
        arguments: { scope, name, stat: "sum", since },
      },
    });
    expect(mcp.result.structuredContent).toEqual(rest);
  }, 90_000);

  test("the lesson is recalled from documents", async () => {
    const found = await eventually(
      () =>
        ask<{
          memories: { documentId: string; score: number; proofCount: number }[];
        }>(query, "/v1/memories/recall", {
          scope,
          query: "tests check the result type",
          tags: ["phase:plan"],
        }),
      (r) => r.memories.length > 0,
    );
    expect(found.memories[0]).toMatchObject({
      documentId: "selection:s-1:B:finding:1",
      proofCount: 1,
    });
    expect(found.memories[0]?.score).toBeGreaterThan(0);
  }, 90_000);

  test("analytics endpoints answer trends, tools, facets, cross-scope sessions and memories", async () => {
    const facets = await eventually(
      () =>
        ask<{
          harnesses: string[];
          toolNames: string[];
          evaluationNames: string[];
        }>(query, "/v1/facets", { scopes: [scope], since: SINCE }),
      (f) => f.harnesses.length === 4 && f.toolNames.includes("Bash"),
    );
    expect(facets.harnesses.sort()).toEqual(["claude", "codex", "opencode", "pi"]);
    expect(facets.evaluationNames).toContain("build.tests");

    const trends = await ask<{
      interval: number;
      series: {
        key: Record<string, string | null>;
        points: { executions: number }[];
      }[];
    }>(query, "/v1/trends", {
      scopes: [scope],
      since: SINCE,
      interval: 3600,
      groupBy: ["patrol.harness"],
      scoreName: "build.tests",
    });
    expect(trends.interval).toBe(3600);
    expect(trends.series.length).toBe(4);

    const tools = await ask<{
      groups: { key: Record<string, string | null>; calls: number }[];
    }>(query, "/v1/tools", {
      scopes: [scope],
      since: SINCE,
      groupBy: ["patrol.harness", "gen_ai.tool.name"],
    });
    expect(tools.groups).toContainEqual(
      expect.objectContaining({
        key: { "patrol.harness": "claude", "gen_ai.tool.name": "Bash" },
        calls: 1,
      }),
    );

    const sessions = await ask<{
      sessions: { scope: string; sessionId: string; harnesses: string[] }[];
    }>(query, "/v1/sessions/search", {
      scopes: [scope],
      filters: { "patrol.harness": "claude" },
    });
    expect(sessions.sessions[0]).toMatchObject({
      scope,
      sessionId: SESSION,
    });

    const memories = await ask<{
      memories: { documentId: string }[];
    }>(query, "/v1/memories/list", { scope });
    expect(memories.memories.length).toBeGreaterThan(0);
    expect(memories).not.toHaveProperty("indexSummary");
  }, 90_000);
});
