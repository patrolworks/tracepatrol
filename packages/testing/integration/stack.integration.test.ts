/// <reference types="bun-types" />
/**
 * End to end: the gateway and the ingester over the three real servers. Needs `bun run test:integration`; skipped
 * otherwise.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ClickHouseLogLevel, createClient } from "@clickhouse/client";
import { startGateway } from "@tracepatrol/gateway/server";
import { startIngester } from "@tracepatrol/ingester/server";
import { startQuery } from "@tracepatrol/query/server";
import { connectPostgres } from "@tracepatrol/store-postgres";
import { $, type SQL } from "bun";
import { testDatabase } from "../../../contract/database/testing";
import { engine } from "../../../scripts/machine";

const runtime = engine("docker");

const env = process.env;
const enabled = Boolean(env.TRACEPATROL_TEST_NATS_URL);
const FIXTURES = `${import.meta.dir}/../../contract/fixtures`;
const FIXTURE_SCOPE = "patrol-acme_calc";

const config = (postgresUrl: string) => ({
  profile: "scale" as const,
  retentionDays: 90,
  nats: {
    url: env.TRACEPATROL_TEST_NATS_URL as string,
    user: env.TRACEPATROL_TEST_NATS_USER as string,
    password: env.TRACEPATROL_TEST_NATS_PASSWORD as string,
  },
  postgresUrl,
});
const clickhouse = () => ({
  url: env.TRACEPATROL_TEST_CLICKHOUSE_URL as string,
  username: env.TRACEPATROL_TEST_CLICKHOUSE_USER as string,
  password: env.TRACEPATROL_TEST_CLICKHOUSE_PASSWORD as string,
  database: "tracepatrol",
});
const newScope = () => `e2e-${crypto.randomUUID().slice(0, 8)}`;

/** What the eleven fixtures hold: four agent examples are the same span, told by four harnesses; the fifth span is
 * the `/improve` run, a session of its own. */
const EXPECTED = {
  spans: 5,
  logs: 1,
  evaluations: 1,
  metric_points: 8,
  memory: 3,
};
const NOTHING = {
  spans: 0,
  logs: 0,
  evaluations: 0,
  metric_points: 0,
  memory: 0,
};

