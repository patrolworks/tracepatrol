/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import type { TelemetryRecord } from "@tracepatrol/kernel";
import { decide, decodeEnvelope, type Envelope, encodeEnvelope, messageId, subjectOf } from "./index";

const BIG = 9007199254740993n;
const at = new Date("2026-11-28T01:02:03.004Z");
const base = { scope: "repo-a", serviceName: "patrol" };
/** Attributes that look like the typed fields: they have to stay what they are. */
const lookalike = {
  time: "2026-11-28T01:02:03.004Z",
  count: "9007199254740993",
  nested: { startedAt: at.toISOString(), intValue: "12" },
};

const RECORDS: TelemetryRecord[] = [
  {
    kind: "span",
    span: {
      ...base,
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      parentSpanId: null,
      sessionId: "o/r#1",
      environment: null,
      name: "s",
      kind: "CLIENT",
      operation: "invoke_agent",
      agentName: null,
      providerName: null,
      requestModel: null,
      responseModel: null,
      finishReasons: [],
      startedAt: at,
      endedAt: at,
      status: "OK",
      statusMessage: null,
      errorType: null,
      usage: {
        input: 1,
        output: 0,
        cacheRead: null,
        cacheWrite: null,
        cacheWrite1h: null,
        reasoning: null,
      },
      cost: { usdMicros: BIG, pricingVersion: "v" },
      reportedCostUsd: null,
      attributes: lookalike,
      resourceAttributes: {},
      events: [{ name: "e", time: at, attributes: lookalike }],
    },
  },
  {
    kind: "log",
    log: {
      ...base,
      id: "i",
      time: at,
      eventName: null,
      severityNumber: 0,
      severityText: null,
      body: lookalike,
      traceId: null,
      spanId: null,
      sessionId: null,
      attributes: lookalike,
      resourceAttributes: {},
    },
  },
  {
    kind: "evaluation",
    evaluation: {
      scope: "repo-a",
      id: "i",
      time: at,
      name: "n",
      score: 1,
      label: null,
      explanation: null,
      traceId: null,
      spanId: null,
      responseId: null,
      sessionId: "s",
    },
  },
  {
    kind: "metric",
    point: {
      ...base,
      seriesId: "s",
      name: "m",
      unit: "",
      type: "histogram",
      instrumentationScope: { name: "", version: "", attributes: {} },
      temporality: "delta",
      monotonic: false,
      startTimeUnixNano: null,
      timeUnixNano: 1795836000000000001n,
      noRecordedValue: false,
      value: null,
      intValue: -BIG,
      count: BIG,
      sum: 1,
      min: null,
      max: null,
      bounds: [1],
      bucketCounts: [BIG, 0n],
      detail: null,
      exemplars: [
        {
          timeUnixNano: 1795836000000000002n,
          value: null,
          intValue: BIG,
          traceId: null,
          spanId: null,
          filteredAttributes: lookalike,
        },
      ],
      attributes: lookalike,
      resourceAttributes: {},
    },
  },
  {
    kind: "memory",
    memory: {
      scope: "repo-a",
      documentId: "d",
      content: "c",
      context: "x",
      tags: ["t"],
      occurredAt: at,
      sessionId: null,
      metadata: lookalike,
    },
  },
];

describe("envelope", () => {
  test("every kind comes back as it left, with its dates and big integers", () => {
    for (const record of RECORDS) {
      const envelope: Envelope = { acceptedAt: at, record };
      expect(decodeEnvelope(encodeEnvelope(envelope))).toStrictEqual(envelope);
    }
  });

  test("a number JSON cannot write goes as its name, as ProtoJSON does", () => {
    const record = structuredClone(RECORDS[1]) as Extract<TelemetryRecord, { kind: "log" }>;
    record.log.body = [Number.NaN, Number.NEGATIVE_INFINITY];
    const back = decodeEnvelope(encodeEnvelope({ acceptedAt: at, record }));
    expect(back.record).toMatchObject({
      log: { body: ["NaN", "-Infinity"] },
    });
  });

  test("bytes that are not a message throw", () => {
    for (const text of ["", "{", "{}", '{"record":{"kind":"nope"}}'])
      expect(() => decodeEnvelope(new TextEncoder().encode(text))).toThrow();
  });

  test("the subject carries kind and scope; the id depends on the record only", () => {
    const [span, log] = RECORDS as [TelemetryRecord, TelemetryRecord];
    expect(subjectOf(span)).toBe("telemetry.span.repo-a");
    expect(messageId(span)).toBe(messageId(structuredClone(span)));
    expect(messageId(span)).not.toBe(messageId(log));
    const other = structuredClone(span) as typeof span & { kind: "span" };
    other.span.scope = "repo-b";
    expect(messageId(other)).not.toBe(messageId(span));
  });
});

describe("decide", () => {
  test("permanent gives up at once; unknown on the tenth; transient never", () => {
    expect(decide("permanent", 1)).toEqual({ kind: "dead" });
    expect(decide("unknown", 9).kind).toBe("retry");
    expect(decide("unknown", 10)).toEqual({ kind: "dead" });
    expect(decide("transient", 1000)).toEqual({
      kind: "retry",
      delaySeconds: 300,
    });
  });

  test("the delay doubles up to five minutes", () => {
    const delay = (attempt: number) => {
      const outcome = decide("transient", attempt);
      return outcome.kind === "retry" ? outcome.delaySeconds : null;
    };
    expect([1, 2, 3, 9, 10, 11].map(delay)).toEqual([1, 2, 4, 256, 300, 300]);
  });
});
