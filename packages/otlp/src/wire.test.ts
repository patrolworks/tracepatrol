/**
 * Input is untrusted: every item is checked against the official schema before anything reads it. The last block
 * replaces every field of a payload of each signal with hostile values and holds the decoder to its promises.
 */
import { describe, expect, test } from "bun:test";
import type { TelemetryRecord } from "@tracepatrol/kernel";
import { decode, readBody, type Signal } from "./index";
import { encodeRequest } from "./protobuf";
import { attrs, logs, metrics, SPAN, span, T0, T1, TRACE, traces } from "./testing";

const context = {
  scopeFor: (resource: Record<string, unknown>) => (resource["service.namespace"] as string | undefined) ?? null,
  now: new Date("2026-11-28T12:00:00Z"),
};
const of = <K extends TelemetryRecord["kind"]>(records: TelemetryRecord[], kind: K) =>
  records.filter((r): r is Extract<TelemetryRecord, { kind: K }> => r.kind === kind);
const both = (signal: Signal, payload: Record<string, unknown>) =>
  [
    [new TextEncoder().encode(JSON.stringify(payload)), "application/json"],
    [encodeRequest(signal, payload), "application/x-protobuf"],
  ].map(([bytes, type]) => decode(signal, readBody(signal, bytes as Uint8Array, type as string), context));

const BIG = "9007199254740993";

describe("identity keeps the OTLP type", () => {
  test("an int and a string with the same digits are two series and two logs", () => {
    for (const [a, b] of [
      [{ intValue: BIG }, { stringValue: BIG }],
      [{ intValue: "1" }, { doubleValue: 1 }],
      [{ boolValue: true }, { stringValue: "true" }],
      [{ doubleValue: "NaN" }, { doubleValue: "Infinity" }],
    ]) {
      const points = metrics([
        {
          name: "g",
          gauge: {
            dataPoints: [a, b].map((value) => ({
              timeUnixNano: T1,
              asInt: "1",
              attributes: [{ key: "k", value }],
            })),
          },
        },
      ]);
      for (const out of both("metrics", points)) {
        const ids = of(out.records, "metric").map((r) => r.point.seriesId);
        expect(new Set(ids).size).toBe(2);
      }
      const lines = logs([a, b].map((body) => ({ timeUnixNano: T0, body: body as object })));
      for (const out of both("logs", lines)) {
        const ids = of(out.records, "log").map((r) => r.log.id);
        expect(new Set(ids).size).toBe(2);
      }
    }
  });

  test("JSON and protobuf give the same identities, whatever way JSON wrote the values", () => {
    const payload = metrics([
      {
        name: "g",
        sum: {
          aggregationTemporality: 2,
          dataPoints: [
            {
              timeUnixNano: T1,
              asInt: "0",
              attributes: attrs({ a: 0, b: false, c: "", d: [1, "1"] }),
            },
          ],
        },
      },
    ]);
    const [json, proto] = both("metrics", payload);
    expect(proto).toStrictEqual(json as NonNullable<typeof json>);
    const loose = JSON.parse(
      JSON.stringify(payload)
        .replace('"aggregationTemporality":2', '"aggregationTemporality":"AGGREGATION_TEMPORALITY_CUMULATIVE"')
        .replaceAll('"intValue":"0"', '"intValue":0'),
    );
    expect(decode("metrics", loose, context)).toStrictEqual(json as NonNullable<typeof json>);
  });
});