describe.skipIf(!enabled)("the stack", () => {
  const scopes = {
    a: newScope(),
    b: newScope(),
    down: newScope(),
    restart: newScope(),
  };
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  let ingester: Awaited<ReturnType<typeof startIngester>>;
  let reader: ReturnType<typeof createClient>;
  let sql: SQL;
  let token: string;

  const startConsuming = () =>
    startIngester({
      ...config(db.url),
      clickhouse: clickhouse(),

      batch: { size: 500, waitMs: 1000 },
    });

  beforeAll(async () => {
    db = await testDatabase();
    const postgres = connectPostgres(db.url);
    await postgres.migrate();
    for (const scope of Object.values(scopes)) await postgres.saveScope(scope, {}, "test");
    ({ token } = await postgres.createCredential(
      {
        principal: "e2e",
        // Everything but `b`.
        grants: [scopes.a, scopes.down, scopes.restart].map((scope) => ({
          scope,
          role: "write" as const,
        })),
      },
      "test",
    ));
    await postgres.close();
    gateway = await startGateway({
      ...config(db.url),
      host: "127.0.0.1",
      port: 0,
      maxBodyBytes: 4 * 1024 * 1024,
      retryAfterSeconds: 1,
    });
    ingester = await startConsuming();
    // What the installer waits for.
    await ingester.ready;
    // Quiet: while the server is stopped on purpose, every poll would be logged.
    reader = createClient({
      ...clickhouse(),
      log: { level: ClickHouseLogLevel.OFF },
    });
    sql = db.sql;
  });

  afterAll(async () => {
    await ingester?.stop();
    await gateway?.stop();
    await reader?.close();
    await db?.drop();
  });

  // Points are dated now, once: old ones expire, and a resend has to be the same points.
  const now = `${Date.now()}000000`;

  /** Every fixture, over HTTP, as the given scope. */
  async function send(scope: string) {
    const answers: unknown[] = [];
    for (const file of [...new Bun.Glob("*.json").scanSync(FIXTURES)].sort()) {
      let text = (await Bun.file(`${FIXTURES}/${file}`).text()).replaceAll(FIXTURE_SCOPE, scope);
      if (file === "metrics.json") text = text.replaceAll(/"(1795836042000000000)"/g, `"${now}"`);
      const { signal, body } = JSON.parse(text);
      const response = await fetch(`${gateway.url}/v1/${signal}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      answers.push(await response.json());
    }
    return answers;
  }

  async function telemetry(scope: string, table: string): Promise<number> {
    const result = await reader.query({
      query: `SELECT count() AS n FROM ${table} FINAL WHERE scope = {scope:String}`,
      query_params: { scope },
      format: "JSONEachRow",
    });
    const [row] = await result.json<{ n: string }>();
    return Number(row?.n);
  }
  const memories = async (scope: string): Promise<number> => {
    const [row] = await sql`select count(*)::int as n from memory_documents where scope_id = ${scope}`;
    return row.n;
  };
  const counts = async (scope: string) => ({
    spans: await telemetry(scope, "spans"),
    logs: await telemetry(scope, "logs"),
    evaluations: await telemetry(scope, "evaluations"),
    metric_points: await telemetry(scope, "metric_points"),
    memory: await memories(scope),
  });

  async function eventually<T>(read: () => Promise<T>, wanted: T) {
    const until = Date.now() + 90_000;
    let last: T | undefined;
    while (Date.now() < until) {
      last = await read().catch(() => undefined);
      if (Bun.deepEquals(last, wanted)) return;
      await Bun.sleep(500);
    }
    expect(last).toEqual(wanted);
  }

  const waiting = async () => {
    const health = (await (await fetch(`${gateway.url}/health`)).json()) as {
      consumers: { pending: number }[];
    };
    return health.consumers.reduce((sum, c) => sum + c.pending, 0);
  };

  test("every example of the contract arrives; sending all again changes nothing", async () => {
    expect(await send(scopes.a)).toEqual(Array(11).fill({}));
    await eventually(() => counts(scopes.a), EXPECTED);
    await send(scopes.a);
    await eventually(waiting, 0);
    expect(await counts(scopes.a)).toEqual(EXPECTED);
  }, 120_000);

  test("a token does not write a scope it was not given", async () => {
    const answers = await send(scopes.b);
    expect(answers.every((a) => "partialSuccess" in (a as object))).toBe(true);
    await eventually(waiting, 0);
    expect(await counts(scopes.b)).toEqual(NOTHING);
  }, 120_000);

  test("with ClickHouse stopped memory still arrives; started again, so does telemetry", async () => {
    const container = env.TRACEPATROL_TEST_CLICKHOUSE_CONTAINER as string;
    await runtime.stop(container);
    try {
      await send(scopes.down);
      await eventually(() => memories(scopes.down), 3);
      expect(await waiting()).toBeGreaterThan(0);
    } finally {
      await runtime.start(container);
    }
    await eventually(() => counts(scopes.down), EXPECTED);
  }, 180_000);

  test("a restart of NATS between accepting and consuming loses nothing", async () => {
    await ingester.stop();
    await send(scopes.restart);
    await runtime.stop(env.TRACEPATROL_TEST_NATS_CONTAINER as string);
    await runtime.start(env.TRACEPATROL_TEST_NATS_CONTAINER as string);
    // Restarted is not yet listening: the gateway's own health says when it is.
    await eventually(async () => (await fetch(`${gateway.url}/health`)).status, 200);
    ingester = await startConsuming();
    await eventually(() => counts(scopes.restart), EXPECTED);
  }, 180_000);
});

describe.skipIf(!enabled)("the stack in the standard profile", () => {
  const scope = `std-${crypto.randomUUID().slice(0, 8)}`;
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  let query: Awaited<ReturnType<typeof startQuery>>;
  let sql: SQL;
  let token: string;

  beforeAll(async () => {
    db = await testDatabase();
    const postgres = connectPostgres(db.url);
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
    gateway = await startGateway({
      profile: "standard",
      retentionDays: 90,
      postgresUrl: db.url,
      host: "127.0.0.1",
      port: 0,
      maxBodyBytes: 4 * 1024 * 1024,
      retryAfterSeconds: 1,
    });
    query = await startQuery({
      profile: "standard",
      postgresUrl: db.url,
      host: "127.0.0.1",
      port: 0,
    });
    sql = db.sql;
  }, 120_000);

  afterAll(async () => {
    await query?.stop();
    await gateway?.stop();
    await db?.drop();
  });

  /** The same fixtures, over HTTP, as this scope. */
  async function send() {
    const now = `${Date.now()}000000`;
    for (const file of [...new Bun.Glob("*.json").scanSync(FIXTURES)].sort()) {
      let text = (await Bun.file(`${FIXTURES}/${file}`).text()).replaceAll(FIXTURE_SCOPE, scope);
      if (file === "metrics.json") text = text.replaceAll(/"(1795836042000000000)"/g, `"${now}"`);
      const { signal, body } = JSON.parse(text);
      const response = await fetch(`${gateway.url}/v1/${signal}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(await response.json()).toEqual({});
    }
  }

  test("the same OTLP batch is in PostgreSQL and reads back over MCP", async () => {
    await send();
    const count = async (table: string) => {
      const [row] = await sql.unsafe(`select count(*)::int as n from ${table} where scope = $1`, [scope]);
      return row.n as number;
    };
    const [memory] = await sql`select count(*)::int as n from memory_documents where scope_id = ${scope}`;
    expect({
      spans: await count("spans"),
      logs: await count("logs"),
      evaluations: await count("evaluations"),
      metric_points: await count("metric_points"),
      memory: memory.n,
    }).toEqual(EXPECTED);

    const response = await fetch(`${query.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "list_sessions",
          arguments: { scope, limit: 10 },
        },
      }),
    });
    expect(response.status).toBe(200);
    const answer = (await response.json()) as {
      result?: { structuredContent?: { sessions: unknown[] } };
    };
    // The card's session and the `/improve` run's (`I-1`).
    expect(answer.result?.structuredContent?.sessions).toHaveLength(2);
  }, 120_000);
});
