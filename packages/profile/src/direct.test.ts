import { describe, expect, test } from "bun:test";
import { type Envelope, Refused, type SpanRecord, type TelemetryRow, type TelemetryStore } from "@tracepatrol/kernel";
import type { AcceptedMemory } from "@tracepatrol/store-postgres";
import { directSink } from "./direct";

const span = (scope: string, spanId: string, extra: Partial<SpanRecord> = {}) =>
  ({
    scope,
    traceId: "0af7651916cd43dd8448eb211c80319c",
    spanId,
    parentSpanId: null,
    sessionId: `${scope}/1`,
    serviceName: "patrol",
    environment: null,
    name: "s",
    kind: "CLIENT",
    operation: "invoke_agent",
    agentName: null,
    providerName: null,
    requestModel: null,
    responseModel: null,
    finishReasons: ["stop"],
    startedAt: new Date("2026-11-28T00:00:00.001Z"),
    endedAt: new Date("2026-11-28T00:00:01Z"),
    status: "OK",
    statusMessage: null,
    errorType: null,
    usage: {
      input: 1,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      cacheWrite1h: null,
      reasoning: null,
    },
    cost: { usdMicros: null, pricingVersion: null },
    reportedCostUsd: null,
    attributes: {},
    resourceAttributes: {},
    events: [],
    ...extra,
  }) satisfies SpanRecord;

const envelope = (record: Envelope["record"]): Envelope => ({
  acceptedAt: new Date("2026-11-28T12:00:00Z"),
  record,
});

/** Only the methods the sink uses: these tests are about the split and the refusal. */
const store = (insert: TelemetryStore["insert"], options: { ping?: () => Promise<boolean> } = {}): TelemetryStore =>
  ({
    insert,
    ping: options.ping ?? (async () => true),
  }) as unknown as TelemetryStore;

describe("the direct sink", () => {
  test("telemetry and memory envelopes go to their own stores", async () => {
    const rows: TelemetryRow[] = [];
    const memories: AcceptedMemory[] = [];
    const sink = directSink({
      telemetry: store(async (written) => {
        rows.push(...written);
      }),
      memory: async (items) => {
        memories.push(...items);
      },
    });
    await sink.accept([
      envelope({ kind: "span", span: span("a", "1") }),
      envelope({
        kind: "memory",
        memory: {
          scope: "a",
          documentId: "d1",
          content: "x",
          context: "",
          tags: ["kind:finding"],
          occurredAt: new Date("2026-11-28T00:00:00Z"),
          sessionId: null,
          metadata: {},
        },
      }),
    ]);
    expect(rows.map((row) => row.record.kind)).toEqual(["span"]);
    expect(memories.map((item) => item.memory.documentId)).toEqual(["d1"]);
  });

  test("a permanently refused record is counted, the rest is stored", async () => {
    const stored: string[] = [];
    const refused = span("a", "bad", { attributes: { tooLong: "x" } });
    const insert: TelemetryStore["insert"] = async (rows) => {
      if (rows.some((row) => row.record.kind === "span" && row.record.span.spanId === "bad"))
        throw Object.assign(new Error("value too long"), { errno: "22001" });
      for (const row of rows) if (row.record.kind === "span") stored.push(row.record.span.spanId);
    };
    const sink = directSink({
      telemetry: store(insert),
      memory: async () => {},
    });
    const outcome = await sink
      .accept([
        envelope({ kind: "span", span: span("a", "good-1") }),
        envelope({ kind: "span", span: refused }),
        envelope({ kind: "span", span: span("a", "good-2") }),
      ])
      .catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(Refused);
    expect((outcome as Refused).records).toBe(1);
    expect(stored).toEqual(["good-1", "good-2"]);
  });

  test("a store that is down rejects the whole batch as transient", async () => {
    const down = Object.assign(new Error("connection refused"), {
      code: "ECONNREFUSED",
    });
    const sink = directSink({
      telemetry: store(async () => {
        throw down;
      }),
      memory: async () => {},
    });
    const outcome = await sink
      .accept([envelope({ kind: "span", span: span("a", "1") }), envelope({ kind: "span", span: span("a", "2") })])
      .catch((error: unknown) => error);
    expect(outcome).toBe(down);
    expect(outcome).not.toBeInstanceOf(Refused);
  });

  test("a failure the classifier does not know rejects the batch and drops nothing", async () => {
    const odd = new Error("something unexpected");
    const sink = directSink({
      telemetry: store(async () => {
        throw odd;
      }),
      memory: async () => {},
    });
    const outcome = await sink
      .accept([envelope({ kind: "span", span: span("a", "1") })])
      .catch((error: unknown) => error);
    expect(outcome).toBe(odd);
    expect(outcome).not.toBeInstanceOf(Refused);
  });
});