describe("a field of the wrong type", () => {
  test("rejects its item and leaves the neighbours", () => {
    const bad = [
      { intValue: [] },
      { intValue: [9] },
      { intValue: { toString: 1 } },
      { intValue: "1.00000000000000001" },
      { stringValue: { toString: 1 } },
      { boolValue: "false" },
      { doubleValue: "0x10" },
      { stringValue: "a", intValue: "1" },
    ];
    for (const value of bad) {
      const out = decode(
        "traces",
        traces([span({}, { attributes: [{ key: "gen_ai.usage.input_tokens", value }] }), span({})]),
        context,
      );
      expect(out.rejected).toBe(1);
      expect(out.records).toHaveLength(1);
    }
  });

  test("a null item in a list is counted", () => {
    const line = { timeUnixNano: T0 };
    expect(decode("logs", logs([null as never, line]), context)).toMatchObject({
      rejected: 1,
      records: [{ kind: "log" }],
    });
    expect(decode("logs", { resourceLogs: [null] }, context)).toMatchObject({
      rejected: 1,
      records: [],
    });
    expect(decode("traces", { resourceSpans: "x" }, context)).toMatchObject({
      rejected: 1,
      records: [],
    });
    // ProtoJSON: null in place of the whole list is an empty list.
    expect(decode("traces", { resourceSpans: null }, context)).toMatchObject({
      rejected: 0,
      records: [],
    });
  });

  test("unknown fields are ignored", () => {
    const out = decode("traces", traces([span({}, { new: [1] })]), context);
    expect(out).toMatchObject({ rejected: 0 });
  });

  test("a memory id that is not text is not replaced by a made-up one", () => {
    const write = (attributes: Record<string, unknown>) =>
      decode("traces", traces([span({ "gen_ai.operation.name": "upsert_memory", ...attributes })]), context);
    for (const records of ['[{"id":42,"content":"x"}]', '[{"id":"","content":"x"}]', '[{"id":["a"],"content":"x"}]'])
      expect(write({ "gen_ai.memory.records": records })).toMatchObject({
        records: [],
        rejected: 1,
      });
    expect(
      write({
        "gen_ai.memory.records": '[{"content":"x"}]',
        "gen_ai.memory.store.id": 5,
      }),
    ).toMatchObject({ records: [], rejected: 1 });
  });

  test("an evaluation does not drop a field it cannot read", () => {
    const evaluation = (extra: Record<string, unknown>) =>
      decode(
        "logs",
        logs([
          {
            timeUnixNano: T0,
            traceId: TRACE,
            spanId: SPAN,
            eventName: "gen_ai.evaluation.result",
            attributes: attrs({
              "gen_ai.evaluation.name": "n",
              "gen_ai.evaluation.score.value": 1,
              ...extra,
            }),
          },
        ]),
        context,
      );
    for (const extra of [
      { "gen_ai.evaluation.score.label": 5 },
      { "gen_ai.evaluation.explanation": ["a"] },
      { "gen_ai.evaluation.score.value": "high" },
      { "gen_ai.response.id": 7 },
    ])
      expect(evaluation(extra)).toMatchObject({ records: [], rejected: 1 });
  });
});

