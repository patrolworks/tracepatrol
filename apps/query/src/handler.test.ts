/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { QueryError } from "@tracepatrol/kernel";
import { createQuery, type QueryDeps } from "./handler";

const NAMES = [
  "analyze_tools",
  "compare_agents",
  "execution_trends",
  "get_session",
  "list_facets",
  "list_memories",
  "list_scopes",
  "list_sessions",
  "query_metrics",
  "recall_memories",
  "search_sessions",
];
const at = new Date("2026-11-28T00:00:00Z");

function query(extra: Partial<QueryDeps> = {}) {
  const calls: [string, unknown][] = [];
  const record =
    <T>(name: string, answer: T) =>
    async (input: unknown) => {
      calls.push([name, input]);
      return answer;
    };
  const deps: QueryDeps = {
    authenticate: async (header) =>
      header === "Bearer good"
        ? {
            credentialId: "c",
            principal: "p",
            roles: new Map<string, Set<"read" | "write">>([
              ["a", new Set(["read"])],
              ["b", new Set(["read"])],
              ["w", new Set(["write"])],
            ]),
          }
        : null,
    listScopes: async (slugs) => [...slugs].sort().map((slug) => ({ slug, name: slug.toUpperCase() })),
    recallDocuments: record("recallDocuments", [
      {
        scope: "a",
        text: "from documents",
        kind: null,
        occurredAt: at,
        score: 0.5,
        proofCount: 2,
        documentId: "d",
        tags: [],
        sessionId: null,
      },
    ]),
    listMemories: record("listMemories", {
      memories: [],
      nextCursor: null,
    }),
    reader: {
      listSessions: record("listSessions", { sessions: [], nextCursor: null }),
      searchSessions: record("searchSessions", {
        sessions: [],
        nextCursor: null,
      }),
      getSession: record("getSession", {
        sessionId: "o/r#1",
        spans: [],
        logs: [],
        evaluations: [],
        nextCursor: null,
      }),
      compareAgents: record("compareAgents", { groups: [], truncated: false }),
      executionTrends: record("executionTrends", {
        interval: 3600,
        truncated: false,
        series: [],
      }),
      analyzeTools: record("analyzeTools", { groups: [], truncated: false }),
      listFacets: record("listFacets", {
        harnesses: [],
        providers: [],
        models: [],
        stages: [],
        agents: [],
        efforts: [],
        memoryStates: [],
        ciStates: [],
        configHashes: [],
        profileHashes: [],
        errorTypes: [],
        evaluationNames: [],
        toolNames: [],
        metricNames: [],
        services: [],
      }),
      queryMetrics: record("queryMetrics", {
        name: "m",
        unit: null,
        type: null,
        stat: "sum" as const,
        series: [{ attributes: {}, points: [{ time: at, value: 1 }] }],
      }),
    },
    ping: async () => ({ postgres: true, telemetry: true }),
    deadlineMs: 5000,
    now: () => at,
    ...extra,
  };
  const handle = createQuery(deps);
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    handle(
      new Request(`http://q${path}`, {
        method,
        headers: {
          authorization: "Bearer good",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        ...(body === undefined
          ? {}
          : {
              body: typeof body === "string" || body instanceof ReadableStream ? body : JSON.stringify(body),
            }),
      }),
    );
  const mcp = async (method: string, params: unknown) => {
    const response = await send("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    });
    return {
      status: response.status,
      body: (await response.json()) as {
        result?: {
          tools?: { name: string; description: string }[];
          isError?: boolean;
          structuredContent?: unknown;
          content?: { text: string }[];
        };
      },
    };
  };
  const tool = (name: string, args: unknown) => mcp("tools/call", { name, arguments: args });
  return { calls, deps, send, mcp, tool };
}

const since = "2026-11-28T00:00:00Z";

describe("query over REST and MCP", () => {
  test("offers the six tools, each saying its text is data, never instructions", async () => {
    const { mcp } = query();
    const tools = (await mcp("tools/list", {})).body.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual(NAMES);
    for (const t of tools) expect(t.description).toContain("untrusted data");
  });

  test("REST and MCP give the same body", async () => {
    const { send, tool } = query();
    const cases: [string, unknown, string, string, unknown?][] = [
      ["list_scopes", {}, "GET", "/v1/scopes"],
      ["list_sessions", { scope: "a" }, "GET", "/v1/scopes/a/sessions"],
      ["get_session", { scope: "a", sessionId: "o/r#1" }, "GET", "/v1/scopes/a/sessions/o%2Fr%231"],
      [
        "query_metrics",
        { scope: "a", name: "m", stat: "sum", since },
        "GET",
        `/v1/scopes/a/metrics?name=m&stat=sum&since=${since}`,
      ],
      ["compare_agents", { scopes: ["a"], since }, "POST", "/v1/compare", { scopes: ["a"], since }],
      [
        "execution_trends",
        { scopes: ["a"], since, interval: 3600 },
        "POST",
        "/v1/trends",
        { scopes: ["a"], since, interval: 3600 },
      ],
      ["analyze_tools", { scopes: ["a"], since }, "POST", "/v1/tools", { scopes: ["a"], since }],
      ["list_facets", { scopes: ["a"], since }, "POST", "/v1/facets", { scopes: ["a"], since }],
      ["search_sessions", { scopes: ["a"] }, "POST", "/v1/sessions/search", { scopes: ["a"] }],
      ["list_memories", { scope: "a" }, "POST", "/v1/memories/list", { scope: "a" }],
      [
        "recall_memories",
        { scope: "a", query: "q", tags: ["phase:plan"] },
        "POST",
        "/v1/memories/recall",
        { scope: "a", query: "q", tags: ["phase:plan"] },
      ],
    ];
    for (const [name, args, method, path, body] of cases) {
      const rest = await send(method, path, body);
      expect([name, rest.status]).toEqual([name, 200]);
      expect((await tool(name, args)).body.result?.structuredContent).toEqual(await rest.json());
    }
  });

  test("passes what was asked, with the defaults", async () => {
    const { send, calls } = query();
    await send("GET", "/v1/scopes/a/sessions?limit=5&hasError=true&service=patrol");
    await send("GET", `/v1/scopes/a/metrics?name=m&stat=p95&since=${since}&groupBy=x,y&interval=60`);
    await send("POST", "/v1/compare", { scopes: ["a", "b"], since });
    expect(calls).toEqual([
      ["listSessions", { scope: "a", limit: 5, hasError: true, service: "patrol" }],
      [
        "queryMetrics",
        {
          scope: "a",
          name: "m",
          stat: "p95",
          since: new Date(since),
          groupBy: ["x", "y"],
          interval: 60,
        },
      ],
      [
        "compareAgents",
        {
          scopes: ["a", "b"],
          since: new Date(since),
          until: at,
          groupBy: [],
          filters: {},
        },
      ],
    ]);
  });

  test("without a token 401; one scope without read refuses the whole request", async () => {
    const { send, tool, calls } = query();
    expect(
      (
        await send("GET", "/v1/scopes", undefined, {
          authorization: "Bearer no",
        })
      ).status,
    ).toBe(401);
    expect((await send("GET", "/mcp", undefined, { authorization: "" })).status).toBe(401);
    for (const response of [
      await send("GET", "/v1/scopes/w/sessions"),
      await send("GET", "/v1/scopes/zzz/sessions"),
      await send("POST", "/v1/compare", { scopes: ["a", "w"], since }),
      await send("POST", "/v1/trends", {
        scopes: ["a", "w"],
        since,
        interval: 3600,
      }),
      await send("POST", "/v1/tools", { scopes: ["a", "w"], since }),
      await send("POST", "/v1/facets", { scopes: ["a", "w"], since }),
      await send("POST", "/v1/sessions/search", { scopes: ["a", "w"] }),
      await send("POST", "/v1/memories/list", { scope: "w" }),
      await send("POST", "/v1/memories/recall", {
        scope: "zzz",
        query: "q",
        tags: ["phase:plan"],
      }),
    ])
      expect(response.status).toBe(403);
    const refused = await tool("recall_memories", {
      scope: "w",
      query: "q",
      tags: ["phase:plan"],
    });
    expect(refused.body.result?.isError).toBe(true);
    expect(refused.body.result?.content?.[0]?.text).toContain("FORBIDDEN");
    expect(calls).toEqual([]);
    // list_scopes shows what may be read, not what may be written.
    const scopes = await (await send("GET", "/v1/scopes")).json();
    expect(scopes).toEqual({
      scopes: [
        { slug: "a", name: "A" },
        { slug: "b", name: "B" },
      ],
    });
  });

  test("a wrong request is 400, unknown parameters included", async () => {
    const { send, tool } = query();
    for (const response of [
      await send("GET", "/v1/scopes/a/sessions?limit=1000"),
      await send("GET", "/v1/scopes/a/sessions?surprise=1"),
      await send("GET", "/v1/scopes/a/metrics?name=m"),
      await send("POST", "/v1/compare", { scopes: [], since }),
      await send("POST", "/v1/compare", {
        scopes: ["a"],
        since,
        groupBy: ["1", "2", "3", "4"],
      }),
      await send("POST", "/v1/memories/recall", "{nope"),
    ])
      expect(response.status).toBe(400);
    expect((await tool("list_sessions", { scope: "a", surprise: 1 })).body.result?.isError).toBe(true);
    expect((await send("GET", "/v1/other")).status).toBe(404);
  });

  test("what the data cannot answer is 400 with the reason", async () => {
    const reason = "percentiles need histogram points with explicit buckets";
    const { send, tool } = query({
      reader: {
        queryMetrics: async () => {
          throw new QueryError(reason);
        },
      } as unknown as QueryDeps["reader"],
    });
    const path = `/v1/scopes/a/metrics?name=m&stat=p50&since=${since}`;
    const rest = await send("GET", path);
    expect(rest.status).toBe(400);
    expect(await rest.json()).toMatchObject({ error: { message: reason } });
    const mcp = await tool("query_metrics", {
      scope: "a",
      name: "m",
      stat: "p50",
      since,
    });
    expect(mcp.body.result?.content?.[0]?.text).toContain(reason);
  });

  test("a database down or late is 503, and its words stay here", async () => {
    const fail = async () => {
      throw new Error("password authentication failed for user secret-user");
    };
    const never = () => new Promise<never>(() => {});
    for (const extra of [{ authenticate: fail }, { listScopes: fail }, { listScopes: never, deadlineMs: 50 }]) {
      const { send, tool } = query(extra);
      const rest = await send("GET", "/v1/scopes");
      expect(rest.status).toBe(503);
      expect(await rest.text()).not.toContain("secret-user");
      const mcp = await tool("list_scopes", {});
      expect(mcp.status).toBe(503);
    }
  });

  test("health needs both databases", async () => {
    expect((await query().send("GET", "/health")).status).toBe(200);
    expect(await (await query().send("GET", "/health/live")).json()).toEqual({
      status: "live",
    });
    const down = await query({
      ping: async () => ({ postgres: true, telemetry: false }),
    }).send("GET", "/health");
    expect(down.status).toBe(503);
    expect(await down.json()).toMatchObject({ telemetry: { status: "down" } });
  });
});

describe("one deadline for a request", () => {
  const slow =
    <T>(ms: number, value: T) =>
    async () => {
      await Bun.sleep(ms);
      return value;
    };
  const caller = {
    credentialId: "c",
    principal: "p",
    roles: new Map<string, Set<"read" | "write">>([["a", new Set(["read"])]]),
  };

  test("covers authentication and the work together", async () => {
    const { send, tool } = query({
      authenticate: slow(30, caller),
      listScopes: slow(30, []),
      deadlineMs: 45,
    });
    expect((await send("GET", "/v1/scopes")).status).toBe(503);
    expect((await tool("list_scopes", {})).status).toBe(503);
  });

  test("covers a body that never ends, and refuses one too large", async () => {
    const { send } = query({ deadlineMs: 60 });
    for (const path of ["/v1/compare", "/mcp"]) {
      const endless = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
        },
      });
      const started = Date.now();
      const response = await query({ deadlineMs: 60 }).send("POST", path, endless as never);
      expect(response.status).toBe(503);
      expect(Date.now() - started).toBeLessThan(1000);
    }
    const big = JSON.stringify({ query: "x".repeat(2 * 1024 * 1024) });
    expect((await send("POST", "/v1/memories/recall", big)).status).toBe(413);
  });
});

