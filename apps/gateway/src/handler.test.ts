/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { type Envelope, encodeEnvelope, Refused, type TelemetrySink } from "@tracepatrol/kernel";
import { decodeStatus, encodeExportResponse, encodeRequest } from "@tracepatrol/otlp";
import { createGateway, type GatewayDeps } from "./handler";

const attr = (key: string, value: string) => ({
  key,
  value: { stringValue: value },
});
const logs = (records: Record<string, unknown>[], namespace = "repo-a") => ({
  resourceLogs: [
    {
      resource: { attributes: [attr("service.namespace", namespace)] },
      scopeLogs: [{ logRecords: records }],
    },
  ],
});
const line = (body: string) => ({
  timeUnixNano: "1795836000000000000",
  body: { stringValue: body },
});
const memory = {
  resourceSpans: [
    {
      resource: { attributes: [attr("service.namespace", "repo-a")] },
      scopeSpans: [
        {
          spans: [
            {
              traceId: "0af7651916cd43dd8448eb211c80319c",
              spanId: "b7ad6b7169203331",
              name: "m",
              attributes: [
                attr("gen_ai.operation.name", "upsert_memory"),
                attr("gen_ai.memory.records", '[{"content":"x"}]'),
              ],
            },
          ],
        },
      ],
    },
  ],
};

type Overrides = Omit<Partial<GatewayDeps>, "sink"> & {
  sink?: Partial<TelemetrySink>;
};