describe("hostile values in every field", () => {
  const HOSTILE: unknown[] = [
    null,
    true,
    0,
    -1,
    1.5,
    1e300,
    "x",
    "",
    "1e999",
    [],
    [9],
    [null],
    {},
    { toString: 1 },
    { valueOf: 1 },
  ];
  const point = {
    startTimeUnixNano: T0,
    timeUnixNano: T1,
    attributes: attrs({ a: "b" }),
    flags: 0,
    exemplars: [{ timeUnixNano: T1, asInt: "1", traceId: TRACE }],
  };
  const spread = {
    ...point,
    count: "1",
    sum: 1,
    min: 1,
    max: 1,
  };
  const ITEMS: [Signal, Record<string, unknown>][] = [
    [
      "traces",
      span(
        {
          "gen_ai.operation.name": "upsert_memory",
          "gen_ai.conversation.id": "c",
          "gen_ai.request.model": "m",
          "gen_ai.usage.input_tokens": 1,
          "gen_ai.usage.output_tokens": 1,
          "gen_ai.response.finish_reasons": ["stop"],
          "gen_ai.input.messages": "[]",
          "gen_ai.memory.records": '[{"content":"x"}]',
          nested: { a: [1.5, true] },
        },
        {
          parentSpanId: SPAN,
          status: { code: 2, message: "m" },
          events: [{ name: "e", timeUnixNano: T0, attributes: attrs({}) }],
        },
      ),
    ],
    [
      "logs",
      {
        timeUnixNano: T0,
        observedTimeUnixNano: T0,
        severityNumber: 9,
        severityText: "INFO",
        eventName: "gen_ai.evaluation.result",
        body: { stringValue: "b" },
        traceId: TRACE,
        spanId: SPAN,
        attributes: attrs({
          "gen_ai.evaluation.name": "n",
          "gen_ai.evaluation.score.value": 1,
        }),
      },
    ],
    [
      "metrics",
      {
        name: "s",
        unit: "u",
        sum: {
          aggregationTemporality: 1,
          isMonotonic: true,
          dataPoints: [{ ...point, asInt: "1" }],
        },
      },
    ],
    [
      "metrics",
      {
        name: "h",
        histogram: {
          aggregationTemporality: 1,
          dataPoints: [{ ...spread, explicitBounds: [1], bucketCounts: ["1", "0"] }],
        },
      },
    ],
    [
      "metrics",
      {
        name: "e",
        exponentialHistogram: {
          aggregationTemporality: 1,
          dataPoints: [
            {
              ...spread,
              scale: 1,
              zeroCount: "0",
              zeroThreshold: 0,
              positive: { offset: 0, bucketCounts: ["1"] },
              negative: { offset: 0, bucketCounts: [] },
            },
          ],
        },
      },
    ],
    [
      "metrics",
      {
        name: "q",
        summary: {
          dataPoints: [
            {
              ...point,
              count: "1",
              sum: 1,
              quantileValues: [{ quantile: 0.5, value: 1 }],
            },
          ],
        },
      },
    ],
  ];
  const WRAP = { traces, logs, metrics } as const;

  /** Every position below `value`, as a path. */
  function* paths(value: unknown, path: (string | number)[] = []): Generator<(string | number)[]> {
    yield path;
    if (value !== null && typeof value === "object")
      for (const [key, member] of Object.entries(value))
        yield* paths(member, [...path, Array.isArray(value) ? Number(key) : key]);
  }
  function replaced(root: unknown, path: (string | number)[], value: unknown): unknown {
    const [head, ...rest] = path;
    if (head === undefined) return value;
    const copy = (Array.isArray(root) ? [...root] : { ...(root as object) }) as Record<string | number, unknown>;
    copy[head] = replaced(copy[head], rest, value);
    return copy;
  }

  for (const [signal, item] of ITEMS) {
    const label = (item.name as string) ?? signal;

    test(`${signal} ${label}: no throw, nothing vanishes, neighbours stay`, () => {
      const neighbour = WRAP[signal]([item]);
      const clean = decode(signal, neighbour, context);
      expect(clean.rejected).toBe(0);
      const problems: string[] = [];
      for (const path of paths(item)) {
        for (const value of HOSTILE) {
          const bad = replaced(item, path, value) as Record<string, unknown>;
          const at = `${path.join(".")} = ${JSON.stringify(value)}`;
          try {
            const alone = decode(signal, WRAP[signal]([bad]), context);
            const pair = decode(signal, WRAP[signal]([bad, item]), context);
            // An item that is gone is counted. A metric left with no points has nothing to count.
            const empty = JSON.stringify(value);
            const emptied =
              /^(sum|gauge|histogram|exponentialHistogram|summary)(\.dataPoints)?$/.test(path.join(".")) &&
              [
                "{}",
                "[]",
                "null",
                // Only unknown fields: the same as `{}`.
                '{"toString":1}',
                '{"valueOf":1}',
              ].includes(empty);
            if (!alone.records.length && !alone.rejected && !emptied) problems.push(`${at}: vanished`);
            if (pair.records.length < clean.records.length) problems.push(`${at}: took the neighbour`);
            for (const record of alone.records)
              if (record.kind === "span")
                for (const n of Object.values(record.span.usage))
                  if (n !== null && !(Number.isSafeInteger(n) && n >= 0)) problems.push(`${at}: bad count ${n}`);
          } catch (error) {
            problems.push(`${at}: threw ${(error as Error).message}`);
          }
        }
      }
      expect(problems.slice(0, 15)).toEqual([]);
    });
  }

  test("hostile envelopes and resources do not throw", () => {
    for (const signal of ["traces", "logs", "metrics"] as const) {
      const payload = WRAP[signal]([ITEMS.find(([s]) => s === signal)?.[1] as never]);
      for (const path of paths(payload)) {
        if (path.length > 6) continue;
        for (const value of HOSTILE)
          expect(() => decode(signal, replaced(payload, path, value), context)).not.toThrow();
      }
    }
  });

  test("a value nested without end rejects its item", () => {
    let value: Record<string, unknown> = { stringValue: "x" };
    for (let i = 0; i < 20_000; i++) value = { arrayValue: { values: [value] } };
    const out = decode("traces", traces([span({}, { attributes: [{ key: "deep", value }] }), span({})]), context);
    expect(out.rejected).toBe(1);
    expect(out.records).toHaveLength(1);
  });
});

