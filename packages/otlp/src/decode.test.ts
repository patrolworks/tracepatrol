import { describe, expect, test } from "bun:test";
import type { TelemetryRecord } from "@tracepatrol/kernel";
import { decode, readBody } from "./index";
import { encodeRequest } from "./protobuf";
import { attrs, logs, metrics, SPAN, span, T0, T1, TRACE, traces } from "./testing";

const context = {
  scopeFor: (resource: Record<string, unknown>) => (resource["service.namespace"] as string | undefined) ?? null,
  now: new Date("2026-11-28T12:00:00Z"),
};
const of = <K extends TelemetryRecord["kind"]>(records: TelemetryRecord[], kind: K) =>
  records.filter((r): r is Extract<TelemetryRecord, { kind: K }> => r.kind === kind);
const spanOf = (body: unknown) => {
  const [first] = of(decode("traces", body, context).records, "span");
  if (!first) throw new Error("no span");
  return first.span;
};

const AGENT = {
  "gen_ai.operation.name": "invoke_agent",
  "gen_ai.conversation.id": "o/r#1",
  "gen_ai.agent.name": "developer",
  "gen_ai.provider.name": "anthropic",
  "gen_ai.request.model": "claude-opus-5-5",
  "gen_ai.usage.input_tokens": 300000,
  "gen_ai.usage.output_tokens": 0,
  "gen_ai.usage.cache_write.input_tokens": 100000,
  "tracepatrol.usage.cache_write.1h_input_tokens": 60000,
  "tracepatrol.usage.cost": 1.25,
  "patrol.stage": "build",
};