function gateway(extra: Overrides = {}) {
  const published: Envelope[] = [];
  const sink: TelemetrySink = {
    accept: async (envelopes) => {
      published.push(...envelopes);
    },
    status: async () => [
      { id: "telemetry", pending: 0, oldestSeconds: null },
      { id: "memory", pending: 0, oldestSeconds: null },
    ],
    ping: async () => true,
    close: async () => {},
    ...extra.sink,
  };
  const deps: GatewayDeps = {
    authenticate: async (header) => {
      if (header !== "Bearer good" && header !== "Bearer reader") return null;
      return {
        credentialId: "c",
        principal: "p",
        roles: new Map([["repo-a", new Set(header === "Bearer good" ? ["write"] : ["read"])]]) as never,
      };
    },
    ping: async () => true,
    maxBodyBytes: 40 * 1024 * 1024,
    retryAfterSeconds: 5,
    deadlineMs: 5000,
    consumers: ["telemetry", "memory"],
    maxPublishBytes: 64 * 1024 * 1024,
    clock: () => performance.now(),
    now: () => new Date("2026-11-28T12:00:00Z"),
    ...extra,
    sink,
  };
  const handle = createGateway(deps);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    handle(
      new Request(`http://g${path}`, {
        method: "POST",
        headers: {
          authorization: "Bearer good",
          "content-type": "application/json",
          ...headers,
        },
        body: body instanceof Uint8Array || typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  const get = (path: string) => handle(new Request(`http://g${path}`));
  return { published, post, get };
}
const PROTOBUF = { "content-type": "application/x-protobuf" };
const bytes = async (response: Response): Promise<Uint8Array> => new Uint8Array(await response.arrayBuffer());
/** The encoder returns a `Buffer`; the bytes are what matters. */
const plain = (data: Uint8Array): Uint8Array => new Uint8Array(data);

describe("gateway ingest", () => {
  test("an accepted export is 200 and empty, in JSON and protobuf", async () => {
    const { post, published } = gateway();
    const json = await post("/v1/logs", logs([line("a")]));
    expect(json.status).toBe(200);
    expect(await json.json()).toEqual({});
    const proto = await post("/v1/logs", encodeRequest("logs", logs([line("b")])), PROTOBUF);
    expect(proto.status).toBe(200);
    expect(await bytes(proto)).toEqual(plain(encodeExportResponse("logs")));
    expect(published.map((e) => e.record.kind)).toEqual(["log", "log"]);
  });

  test("an empty export publishes nothing", async () => {
    const { post, published } = gateway({
      sink: {
        accept: async () => {
          throw new Error("not to be called");
        },
      },
    });
    expect((await post("/v1/traces", {})).status).toBe(200);
    expect(published).toEqual([]);
  });

  test("a resource of another scope goes to partialSuccess, in both encodings", async () => {
    const { post, published } = gateway();
    const other = logs([line("a"), line("b")], "repo-b");
    const json = await post("/v1/logs", other);
    expect(await json.json()).toEqual({
      partialSuccess: {
        rejectedLogRecords: 2,
        errorMessage: expect.stringContaining("scope"),
      },
    });
    const proto = await post("/v1/logs", encodeRequest("logs", other), PROTOBUF);
    expect(await bytes(proto)).toEqual(
      plain(
        encodeExportResponse("logs", {
          rejected: 2,
          errorMessage: "missing or invalid scope (resource service.namespace)",
        }),
      ),
    );
    expect(published).toEqual([]);
  });

  test("without a token 401; with nothing to write 403", async () => {
    const { post } = gateway();
    expect((await post("/v1/logs", {}, { authorization: "Bearer bad" })).status).toBe(401);
    expect((await post("/v1/logs", {}, { authorization: "Bearer reader" })).status).toBe(403);
  });

  test("a database or queue that is down is 503 with Retry-After, never 401", async () => {
    const down = async () => {
      throw new Error("down");
    };
    for (const extra of [{ authenticate: down }, { sink: { accept: down } }] as Overrides[]) {
      const response = await gateway(extra).post("/v1/traces", memory);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
    }
  });

  test("a body over the limit is 413, compressed or not", async () => {
    const { post } = gateway({ maxBodyBytes: 1024 });
    const big = JSON.stringify(logs([line("x".repeat(5000))]));
    expect((await post("/v1/logs", big)).status).toBe(413);
    const bomb = gzipSync(Buffer.alloc(50 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(60_000);
    const small = gateway({ maxBodyBytes: 60_000 });
    expect((await small.post("/v1/logs", bomb, { "content-encoding": "gzip" })).status).toBe(413);
  });

  test("gzip is read; what cannot be read is 400", async () => {
    const { post, published } = gateway();
    const ok = await post("/v1/logs", gzipSync(JSON.stringify(logs([line("a")]))), { "content-encoding": "gzip" });
    expect(ok.status).toBe(200);
    expect(published).toHaveLength(1);
    for (const response of [
      await post("/v1/logs", "not gzip", { "content-encoding": "gzip" }),
      await post("/v1/logs", "{nope"),
      await post("/v1/logs", "x", { "content-encoding": "br" }),
    ])
      expect(response.status).toBe(400);
    const proto = await post("/v1/logs", new Uint8Array([255, 255, 255]), PROTOBUF);
    expect(proto.status).toBe(400);
    expect(proto.headers.get("content-type")).toBe("application/x-protobuf");
    expect(decodeStatus(await bytes(proto)).code).toBe(3);
  });

  test("a record too large for the queue is rejected and the others go", async () => {
    const { post, published } = gateway();
    const response = await post("/v1/logs", logs([line("x".repeat(9 * 1024 * 1024)), line("small")]));
    expect(await response.json()).toMatchObject({
      partialSuccess: { rejectedLogRecords: 1 },
    });
    expect(published).toHaveLength(1);
  });

  test("a secret of the request is not in what was published", async () => {
    const { post, published } = gateway();
    await post("/v1/logs", logs([line("token ghp_abcdefghijkl1234")]));
    const written = published.map((e) => new TextDecoder().decode(encodeEnvelope(e)));
    expect(written.join()).not.toContain("ghp_");
    expect(written.join()).toContain("[redacted]");
  });

  test("anything else is 404", async () => {
    const { get, post } = gateway();
    expect((await get("/v1/logs")).status).toBe(404);
    expect((await post("/v1/other", {})).status).toBe(404);
  });
});

describe("health", () => {
  test("ok with each consumer; degraded when one is far behind", async () => {
    const live = await gateway().get("/health/live");
    expect(await live.json()).toEqual({ status: "live" });
    const ok = await gateway().get("/health");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      status: "ok",
      consumers: [{ id: "telemetry" }, { id: "memory" }],
    });
    const late = await gateway({
      sink: {
        status: async () => [{ id: "telemetry", pending: 3, oldestSeconds: 194_401 }],
      },
    }).get("/health");
    expect(late.status).toBe(200);
    expect(await late.json()).toMatchObject({ status: "degraded" });
  });

  test("503 with the queue or the database down", async () => {
    const down = async () => {
      throw new Error("down");
    };
    for (const extra of [{ sink: { status: down } }, { ping: async () => false }] as Overrides[]) {
      const response = await gateway(extra).get("/health");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ status: "degraded" });
    }
  });
});

describe("review of plan 2", () => {
  const never = () => new Promise<never>(() => {});
  const huge = "x".repeat(9 * 1024 * 1024);
  const spanWith = (spanId: string, attributes: unknown[]) => ({
    traceId: "0af7651916cd43dd8448eb211c80319c",
    spanId,
    name: "s",
    attributes,
  });
  const request = (spans: unknown[]) => ({
    resourceSpans: [
      {
        resource: { attributes: [attr("service.namespace", "repo-a")] },
        scopeSpans: [{ spans }],
      },
    ],
  });

  test("a span is rejected once, however many records it made", async () => {
    const { post, published } = gateway();
    const response = await post(
      "/v1/traces",
      request([
        spanWith("1111111111111111", [attr("big", huge), attr("gen_ai.input.messages", huge)]),
        spanWith("2222222222222222", []),
      ]),
    );
    expect(await response.json()).toMatchObject({
      partialSuccess: { rejectedSpans: 1 },
    });
    expect(published).toHaveLength(1);
  });

  test("losing only the content of a span is a warning, not a rejected span", async () => {
    const { post, published } = gateway();
    const response = await post(
      "/v1/traces",
      request([spanWith("1111111111111111", [attr("gen_ai.input.messages", huge)])]),
    );
    expect(await response.json()).toEqual({
      partialSuccess: {
        rejectedSpans: 0,
        errorMessage: expect.stringContaining("too large"),
      },
    });
    expect(published.map((e) => e.record.kind)).toEqual(["span"]);
  });

  test("what does not answer in time is 503, not a request left hanging", async () => {
    for (const extra of [{ authenticate: never }, { sink: { accept: never } }] as Overrides[]) {
      const response = await gateway({ ...extra, deadlineMs: 50 }).post("/v1/traces", memory);
      expect(response.status).toBe(503);
    }
    for (const extra of [{ sink: { status: never } }, { ping: never }] as Overrides[]) {
      const response = await gateway({ ...extra, deadlineMs: 50 }).get("/health");
      expect(response.status).toBe(503);
    }
  });

  test("a consumer that is gone shows in health", async () => {
    const response = await gateway({
      sink: {
        status: async () => [{ id: "memory", pending: 0, oldestSeconds: null }],
      },
    }).get("/health");
    expect(await response.json()).toMatchObject({
      status: "degraded",
      missing: ["telemetry"],
    });
  });
});

describe("one deadline for the whole request", () => {
  /** A body that sends something and never ends. */
  const endless = () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
      cancel() {
        cancelled = true;
      },
    });
    return { stream, cancelled: () => cancelled };
  };
  const post = (handle: ReturnType<typeof createGateway>, body: unknown) =>
    handle(
      new Request("http://g/v1/logs", {
        method: "POST",
        headers: {
          authorization: "Bearer good",
          "content-type": "application/json",
        },
        body: body as ReadableStream,
      }),
    );
  const deps = (extra: Overrides = {}): GatewayDeps => ({
    authenticate: async () => ({
      credentialId: "c",
      principal: "p",
      roles: new Map([
        ["repo-a", new Set(["write" as const])],
        ["repo-b", new Set(["write" as const])],
        ["repo-c", new Set(["write" as const])],
      ]),
    }),
    ping: async () => true,
    maxBodyBytes: 1024 * 1024,
    retryAfterSeconds: 5,
    deadlineMs: 60,
    consumers: ["telemetry", "memory"],
    maxPublishBytes: 64 * 1024 * 1024,
    clock: () => performance.now(),
    now: () => new Date(),
    ...extra,
    sink: {
      accept: extra.sink?.accept ?? (async () => {}),
      status: extra.sink?.status ?? (async () => []),
      ping: extra.sink?.ping ?? (async () => true),
      close: extra.sink?.close ?? (async () => {}),
    },
  });

  test("a body that never ends is given up on and let go", async () => {
    const body = endless();
    const started = Date.now();
    const response = await post(createGateway(deps()), body.stream);
    expect(response.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(body.cancelled()).toBe(true);
  });

  test("a body over the limit is 413 as it arrives, without a length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const response = await post(createGateway(deps({ maxBodyBytes: 256 * 1024, deadlineMs: 5000 })), stream);
    expect(response.status).toBe(413);
  });

  test("waits add up to one deadline, and nothing is published after it", async () => {
    let published = false;
    const base = deps();
    const handle = createGateway(
      deps({
        authenticate: async (header) => {
          await Bun.sleep(80);
          return base.authenticate(header);
        },
        sink: {
          accept: async () => {
            published = true;
          },
        },
      }),
    );
    const response = await handle(
      new Request("http://g/v1/traces", {
        method: "POST",
        headers: {
          authorization: "Bearer good",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          resourceSpans: ["repo-a", "repo-b", "repo-c"].map((scope) => ({
            resource: { attributes: [attr("service.namespace", scope)] },
            scopeSpans: memory.resourceSpans[0]?.scopeSpans,
          })),
        }),
      }),
    );
    expect(response.status).toBe(503);
    await Bun.sleep(60);
    expect(published).toBe(false);
  });
});