describe("fifth review", () => {
  const SECRET = "ghp_abcdefghijkl1234";
  const b64 = (text: string) => Buffer.from(text, "latin1").toString("base64");

  test("a secret inside bytes is masked, in bodies and nested attributes", () => {
    const bytes = { bytesValue: b64(`\u0000ÿ token ${SECRET}`) };
    const clean = { bytesValue: b64("\u0000ÿ nothing") };
    const payload = logs([
      {
        timeUnixNano: T0,
        body: bytes,
        attributes: [
          {
            key: "nested",
            value: { arrayValue: { values: [bytes, clean] } },
          },
        ],
      },
    ]);
    for (const out of both("logs", payload)) {
      const [log] = of(out.records, "log");
      expect(log?.log.body).toBe("[redacted]");
      expect(log?.log.attributes.nested).toEqual(["[redacted]", clean.bytesValue]);
    }
  });

  test("base64 that is not base64 rejects the item; both alphabets are read", () => {
    const body = (bytesValue: string) => decode("logs", logs([{ timeUnixNano: T0, body: { bytesValue } }]), context);
    for (const bad of ["A", "AAAAA", "AA=A", "AAA==", "ab+_", "a b="])
      expect(body(bad)).toMatchObject({ records: [], rejected: 1 });
    for (const good of ["", "AA", "AA==", "-_8", "+/8="]) expect(body(good).rejected).toBe(0);
  });

  test("an inference log derived from a span keeps the OTLP types in its identity", () => {
    const ids = [{ intValue: BIG }, { stringValue: BIG }].map((value) => {
      const part = { kvlistValue: { values: [{ key: "id", value }] } };
      const payload = traces([span({}, { attributes: [{ key: "gen_ai.output.messages", value: part }] })]);
      const [json, proto] = both("traces", payload).map((out) => of(out.records, "log")[0]?.log.id);
      expect(proto).toBe(json as string);
      return json;
    });
    expect(ids[0]).not.toBe(ids[1]);
  });

  test("every point of a metric refused whole is counted", () => {
    const points = [1, 2, 3].map(() => ({ timeUnixNano: T1, asInt: "1" }));
    const out = decode(
      "metrics",
      metrics([
        { name: 5 as never, gauge: { dataPoints: points } },
        { name: "ok", gauge: { dataPoints: points.slice(0, 1) } },
      ]),
      context,
    );
    expect(out.rejected).toBe(3);
    expect(out.records).toHaveLength(1);
  });

  test("a point that contradicts itself is rejected", () => {
    const at = { timeUnixNano: T1 };
    const histogram = {
      aggregationTemporality: 1,
      dataPoints: [
        { ...at, count: "3", explicitBounds: [1], bucketCounts: ["1", "1"] },
        { ...at, count: "2", explicitBounds: [1, 2], bucketCounts: ["2"] },
        { ...at, count: "1", explicitBounds: [1] },
        {
          ...at,
          count: "2",
          explicitBounds: [2, 2],
          bucketCounts: ["1", "1", "0"],
        },
        { ...at, count: "0", sum: 4 },
      ],
    };
    const exponentialHistogram = {
      aggregationTemporality: 1,
      dataPoints: [
        {
          ...at,
          count: "3",
          zeroCount: "1",
          positive: { bucketCounts: ["1"] },
        },
      ],
    };
    const summary = {
      dataPoints: [
        { ...at, count: "1", quantileValues: [{ quantile: 1.5 }] },
        {
          ...at,
          count: "1",
          quantileValues: [{ quantile: 0.9 }, { quantile: 0.5 }],
        },
      ],
    };
    const out = decode(
      "metrics",
      metrics([
        { name: "h", histogram },
        { name: "e", exponentialHistogram },
        { name: "s", summary },
        // A sum or histogram has to say whether it is a delta or cumulative.
        { name: "t", sum: { dataPoints: [{ ...at, asInt: "1" }] } },
      ]),
      context,
    );
    expect(out).toMatchObject({ records: [], rejected: 9 });
  });

  test("a histogram without buckets keeps its count and sum", () => {
    const out = decode(
      "metrics",
      metrics([
        {
          name: "h",
          histogram: {
            aggregationTemporality: 2,
            dataPoints: [{ timeUnixNano: T1, count: "2", sum: 3 }],
          },
        },
      ]),
      context,
    );
    expect(out.rejected).toBe(0);
  });

  test("a repeated attribute key rejects its item instead of dropping a value", () => {
    const attributes = [
      { key: "k", value: { stringValue: "first" } },
      { key: "k", value: { stringValue: "second" } },
    ];
    for (const out of both("traces", traces([span({}, { attributes }), span({})]))) {
      expect(out.rejected).toBe(1);
      expect(out.records).toHaveLength(1);
    }
  });

  test("a parent or exemplar id that is not an id is not silently unlinked", () => {
    expect(decode("traces", traces([span({}, { parentSpanId: "xyz" })]), context)).toMatchObject({
      records: [],
      rejected: 1,
    });
    expect(decode("traces", traces([span({}, { parentSpanId: "" })]), context).rejected).toBe(0);
    const exemplars = [{ asInt: "1", traceId: "abc" }];
    expect(
      decode(
        "metrics",
        metrics([
          {
            name: "g",
            gauge: {
              dataPoints: [{ timeUnixNano: T1, asInt: "1", exemplars }],
            },
          },
        ]),
        context,
      ),
    ).toMatchObject({ records: [], rejected: 1 });
  });
});

