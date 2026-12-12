/// <reference types="bun-types" />
/**
 * Conformance with the real OpenTelemetry SDKs: each emitter runs as its own process against the gateway over real
 * HTTP, in every content capture mode, and what the gateway would publish is checked. Needs `uv` for the Python
 * emitter and no servers, so it only runs with `bun run test:sdk`.
 */
import { describe, expect, test } from "bun:test";
import type { Envelope } from "@tracepatrol/bus";
import { createGateway } from "@tracepatrol/gateway/handler";
import type { TelemetryRecord } from "@tracepatrol/kernel";

const enabled = process.env.SDK_CONFORMANCE === "1";
const TOKEN = "sdk-token";
const MODES = ["NO_CONTENT", "SPAN_ONLY", "EVENT_ONLY", "SPAN_AND_EVENT"] as const;

const EMITTERS = [
  {
    name: "Python SDK + util-genai (protobuf)",
    command: ["uv", "run", "--quiet", "--script", "emit.py"],
    session: "sdk#python",
    env: { OTEL_RESOURCE_ATTRIBUTES: "service.namespace=patrol-app" },
  },
  {
    name: "JavaScript SDK (protobuf)",
    command: [process.execPath, "emit.ts"],
    session: "sdk#js",
    env: {},
  },
  {
    name: "JavaScript SDK (JSON)",
    command: [process.execPath, "emit.ts"],
    session: "sdk#js",
    env: { OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" },
  },
];

async function run(emitter: (typeof EMITTERS)[number], mode: string) {
  const published: Envelope[] = [];
  const answers: { path: string; status: number; body: string }[] = [];
  const gateway = createGateway({
    authenticate: async (header) =>
      header === `Bearer ${TOKEN}`
        ? {
            credentialId: "c",
            principal: "sdk",
            roles: new Map([["patrol-app", new Set(["write" as const])]]),
          }
        : null,
    sink: {
      accept: async (envelopes) => {
        published.push(...envelopes);
      },
      status: async () => [],
      ping: async () => true,
      close: async () => {},
    },
    ping: async () => true,
    maxBodyBytes: 4 * 1024 * 1024,
    retryAfterSeconds: 1,
    deadlineMs: 10_000,
    maxPublishBytes: 64 * 1024 * 1024,
    clock: () => performance.now(),
    consumers: [],
    now: () => new Date(),
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const response = await gateway(request);
      answers.push({
        path: new URL(request.url).pathname,
        status: response.status,
        body: await response.clone().text(),
      });
      return response;
    },
  });
  try {
    const child = Bun.spawn(emitter.command, {
      cwd: import.meta.dir,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${server.port}`,
        OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer%20${TOKEN}`,
        OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: mode,
        ...emitter.env,
      },
    });
    const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code, errors).toBe(0);
  } finally {
    server.stop(true);
  }
  const records = published.map((envelope) => envelope.record);
  const of = <K extends TelemetryRecord["kind"]>(kind: K) =>
    records.filter((r): r is Extract<TelemetryRecord, { kind: K }> => r.kind === kind);
  return { answers, of };
}

describe.skipIf(!enabled)("real SDK conformance", () => {
  for (const emitter of EMITTERS)
    for (const mode of MODES)
      test(`${emitter.name}, ${mode}`, async () => {
        const { answers, of } = await run(emitter, mode);

        expect(new Set(answers.map((a) => a.path))).toEqual(new Set(["/v1/traces", "/v1/logs", "/v1/metrics"]));
        // Fully accepted: an empty protobuf response or an empty JSON object, without partialSuccess.
        expect(answers.filter((a) => a.status !== 200 || (a.body !== "" && a.body !== "{}"))).toEqual([]);

        const spans = of("span").map((r) => r.span);
        expect(spans.map((s) => s.name).sort()).toEqual([
          "chat claude-opus-5-5",
          "execute_tool bash",
          "invoke_agent planner",
        ]);
        const chat = spans.find((s) => s.operation === "chat");
        expect(chat).toMatchObject({
          scope: "patrol-app",
          sessionId: emitter.session,
          providerName: "anthropic",
          requestModel: "claude-opus-5-5",
          usage: { input: 1200, output: 300 },
        });
        // 1200 × $4 + 300 × $20 per 1M tokens.
        expect(chat?.cost.usdMicros).toBe(10_800n);

        // Content never stays on a span; captured, it is on a log.
        expect(JSON.stringify(spans.map((s) => [s.attributes, s.events]))).not.toContain("Add the column first.");
        const logs = of("log").map((r) => r.log);
        expect(logs.some((l) => JSON.stringify(l.attributes).includes("Add the column first."))).toBe(
          mode !== "NO_CONTENT",
        );
        expect(logs.some((l) => l.body === "plan ready")).toBe(true);

        expect(of("evaluation").map((r) => [r.evaluation.name, r.evaluation.score])).toEqual([["correctness", 0.9]]);
        expect(of("metric").length).toBeGreaterThan(0);
      }, 180_000);
});
