/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decode, type Signal as OtlpSignal } from "@tracepatrol/otlp";
import { type Entry, MATRIX, type Probe } from "./matrix";
import { renderSemconvDocument } from "./render";

const SCOPE = "probe-scope";
const TRACE = "0123456789abcdef0123456789abcdef";
const SPAN = "0123456789abcdef";

const anyValue = (value: unknown): Record<string, unknown> => {
  if (Array.isArray(value)) return { arrayValue: { values: value.map(anyValue) } };
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  return { stringValue: String(value) };
};
const attrs = (map: Record<string, unknown>) =>
  Object.entries(map).map(([key, value]) => ({ key, value: anyValue(value) }));

/** One request holding only what the entry is about, plus what its signal cannot do without. */
function request({ name, signal }: Entry, probe: Probe): [OtlpSignal, Record<string, unknown>] {
  const value = probe.value ?? `probe-${name}`;
  const isField = probe.item !== undefined;
  const own = signal === "resource" || isField ? {} : { [name]: value };
  const resource = {
    attributes: attrs({
      "service.namespace": SCOPE,
      ...(signal === "resource" ? { [name]: value } : {}),
    }),
  };
  const common = { traceId: TRACE, spanId: SPAN };
  if (signal === "metric")
    return [
      "metrics",
      {
        resourceMetrics: [
          {
            resource,
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: value,
                    gauge: {
                      dataPoints: [
                        {
                          timeUnixNano: "1795836000000000000",
                          asDouble: 1,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ];
  if (signal === "log" || signal.endsWith("event")) {
    const evaluation = signal === "evaluation event";
    const record = {
      ...common,
      timeUnixNano: "1795836000000000000",
      ...(evaluation ? { eventName: "gen_ai.evaluation.result" } : {}),
      ...(signal === "inference event" ? { eventName: "gen_ai.client.inference.operation.details" } : {}),
      ...probe.item,
      attributes: attrs({
        ...(evaluation
          ? {
              "gen_ai.evaluation.name": "n",
              "gen_ai.evaluation.score.value": 0.5,
            }
          : {}),
        ...own,
      }),
    };
    return [
      "logs",
      {
        resourceLogs: [{ resource, scopeLogs: [{ logRecords: [record] }] }],
      },
    ];
  }
  const memory =
    signal === "memory span"
      ? {
          "gen_ai.operation.name": "upsert_memory",
          "gen_ai.memory.records": '[{"content":"x"}]',
        }
      : {};
  const span = {
    ...common,
    name: "probe",
    ...probe.item,
    attributes: attrs({ ...memory, ...own }),
  };
  return ["traces", { resourceSpans: [{ resource, scopeSpans: [{ spans: [span] }] }] }];
}

function lookup(record: unknown, path: string): unknown {
  const [head = "", ...rest] = path.split(".");
  const member = (record as Record<string, unknown>)[head];
  if (!rest.length) return member;
  // Attribute names contain dots.
  return head.endsWith("ttributes")
    ? (member as Record<string, unknown>)[rest.join(".")]
    : lookup(member, rest.join("."));
}

const records = (entry: Entry, probe: Probe) => {
  const [signal, body] = request(entry, probe);
  const out = decode(signal, body, {
    scopeFor: (resource) => resource["service.namespace"] as string,
    now: new Date(),
  });
  expect(out.message).toBeNull();
  return out.records.map((r) => [r.kind, Object.values(r)[1] as unknown] as const);
};

describe("semconv matrix", () => {
  test("only what is not kept goes without a probe", () => {
    expect(MATRIX.filter((e) => (e.support === "out") === Boolean(e.probe))).toEqual([]);
  });

  for (const entry of MATRIX) {
    const { probe } = entry;
    if (!probe) continue;
    test(`${entry.signal}: ${entry.name} (${entry.support})`, () => {
      const found = records(entry, probe);
      const record = found.find(([kind]) => kind === probe.record)?.[1];
      expect(record).toBeDefined();
      const value = lookup(record, probe.field);
      if (entry.support === "stripped") expect(value).toBeUndefined();
      else expect(value).toEqual(probe.expected ?? probe.value ?? `probe-${entry.name}`);
      // Content that moved is not also on the span.
      if (entry.support === "moved") {
        const span = found.find(([kind]) => kind === "span")?.[1];
        expect(lookup(span, `attributes.${entry.name}`)).toBeUndefined();
      }
    });
  }

  test("docs/semconv.md is what the matrix renders", () => {
    expect(readFileSync(join(import.meta.dir, "../../../docs/semconv.md"), "utf8")).toBe(renderSemconvDocument());
  });
});