describe("sixth review", () => {
  const SECRET = "ghp_abcdefghijkl1234";
  const bytes = (data: Buffer) => ({ bytesValue: data.toString("base64") });
  const raw = (key: string, value: unknown) => ({ key, value });

  test("text in UTF-16 or UTF-32, with or without a mark, is looked into", () => {
    const text = `token ${SECRET}`;
    const json = '{"authorization":"abc"}';
    const le = Buffer.from(text, "utf16le");
    const encoded = [
      le,
      Buffer.concat([Buffer.from([0xff, 0xfe]), le]),
      Buffer.from(le).swap16(),
      Buffer.from([...text].flatMap((c) => [c.charCodeAt(0), 0, 0, 0])),
      Buffer.from(`﻿${json}`, "utf8"),
      Buffer.from(`﻿${json}`, "utf16le"),
    ];
    for (const data of encoded) {
      const payload = logs([{ timeUnixNano: T0, body: bytes(data) }]);
      for (const out of both("logs", payload)) expect(of(out.records, "log")[0]?.log.body).toBe("[redacted]");
    }
    const bom = logs([{ timeUnixNano: T0, body: { stringValue: `﻿${json}` } }]);
    expect(String(of(decode("logs", bom, context).records, "log")[0]?.log.body)).not.toContain("abc");
  });

  const memory = (records: unknown, extra: unknown[] = []) =>
    traces([
      span(
        {},
        {
          attributes: [
            raw("gen_ai.operation.name", { stringValue: "upsert_memory" }),
            raw("gen_ai.memory.records", records),
            ...extra,
          ],
        },
      ),
    ]);
  const one = { stringValue: '[{"content":"x"}]' };
  const structured = (id: unknown) => ({
    arrayValue: {
      values: [
        {
          kvlistValue: {
            values: [raw("id", id), raw("content", { stringValue: "x" })],
          },
        },
      ],
    },
  });
  const refused = (payload: Record<string, unknown>, signal = "traces") => {
    for (const out of both(signal as Signal, payload)) expect(out).toMatchObject({ records: [], rejected: 1 });
  };

  test("an id is text as it was sent, not what a conversion made of it", () => {
    const secret = bytes(Buffer.from(SECRET));
    for (const id of [
      secret,
      bytes(Buffer.from("plain")),
      { intValue: BIG },
      { intValue: "42" },
      { boolValue: true },
    ]) {
      refused(memory(structured(id)));
      refused(memory(one, [raw("gen_ai.conversation.id", id)]));
      refused(memory(one, [raw("session.id", id)]));
      refused(memory(one, [raw("gen_ai.memory.store.id", id)]));
      refused(logs([{ timeUnixNano: T0, attributes: [raw("session.id", id) as never] }]), "logs");
    }
    refused(memory({ stringValue: `[{"id":${BIG},"content":"x"}]` }));
    expect(decode("traces", memory(structured({ stringValue: "doc" })), context).rejected).toBe(0);
  });

  test("bytes and large integers never stand in for a name", () => {
    const payload = traces([
      span(
        {},
        {
          attributes: [
            raw("gen_ai.agent.name", bytes(Buffer.from("dev"))),
            raw("gen_ai.request.model", { intValue: BIG }),
            raw("gen_ai.usage.input_tokens", bytes(Buffer.from("123"))),
          ],
        },
      ),
    ]);
    for (const out of both("traces", payload)) {
      const [s] = of(out.records, "span");
      expect(s?.span).toMatchObject({ agentName: null, requestModel: null });
      expect(s?.span.usage.input).toBeNull();
      expect(s?.span.attributes["gen_ai.request.model"]).toBe(BIG);
    }
    const resource = {
      resourceLogs: [
        {
          resource: {
            attributes: [raw("service.namespace", bytes(Buffer.from("repo")))],
          },
          scopeLogs: [{ logRecords: [{ timeUnixNano: T0 }] }],
        },
      ],
    };
    refused(resource, "logs");
  });

  const gauge = (point: Record<string, unknown>) =>
    metrics([
      {
        name: "g",
        gauge: { dataPoints: [{ timeUnixNano: T1, ...point }] },
      },
    ]);

  test("values that cannot be are rejected", () => {
    const at = { timeUnixNano: T1, count: "1" };
    const out = decode(
      "metrics",
      metrics([
        {
          name: "s",
          summary: {
            dataPoints: [
              { ...at, quantileValues: [{ quantile: 0.5, value: -5 }] },
              {
                ...at,
                quantileValues: [{ quantile: 0.5, value: "-Infinity" }],
              },
            ],
          },
        },
        {
          name: "e",
          exponentialHistogram: {
            aggregationTemporality: 1,
            dataPoints: [{ ...at, zeroCount: "1", zeroThreshold: -1 }],
          },
        },
        {
          name: "h",
          histogram: {
            aggregationTemporality: 1,
            dataPoints: [{ ...at, min: 2, max: 1 }],
          },
        },
      ]),
      context,
    );
    expect(out).toMatchObject({ records: [], rejected: 4 });
  });

  test("a gap marker carries nothing, whatever came with it", () => {
    for (const exemplars of [[{ timeUnixNano: T1 }], [{ asInt: "1", traceId: TRACE }]]) {
      const out = decode("metrics", gauge({ flags: 1, exemplars }), context);
      expect(out.rejected).toBe(0);
      expect(of(out.records, "metric")[0]?.point.exemplars).toEqual([]);
    }
  });
});