describe("the warning of a partial success", () => {
  test("does not speak of content lost when the item it came from was refused", async () => {
    const huge = "x".repeat(9 * 1024 * 1024);
    const { post } = gateway();
    const one = (spanId: string, attributes: unknown[]) => ({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId,
      name: "s",
      attributes,
    });
    const response = await post("/v1/traces", {
      resourceSpans: [
        {
          resource: { attributes: [attr("service.namespace", "repo-a")] },
          scopeSpans: [
            {
              spans: [
                one("1111111111111111", [attr("big", huge), attr("gen_ai.input.messages", huge)]),
                one("2222222222222222", []),
              ],
            },
          ],
        },
      ],
    });
    expect(await response.json()).toEqual({
      partialSuccess: {
        rejectedSpans: 1,
        errorMessage: "a record is too large",
      },
    });
  });
});

describe("what a request turns into", () => {
  const many = (count: number, padding: number) => ({
    resourceLogs: [
      {
        resource: {
          attributes: [attr("service.namespace", "repo-a"), attr("big", "x".repeat(padding))],
        },
        scopeLogs: [
          {
            logRecords: Array.from({ length: count }, (_, i) => line(`l${i}`)),
          },
        ],
      },
    ],
  });

  test("more than the queue is given at once is 413, and nothing is published", async () => {
    // Each record carries the resource: 200 KB of request become 20 MB of messages.
    const { post, published } = gateway({ maxPublishBytes: 1024 * 1024 });
    const response = await post("/v1/logs", many(100, 200_000));
    expect(response.status).toBe(413);
    expect(published).toEqual([]);
  });

  test("preparation that outlasts the deadline is 503, and nothing is published", async () => {
    // The clock jumps while the records are prepared, as it would in a long synchronous stretch.
    let now = 0;
    const { post, published } = gateway({
      deadlineMs: 1000,
      clock: () => {
        now += 500;
        return now;
      },
    });
    const response = await post("/v1/logs", many(500, 10));
    expect(response.status).toBe(503);
    expect(published).toEqual([]);
  });

  test("the queue is told when the request is given up", async () => {
    let seen: AbortSignal | undefined;
    const { post } = gateway({
      deadlineMs: 40,
      sink: {
        accept: (_, signal) => {
          seen = signal;
          return new Promise<never>(() => {});
        },
      },
    });
    expect((await post("/v1/logs", many(1, 1))).status).toBe(503);
    expect(seen?.aborted).toBe(true);
  });
});

describe("the sink port", () => {
  test("refused records in direct mode answer 200 with partialSuccess", async () => {
    const { post, published } = gateway({
      sink: {
        accept: async (envelopes) => {
          published.push(...envelopes.slice(0, -1));
          throw new Refused(1);
        },
      },
    });
    const response = await post("/v1/logs", logs([line("a"), line("b")]));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      partialSuccess: {
        rejectedLogRecords: 1,
        errorMessage: "the store refused a record",
      },
    });
    expect(published).toHaveLength(1);
  });

  test("transient sink failure answers 503 with Retry-After", async () => {
    const response = await gateway({
      sink: {
        accept: async () => {
          throw new Error("connection refused");
        },
      },
    }).post("/v1/logs", logs([line("a")]));
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
  });
});