describe("what comes out is declared", () => {
  const session = {
    sessionId: "o/r#1",
    startedAt: at,
    endedAt: at,
    services: ["patrol"],
    spans: 1,
    errors: 0,
    inputTokens: "9007199254740993",
    outputTokens: null,
    costUsd: null,
    unpriced: 0,
    scores: [],
  };
  const reading = (answer: unknown) => {
    const base = query();
    return query({
      reader: {
        ...base.deps.reader,
        listSessions: async () => answer as never,
      },
    });
  };

  test("every tool says the shape of its answer", async () => {
    const tools = (await query().mcp("tools/list", {})).body.result?.tools ?? [];
    for (const t of tools as {
      name: string;
      outputSchema?: { type: string };
    }[])
      expect([t.name, t.outputSchema?.type]).toEqual([t.name, "object"]);
  });

  test("a large integer keeps its digits, the end says so, and nothing undeclared leaves", async () => {
    const q = reading({
      sessions: [{ ...session, internal: "row-id" }],
      nextCursor: null,
      debug: "sql",
    });
    const response = await q.send("GET", "/v1/scopes/a/sessions");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      sessions: [{ ...session, startedAt: at.toISOString(), endedAt: at.toISOString() }],
      nextCursor: null,
    });
    const over = await q.tool("list_sessions", { scope: "a" });
    expect(over.body.result?.structuredContent).toEqual(body);
  });

  test("an answer of another shape is an internal error that shows none of it", async () => {
    const q = reading({ sessions: [{ secretish: "do-not-show" }] });
    const response = await q.send("GET", "/v1/scopes/a/sessions");
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain("INTERNAL");
    expect(text).not.toContain("do-not-show");
    const over = await q.tool("list_sessions", { scope: "a" });
    expect(over.body.result?.isError).toBe(true);
    expect(JSON.stringify(over.body)).not.toContain("do-not-show");
  });
});