describe("spans", () => {
  test("an agent record carries usage, the gateway's price and the producer's own figure", () => {
    const s = spanOf(traces([span(AGENT)]));
    expect(s).toMatchObject({
      scope: "repo-a",
      traceId: TRACE,
      spanId: SPAN,
      parentSpanId: null,
      sessionId: "o/r#1",
      serviceName: "patrol",
      environment: "local",
      kind: "CLIENT",
      operation: "invoke_agent",
      agentName: "developer",
      responseModel: null,
      errorType: null,
      usage: {
        input: 300000,
        output: 0,
        cacheRead: null,
        cacheWrite: 100000,
        cacheWrite1h: 60000,
        reasoning: null,
      },
      reportedCostUsd: 1.25,
    });
    expect(s.cost.usdMicros).toBe(1_480_000n);
    expect(s.attributes["patrol.stage"]).toBe("build");
    expect(s.endedAt.getTime() - s.startedAt.getTime()).toBe(42_000);
  });

  test("what was not reported is null, never zero", () => {
    const s = spanOf(traces([span({})]));
    expect(s.usage).toEqual({
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      cacheWrite1h: null,
      reasoning: null,
    });
    expect(s.operation).toBeNull();
    expect(s.cost).toEqual({ usdMicros: null, pricingVersion: null });
    expect(s.reportedCostUsd).toBeNull();
    expect(s.sessionId).toBe(TRACE);
  });

  test("a token count that is negative, fractional or too large to be exact is not a count", () => {
    const body = traces([
      span(
        {},
        {
          attributes: [
            { key: "gen_ai.usage.input_tokens", value: { intValue: "-5" } },
            {
              key: "gen_ai.usage.output_tokens",
              value: { intValue: "9007199254740993" },
            },
            {
              key: "gen_ai.usage.reasoning.output_tokens",
              value: { doubleValue: 1.5 },
            },
            { key: "big", value: { intValue: "9007199254740993" } },
          ],
        },
      ),
    ]);
    const s = spanOf(body);
    expect(s.usage).toMatchObject({
      input: null,
      output: null,
      reasoning: null,
    });
    expect(s.attributes.big).toBe("9007199254740993");
  });

  test("a span that ends before it starts lasts nothing", () => {
    const s = spanOf(traces([span({}, { startTimeUnixNano: T1, endTimeUnixNano: T0 })]));
    expect(s.endedAt).toEqual(s.startedAt);
  });

  test("message content leaves the span and becomes one inference-detail log", () => {
    const content = {
      "gen_ai.operation.name": "chat",
      "gen_ai.input.messages": '[{"role":"user"}]',
    };
    const { records } = decode("traces", traces([span(content)]), context);
    expect(of(records, "span")[0]?.span.attributes["gen_ai.input.messages"]).toBeUndefined();
    const [log] = of(records, "log");
    expect(log?.log).toMatchObject({
      eventName: "gen_ai.client.inference.operation.details",
      traceId: TRACE,
      spanId: SPAN,
    });
    expect(log?.log.attributes["gen_ai.input.messages"]).toBe('[{"role":"user"}]');
  });

  test("a memory write is a light span plus one memory record per item", () => {
    const records = [
      {
        id: "doc-1",
        content: "Assert the type too",
        metadata: {
          tags: ["build", "build"],
          context: "review",
          occurredAt: "2026-11-01T00:00:00Z",
          issue: 7,
        },
      },
      { content: "No id here" },
    ];
    const out = decode(
      "traces",
      traces([
        span({
          "gen_ai.operation.name": "upsert_memory",
          "gen_ai.memory.records": JSON.stringify(records),
        }),
      ]),
      context,
    );
    expect(out.rejected).toBe(0);
    expect(of(out.records, "span")[0]?.span.attributes["gen_ai.memory.records"]).toBeUndefined();
    const memory = of(out.records, "memory").map((r) => r.memory);
    expect(memory[0]).toMatchObject({
      scope: "repo-a",
      documentId: "doc-1",
      content: "Assert the type too",
      context: "review",
      tags: ["build"],
      sessionId: null,
      metadata: { issue: 7 },
    });
    expect(memory[0]?.occurredAt.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(memory[1]?.documentId).toBe(`span:${TRACE}:${SPAN}:1`);
  });

  test("a memory span for another store, or without content, is rejected whole", () => {
    const bad = (extra: Record<string, unknown>) =>
      decode("traces", traces([span({ "gen_ai.operation.name": "upsert_memory", ...extra })]), context);
    expect(
      bad({
        "gen_ai.memory.store.id": "other",
        "gen_ai.memory.records": '[{"content":"x"}]',
      }),
    ).toMatchObject({ records: [], rejected: 1 });
    expect(bad({ "gen_ai.memory.records": '[{"content":"  "}]' })).toMatchObject({ records: [], rejected: 1 });
  });

  test("a memory write with one item that cannot be stored is rejected whole", () => {
    const out = decode(
      "traces",
      traces([
        span({
          "gen_ai.operation.name": "upsert_memory",
          "gen_ai.memory.records": '[{"content":"kept?"},{"content":" "}]',
        }),
      ]),
      context,
    );
    expect(out).toMatchObject({ records: [], rejected: 1 });
  });

  test("secrets are masked wherever they are, nested lists and maps included", () => {
    const s = spanOf(
      traces([
        span({
          nested: {
            list: [{ password: "plain-secret" }, "ghp_abcdefghijkl1234"],
          },
        }),
      ]),
    );
    expect(s.attributes.nested).toEqual({
      list: [{ password: "[redacted]" }, "[redacted]"],
    });
  });

  test("without a scope, or with an invalid one, nothing is stored", () => {
    for (const resource of [{ "service.name": "x" }, { "service.namespace": "Not Valid" }]) {
      const out = decode("traces", traces([span({})], resource), context);
      expect(out.records).toEqual([]);
      expect(out.rejected).toBe(1);
      expect(out.message).toContain("scope");
    }
  });

  test("an invalid trace id is rejected and the other spans of the request go through", () => {
    const out = decode("traces", traces([span({}, { traceId: "xyz" }), span({})]), context);
    expect(out.rejected).toBe(1);
    expect(out.records).toHaveLength(1);
  });
});

describe("logs", () => {
  const record = (
    eventName: string | undefined,
    attributes: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) => ({
    timeUnixNano: T0,
    traceId: TRACE,
    spanId: SPAN,
    ...(eventName ? { eventName } : {}),
    attributes: attrs(attributes),
    ...extra,
  });

  test("an evaluation becomes an evaluation and not a log", () => {
    const out = decode(
      "logs",
      logs([
        record("gen_ai.evaluation.result", {
          "gen_ai.evaluation.name": "build.tests",
          "gen_ai.evaluation.score.value": 4.5,
          "gen_ai.evaluation.explanation": "ok",
        }),
      ]),
      context,
    );
    expect(of(out.records, "log")).toEqual([]);
    expect(of(out.records, "evaluation")[0]?.evaluation).toMatchObject({
      name: "build.tests",
      score: 4.5,
      label: null,
      explanation: "ok",
      spanId: SPAN,
      sessionId: null,
    });
  });

  test("a malformed evaluation is rejected and its neighbours go through", () => {
    const out = decode(
      "logs",
      logs([record("gen_ai.evaluation.result", { "gen_ai.evaluation.name": "x" }), record("execution.failed", {})]),
      context,
    );
    expect(out.rejected).toBe(1);
    expect(of(out.records, "log")).toHaveLength(1);
  });

  test("a log keeps its event name and body, and the same log has the same id", () => {
    const body = logs([
      record(
        "execution.accepted",
        { "gen_ai.conversation.id": "o/r#1" },
        { severityNumber: 9, body: { stringValue: "done" } },
      ),
    ]);
    const [first] = of(decode("logs", body, context).records, "log");
    const [again] = of(decode("logs", body, { ...context, now: new Date() }).records, "log");
    expect(first?.log).toMatchObject({
      eventName: "execution.accepted",
      body: "done",
      severityNumber: 9,
      sessionId: "o/r#1",
    });
    expect(again?.log.id).toBe(first?.log.id);
  });

  test("logs a microsecond apart are two logs", () => {
    const at = (nanos: string) => record("x", {}, { timeUnixNano: nanos, body: { stringValue: "same" } });
    const ids = of(
      decode("logs", logs([at("1795836000000001000"), at("1795836000000002000")]), context).records,
      "log",
    ).map((r) => r.log.id);
    expect(new Set(ids).size).toBe(2);
  });

  test("a span id without a trace id is rejected", () => {
    const out = decode("logs", logs([{ spanId: SPAN, timeUnixNano: T0 }]), context);
    expect(out).toMatchObject({ records: [], rejected: 1 });
  });
});

describe("metrics", () => {
  const point = (extra: Record<string, unknown>) => ({
    startTimeUnixNano: T0,
    timeUnixNano: T1,
    attributes: attrs({ "gen_ai.request.model": "m" }),
    ...extra,
  });
  const body = metrics([
    {
      name: "a.sum",
      unit: "{token}",
      sum: {
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: [point({ asInt: "12" })],
      },
    },
    { name: "a.gauge", gauge: { dataPoints: [point({ asDouble: 0.5 })] } },
    {
      name: "a.histogram",
      unit: "s",
      histogram: {
        aggregationTemporality: 2,
        dataPoints: [
          point({
            count: "2",
            sum: 3,
            min: 1,
            max: 2,
            explicitBounds: [1],
            bucketCounts: ["1", "1"],
          }),
        ],
      },
    },
    {
      name: "a.exponential",
      exponentialHistogram: {
        aggregationTemporality: 1,
        dataPoints: [
          point({
            count: "1",
            sum: 1,
            scale: 2,
            zeroCount: "0",
            positive: { offset: 1, bucketCounts: ["1"] },
          }),
        ],
      },
    },
    {
      name: "a.summary",
      summary: {
        dataPoints: [
          point({
            count: "1",
            sum: 1,
            quantileValues: [{ quantile: 0.5, value: 1 }],
          }),
        ],
      },
    },
  ]);

  test("every metric type becomes a point, and nothing the producer sent is dropped", () => {
    const points = of(decode("metrics", body, context).records, "metric").map((r) => r.point);
    expect(points.map((p) => p.type)).toEqual(["sum", "gauge", "histogram", "exponential_histogram", "summary"]);
    expect(points[0]).toMatchObject({
      scope: "repo-a",
      value: null,
      intValue: 12n,
      noRecordedValue: false,
      instrumentationScope: { name: "", version: "", attributes: {} },
      temporality: "delta",
      monotonic: true,
      bounds: null,
      detail: null,
    });
    expect(points[1]).toMatchObject({ value: 0.5, temporality: null });
    expect(points[2]).toMatchObject({
      count: 2n,
      sum: 3,
      min: 1,
      max: 2,
      bounds: [1],
      bucketCounts: [1n, 1n],
      temporality: "cumulative",
      value: null,
    });
    expect(points[3]?.detail).toMatchObject({
      scale: 2,
      zeroCount: "0",
      positive: { offset: 1, bucketCounts: ["1"] },
    });
    expect(points[4]?.detail).toEqual({
      quantiles: [{ quantile: 0.5, value: 1 }],
    });
  });

  const BIG = "9007199254740993";

  test("64-bit integers, the zero threshold and the instrumentation scope arrive as sent", () => {
    const point = { startTimeUnixNano: T0, timeUnixNano: T1 };
    const payload = metrics([
      {
        name: "a.sum",
        sum: {
          aggregationTemporality: 2,
          dataPoints: [{ ...point, asInt: BIG }],
        },
      },
      {
        name: "a.histogram",
        histogram: {
          aggregationTemporality: 1,
          dataPoints: [{ ...point, count: BIG, bucketCounts: [BIG] }],
        },
      },
      {
        name: "a.exponential",
        exponentialHistogram: {
          aggregationTemporality: 1,
          dataPoints: [
            {
              ...point,
              count: "18014398509481986",
              zeroCount: BIG,
              zeroThreshold: 0.001,
              positive: { offset: 0, bucketCounts: [BIG] },
            },
          ],
        },
      },
    ]);
    const group = payload.resourceMetrics[0]?.scopeMetrics[0] as Record<string, unknown>;
    group.scope = { name: "lib", version: "2", attributes: attrs({ a: "b" }) };
    for (const [bytes, type] of [
      [new TextEncoder().encode(JSON.stringify(payload)), "application/json"],
      [encodeRequest("metrics", payload), "application/x-protobuf"],
    ] as const) {
      const out = decode("metrics", readBody("metrics", bytes, type), context);
      expect(out.rejected).toBe(0);
      const [sum, histogram, exponential] = of(out.records, "metric").map((r) => r.point);
      expect(sum?.intValue).toBe(BigInt(BIG));
      expect(histogram?.count).toBe(BigInt(BIG));
      expect(histogram?.bucketCounts).toEqual([BigInt(BIG)]);
      expect(exponential?.detail).toMatchObject({
        zeroCount: BIG,
        zeroThreshold: 0.001,
        positive: { bucketCounts: [BIG] },
      });
      expect(sum?.instrumentationScope).toEqual({
        name: "lib",
        version: "2",
        attributes: { a: "b" },
      });
    }
  });

  test("a gap marker is kept as a point without values", () => {
    const gap = metrics([
      {
        name: "a.histogram",
        histogram: {
          aggregationTemporality: 1,
          dataPoints: [{ timeUnixNano: T1, flags: 1 }],
        },
      },
    ]);
    const out = decode("metrics", gap, context);
    expect(out.rejected).toBe(0);
    expect(of(out.records, "metric")[0]?.point).toMatchObject({
      noRecordedValue: true,
      value: null,
      intValue: null,
      count: null,
      bucketCounts: null,
    });
  });

  test("a count that is not an integer rejects the point instead of becoming zero", () => {
    const bad = metrics([
      {
        name: "a.histogram",
        histogram: {
          dataPoints: [
            { timeUnixNano: T1, count: "-1" },
            { timeUnixNano: T1, count: "1", bucketCounts: ["x"] },
          ],
        },
      },
    ]);
    expect(decode("metrics", bad, context)).toMatchObject({
      records: [],
      rejected: 2,
    });
  });

  test("a point without time or value is rejected", () => {
    const bad = metrics([
      {
        name: "a.sum",
        sum: { dataPoints: [{ asInt: "1" }, point({})] },
      },
    ]);
    expect(decode("metrics", bad, context)).toMatchObject({
      records: [],
      rejected: 2,
    });
  });
});

describe("encodings", () => {
  test("protobuf and JSON decode to the same records", () => {
    for (const [signal, payload] of [
      ["traces", traces([span(AGENT)])],
      [
        "logs",
        logs([
          {
            timeUnixNano: T0,
            traceId: TRACE,
            spanId: SPAN,
            eventName: "x",
            body: { stringValue: "b" },
          },
        ]),
      ],
      [
        "metrics",
        metrics([
          {
            name: "a.sum",
            unit: "{token}",
            sum: {
              aggregationTemporality: 1,
              isMonotonic: true,
              dataPoints: [{ startTimeUnixNano: T0, timeUnixNano: T1, asInt: "0" }],
            },
          },
        ]),
      ],
    ] as const) {
      const json = readBody(signal, new TextEncoder().encode(JSON.stringify(payload)), "application/json");
      const proto = readBody(signal, encodeRequest(signal, payload), "application/x-protobuf");
      expect(decode(signal, proto, context)).toEqual(decode(signal, json, context));
    }
  });

  test("an integer sent as a JSON number keeps every digit", () => {
    const json = JSON.stringify(traces([span({}, { attributes: [{ key: "big", value: { intValue: "@" } }] })])).replace(
      '"@"',
      "9007199254740993",
    );
    const body = readBody("traces", new TextEncoder().encode(json), "application/json");
    expect(spanOf(body).attributes.big).toBe("9007199254740993");
  });

  test("an empty body is an empty export; an unreadable one is an error", () => {
    expect(decode("traces", readBody("traces", new Uint8Array(), "application/json"), context)).toEqual({
      records: [],
      origins: [],
      rejected: 0,
      message: null,
    });
    expect(() => readBody("traces", new TextEncoder().encode("{nope"), "application/json")).toThrow(
      "invalid OTLP JSON",
    );
    expect(() => readBody("logs", new TextEncoder().encode("[1]"), "application/json")).toThrow("invalid OTLP JSON");
  });
});

describe("second review", () => {
  const both = (signal: "traces" | "logs" | "metrics", payload: Record<string, unknown>) =>
    [
      [new TextEncoder().encode(JSON.stringify(payload)), "application/json"],
      [encodeRequest(signal, payload), "application/x-protobuf"],
    ].map(([bytes, type]) => decode(signal, readBody(signal, bytes as Uint8Array, type as string), context));
  const point = { startTimeUnixNano: T0, timeUnixNano: T1 };

  test("an attribute map with a __proto__ key is still masked", () => {
    const nested = {
      kvlistValue: {
        values: [
          {
            key: "__proto__",
            value: { kvlistValue: { values: attrs({ a: "b" }) } },
          },
          { key: "password", value: { stringValue: "hunter2" } },
        ],
      },
    };
    const payload = traces([span({}, { attributes: [{ key: "nested", value: nested }] })]);
    for (const out of both("traces", payload)) {
      const text = JSON.stringify(of(out.records, "span")[0]?.span.attributes);
      expect(text).not.toContain("hunter2");
      expect(text).toContain("__proto__");
    }
  });

  test("masking never rewrites the scope", () => {
    const scope = "sk-abcdefghijklmnopqrst";
    const payload = traces([span({})], { "service.namespace": scope });
    for (const out of both("traces", payload)) expect(of(out.records, "span")[0]?.span.scope).toBe(scope);
  });

  test("metric points a microsecond apart stay two points", () => {
    const payload = metrics([
      {
        name: "g",
        gauge: {
          dataPoints: [
            { timeUnixNano: "1795836000000001000", asInt: "1" },
            { timeUnixNano: "1795836000000002000", asInt: "1" },
          ],
        },
      },
    ]);
    for (const out of both("metrics", payload))
      expect(of(out.records, "metric").map((r) => r.point.timeUnixNano)).toEqual([
        1795836000000001000n,
        1795836000000002000n,
      ]);
  });

  test("the same line from two origins is two logs", () => {
    const line = { timeUnixNano: T0, body: { stringValue: "same" } };
    const [a, b] = ["one", "two"].map(
      (service) =>
        of(
          decode(
            "logs",
            logs([line], {
              "service.name": service,
              "service.namespace": "repo-a",
            }),
            context,
          ).records,
          "log",
        )[0]?.log.id,
    );
    expect(a).not.toBe(b);
    const library = (name: string) => {
      const payload = logs([line]);
      const group = payload.resourceLogs[0]?.scopeLogs[0] as Record<string, unknown>;
      group.scope = { name };
      return of(decode("logs", payload, context).records, "log")[0]?.log.id;
    };
    expect(library("x")).not.toBe(library("y"));
  });

  test("integers written with an exponent keep every digit", () => {
    const text = JSON.stringify({
      metrics: metrics([
        {
          name: "g",
          gauge: {
            dataPoints: [
              { timeUnixNano: "@time", asInt: "@bare" },
              { timeUnixNano: T1, asInt: "9.007199254740993e15" },
            ],
          },
        },
      ]),
      traces: traces([
        span(
          {},
          {
            attributes: [
              { key: "bare", value: { intValue: "@bare" } },
              { key: "quoted", value: { intValue: "9.007199254740993e15" } },
              { key: "double", value: { doubleValue: "@huge" } },
            ],
          },
        ),
      ]),
    })
      .replaceAll('"@bare"', "9.007199254740993e15")
      .replace('"@time"', "1.795836042e18")
      .replace('"@huge"', "1e300");
    const parsed = readBody("metrics", new TextEncoder().encode(text), "application/json") as Record<string, unknown>;
    const points = of(decode("metrics", parsed.metrics, context).records, "metric").map((r) => r.point);
    expect(points.map((p) => p.intValue)).toEqual([9007199254740993n, 9007199254740993n]);
    expect(points[0]?.timeUnixNano).toBe(1795836042000000000n);
    expect(spanOf(parsed.traces).attributes).toEqual({
      bare: "9007199254740993",
      quoted: "9007199254740993",
      double: 1e300,
    });
  });

  test("exemplars arrive with their link to the trace", () => {
    const exemplar = {
      timeUnixNano: T1,
      asInt: "7",
      traceId: TRACE,
      spanId: SPAN,
      filteredAttributes: attrs({ password: "hunter2" }),
    };
    const payload = metrics([
      {
        name: "g",
        gauge: {
          dataPoints: [{ ...point, asDouble: 1.5, exemplars: [exemplar] }],
        },
      },
    ]);
    for (const out of both("metrics", payload))
      expect(of(out.records, "metric")[0]?.point.exemplars).toEqual([
        {
          timeUnixNano: BigInt(T1),
          value: null,
          intValue: 7n,
          traceId: TRACE,
          spanId: SPAN,
          filteredAttributes: { password: "[redacted]" },
        },
      ]);
    const bad = metrics([
      {
        name: "g",
        gauge: {
          dataPoints: [{ ...point, asDouble: 1, exemplars: [{ asInt: "1.5" }] }],
        },
      },
    ]);
    expect(decode("metrics", bad, context)).toMatchObject({
      records: [],
      rejected: 1,
    });
  });
});

describe("third review", () => {
  const SECRET = "ghp_abcdefghijkl1234";
  const OTHER = "ghp_zzzzzzzzzzzz9999";
  const memoryOf = (record: Record<string, unknown>, session = "o/r#1") =>
    decode(
      "traces",
      traces([
        span({
          "gen_ai.operation.name": "upsert_memory",
          "gen_ai.conversation.id": session,
          "gen_ai.memory.records": JSON.stringify([record]),
        }),
      ]),
      context,
    );
  const line = (attributes: Record<string, unknown>, extra = {}) => ({
    timeUnixNano: T0,
    attributes: attrs(attributes),
    ...extra,
  });

  test("an identifier that would have to be masked is rejected, not merged with others", () => {
    for (const out of [
      memoryOf({ id: SECRET, content: "x" }),
      memoryOf({ id: "doc", content: "x" }, SECRET),
      decode("logs", logs([line({ "gen_ai.conversation.id": SECRET })]), context),
      decode(
        "logs",
        logs([
          line(
            {
              "gen_ai.evaluation.name": "n",
              "gen_ai.evaluation.score.value": 1,
              "gen_ai.response.id": SECRET,
            },
            { eventName: "gen_ai.evaluation.result" },
          ),
        ]),
        context,
      ),
    ]) {
      expect(out).toMatchObject({ records: [], rejected: 1 });
      expect(out.message).toContain("identifier");
      expect(out.message).not.toContain(SECRET);
    }
  });

  test("series that differ only in a masked attribute stay two series", () => {
    const point = (key: string) => ({
      timeUnixNano: T1,
      asInt: "1",
      attributes: attrs({ api_key: key }),
    });
    const body = metrics([
      {
        name: "g",
        gauge: { dataPoints: [point(SECRET), point(OTHER), point(SECRET)] },
      },
    ]);
    const points = of(decode("metrics", body, context).records, "metric").map((r) => r.point);
    expect(points[0]?.attributes).toEqual(points[1]?.attributes ?? {});
    expect(points[0]?.seriesId).not.toBe(points[1]?.seriesId);
    expect(points[0]?.seriesId).toBe(points[2]?.seriesId as string);
  });

  test("memory over a limit is rejected instead of cut", () => {
    for (const record of [
      { id: "a".repeat(257), content: "x" },
      { content: "x".repeat(32_001) },
      { content: "x", metadata: "m" },
      { content: "x", metadata: { context: 5 } },
      { content: "x", metadata: { tags: "a" } },
      { content: "x", metadata: { tags: ["a", 5] } },
      { content: "x", metadata: { occurredAt: "yesterday" } },
      { content: "x", metadata: { context: "c".repeat(513) } },
      { content: "x", metadata: { tags: ["t".repeat(129)] } },
      {
        content: "x",
        metadata: { tags: Array.from({ length: 33 }, (_, i) => `t${i}`) },
      },
    ])
      expect(memoryOf(record)).toMatchObject({ records: [], rejected: 1 });
  });

  test("logs that differ only in severity text are two logs", () => {
    const ids = of(
      decode("logs", logs([line({}, { severityText: "INFO" }), line({}, { severityText: "ERROR" })]), context).records,
      "log",
    ).map((r) => r.log.id);
    expect(new Set(ids).size).toBe(2);
  });

  test("a fraction is never taken for a whole number", () => {
    const rejected = (signal: "traces" | "metrics", json: string) =>
      expect(
        decode(
          signal,
          readBody(
            signal,
            new TextEncoder().encode(json.replace('"@fraction"', "1.00000000000000001")),
            "application/json",
          ),
          context,
        ),
      ).toMatchObject({ records: [], rejected: 1 });
    for (const intValue of ["1.00000000000000001", "@fraction"])
      rejected(
        "traces",
        JSON.stringify(
          traces([
            span(
              {},
              {
                attributes: [{ key: "gen_ai.usage.input_tokens", value: { intValue } }],
              },
            ),
          ]),
        ),
      );
    rejected(
      "metrics",
      JSON.stringify(
        metrics([
          {
            name: "g",
            gauge: { dataPoints: [{ timeUnixNano: T1, asInt: "@fraction" }] },
          },
        ]),
      ),
    );
    // A count is an integer: text is not one, whatever it says.
    const s = spanOf(
      traces([
        span({
          "gen_ai.usage.input_tokens": "0x10",
          "gen_ai.usage.output_tokens": "12",
        }),
      ]),
    );
    expect(s.usage).toMatchObject({ input: null, output: null });
  });

  test("a time beyond 64 bits was not sent", () => {
    const body = metrics([
      {
        name: "g",
        gauge: {
          dataPoints: [{ timeUnixNano: "18446744073709551616", asInt: "1" }],
        },
      },
    ]);
    expect(decode("metrics", body, context)).toMatchObject({
      records: [],
      rejected: 1,
    });
  });

  test("numbers inside serialized memory records keep every digit", () => {
    const out = decode(
      "traces",
      traces([
        span({
          "gen_ai.operation.name": "upsert_memory",
          "gen_ai.memory.records": '[{"content":"x","metadata":{"count":9007199254740993}}]',
        }),
      ]),
      context,
    );
    expect(of(out.records, "memory")[0]?.memory.metadata).toEqual({
      count: "9007199254740993",
    });
  });

  test("an exemplar without a measurement rejects its point", () => {
    const body = metrics([
      {
        name: "g",
        gauge: {
          dataPoints: [
            {
              timeUnixNano: T1,
              asInt: "1",
              exemplars: [{ timeUnixNano: T1, traceId: TRACE }],
            },
          ],
        },
      },
    ]);
    expect(decode("metrics", body, context)).toMatchObject({
      records: [],
      rejected: 1,
    });
  });

  test("a span event without a name is kept", () => {
    const s = spanOf(traces([span({}, { events: [{ timeUnixNano: T0 }] })]));
    expect(s.events).toHaveLength(1);
  });

  test("only a number is a measurement", () => {
    for (const doubleValue of ["0x10", true]) {
      const body = traces([span({}, { attributes: [{ key: "d", value: { doubleValue } }] })]);
      expect(decode("traces", body, context)).toMatchObject({
        records: [],
        rejected: 1,
      });
    }
    const s = spanOf(traces([span({ "tracepatrol.usage.cost": "0x10" }, {})]));
    expect(s.reportedCostUsd).toBeNull();
  });

  test("a malformed field of a point rejects it instead of becoming zero", () => {
    const at = { timeUnixNano: T1, count: "1" };
    const body = metrics([
      {
        name: "h",
        histogram: { dataPoints: [{ ...at, sum: "x" }] },
      },
      {
        name: "e",
        exponentialHistogram: {
          dataPoints: [
            { ...at, scale: "x" },
            { ...at, positive: { offset: "x" } },
            { ...at, zeroThreshold: true },
          ],
        },
      },
      {
        name: "s",
        summary: {
          dataPoints: [{ ...at, quantileValues: [{ quantile: "x" }] }],
        },
      },
    ]);
    expect(decode("metrics", body, context)).toMatchObject({
      records: [],
      rejected: 5,
    });
  });
});