describe("times the database cannot hold", () => {
  const late = "9214646400000000000"; // 2262-01-01
  test("a time from 2262 on is taken as not sent, in the three signals", () => {
    const s = of(
      decode("traces", traces([span({}, { startTimeUnixNano: late, endTimeUnixNano: late })]), context).records,
      "span",
    )[0]?.span;
    expect(s?.startedAt).toEqual(context.now);
    const line = of(decode("logs", logs([{ timeUnixNano: late }]), context).records, "log")[0]?.log;
    expect(line?.time).toEqual(context.now);
    expect(
      decode(
        "metrics",
        metrics([
          {
            name: "g",
            gauge: { dataPoints: [{ timeUnixNano: late, asInt: "1" }] },
          },
        ]),
        context,
      ),
    ).toMatchObject({ records: [], rejected: 1 });
  });
});

describe("long numbers", () => {
  test("a number written with a million digits is refused at once", () => {
    const intValue = `1${"0".repeat(200_000)}1`;
    const started = performance.now();
    const out = decode("traces", traces([span({}, { attributes: [{ key: "n", value: { intValue } }] })]), context);
    expect(out).toMatchObject({ records: [], rejected: 1 });
    expect(performance.now() - started).toBeLessThan(500);
  }, 60_000);
});

describe("seventh review", () => {
  const body = (data: Buffer) => {
    const payload = logs([{ timeUnixNano: T0, body: { bytesValue: data.toString("base64") } }]);
    return both("logs", payload).map((out) => of(out.records, "log")[0]?.log.body);
  };
  const utf32 = (text: string) => {
    const out = Buffer.alloc([...text].length * 4);
    [...text].forEach((c, i) => {
      out.writeUInt32LE(c.codePointAt(0) ?? 0, i * 4);
    });
    return out;
  };

  test("bytes are read in their encoding, so what a string hides they hide too", () => {
    const text = "password : hunter2";
    const bom = Buffer.from([0xff, 0xfe]);
    const le = Buffer.from(text, "utf16le");
    for (const data of [Buffer.from(text, "utf8"), Buffer.concat([bom, le]), le, Buffer.from(le).swap16(), utf32(text)])
      expect(body(data)).toEqual(["[redacted]", "[redacted]"]);
  });

  test("bytes that only look different once read stay as they came", () => {
    const data = Buffer.from('{"city":"S\\u00e3o Paulo","password":""}');
    expect(body(data)).toEqual(Array(2).fill(data.toString("base64")));
  });

  test("a token count is an integer; another type counts nothing", () => {
    for (const value of [{ doubleValue: 100 }, { stringValue: "100" }]) {
      const payload = traces([
        span(
          {},
          {
            attributes: [{ key: "gen_ai.usage.input_tokens", value }],
          },
        ),
      ]);
      for (const out of both("traces", payload)) {
        const [s] = of(out.records, "span");
        expect(out.rejected).toBe(0);
        expect(s?.span.usage.input).toBeNull();
        expect(s?.span.attributes["gen_ai.usage.input_tokens"]).toBeDefined();
      }
    }
  });

  test("every record names the item of the request it came from", () => {
    const out = decode(
      "traces",
      traces([span({ "gen_ai.input.messages": "[]" }), span({}, { traceId: "bad" }), span({})]),
      context,
    );
    expect(out.records.map((r) => r.kind)).toEqual(["span", "log", "span"]);
    expect(out.origins[0]).toBe(out.origins[1] as number);
    expect(out.origins[2]).not.toBe(out.origins[0]);
  });
});