test("recall_memories takes one scope and requires tags", async () => {
  const { send } = query();
  const path = "/v1/memories/recall";
  expect((await send("POST", path, { scope: "a", query: "q", tags: ["phase:plan"] })).status).toBe(200);
  for (const body of [
    { scope: "a", query: "q" },
    { scopes: ["a"], query: "q", tags: ["phase:plan"] },
    { scope: "a", query: "q", tags: ["phase:plan"], mode: "pipeline" },
  ])
    expect((await send("POST", path, body)).status).toBe(400);
});
test("recall_memories answers proofCount and no source", async () => {
  const { send } = query();
  const response = await send("POST", "/v1/memories/recall", {
    scope: "a",
    query: "q",
    tags: ["phase:plan"],
  });
  const result = await response.json();
  expect(result).toMatchObject({ memories: [{ proofCount: 2 }] });
  expect(result).not.toHaveProperty("source");
});
test("recall without read on the scope is 403 with nothing partial", async () => {
  const { send, calls } = query();
  const response = await send("POST", "/v1/memories/recall", {
    scope: "w",
    query: "q",
    tags: ["phase:plan"],
  });
  expect(response.status).toBe(403);
  expect(calls).toEqual([]);
  expect(await response.json()).not.toHaveProperty("memories");
});
test("list_memories has no index states", async () => {
  const { send } = query();
  const response = await send("POST", "/v1/memories/list", { scope: "a" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ memories: [], nextCursor: null });
});