describe("what every record of a group shares", () => {
  test("a name that would be repeated in every record has a limit", () => {
    const long = "n".repeat(1025);
    const line = { timeUnixNano: T0 };
    for (const resource of [
      { "service.namespace": "repo-a", "service.name": long },
      {
        "service.namespace": "repo-a",
        "deployment.environment.name": long,
      },
    ])
      expect(decode("logs", logs([line, line], resource), context)).toMatchObject({ records: [], rejected: 2 });
    const point = { timeUnixNano: T1, asInt: "1" };
    for (const described of [{ name: "m".repeat(256) }, { name: "m", unit: "u".repeat(256) }])
      expect(decode("metrics", metrics([{ ...described, gauge: { dataPoints: [point] } }]), context)).toMatchObject({
        records: [],
        rejected: 1,
      });
  });

  test("is masked and hashed once, however many records there are", () => {
    const resource = {
      "service.namespace": "repo-a",
      ...Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, "v".repeat(40)])),
      password: "hunter2",
    };
    const lines = Array.from({ length: 3000 }, (_, i) => ({
      timeUnixNano: `17958360000000${String(i).padStart(5, "0")}`,
    }));
    const started = performance.now();
    const out = decode("logs", logs(lines, resource), context);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(out.records).toHaveLength(3000);
    const [first, second] = of(out.records, "log").map((r) => r.log);
    expect(first?.resourceAttributes.password).toBe("[redacted]");
    // One object for all of them, not a copy each.
    expect(second?.resourceAttributes).toBe(
      first?.resourceAttributes as NonNullable<typeof first>["resourceAttributes"],
    );
    expect(first?.id).not.toBe(second?.id);
  }, 60_000);
});
