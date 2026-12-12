/** The contract's examples, which the producer's repository tests against too. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TelemetryRecord } from "@tracepatrol/kernel";
import { decode, type Signal } from "./index";

const ROOT = join(import.meta.dir, "../../..");
const FIXTURES = join(ROOT, "contract/fixtures");
const HARNESSES = ["claude", "codex", "opencode", "pi"];
const EXPECTED: Record<string, TelemetryRecord["kind"][]> = {
  "agent-claude": ["span"],
  "agent-improve": ["span"],
  "agent-codex": ["span"],
  "agent-opencode": ["span"],
  "agent-pi": ["span"],
  workflow: ["span"],
  tool: ["span"],
  memory: ["span", "memory"],
  evaluation: ["evaluation"],
  exception: ["log"],
  metrics: ["metric"],
};

function load(name: string): { signal: Signal; body: unknown } {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
}

function decoded(name: string) {
  const { signal, body } = load(name);
  return decode(signal, body, {
    scopeFor: (resource) => (resource["service.namespace"] as string | undefined) ?? null,
    now: new Date("2026-11-28T00:00:00Z"),
  });
}

function agent(harness: string) {
  const [record] = decoded(`agent-${harness}`).records;
  if (record?.kind !== "span") throw new Error("no agent span");
  return record.span;
}

describe("contract 1", () => {
  test("the version is written down and the document says it", () => {
    const version = readFileSync(join(ROOT, "contract/version"), "utf8").trim();
    expect(version).toBe("1");
    expect(readFileSync(join(ROOT, "docs/contract.md"), "utf8")).toContain(`**Contract version:** \`${version}\``);
  });

  test("there is an example of every signal, and nothing else", () => {
    const files = [...new Bun.Glob("*.json").scanSync(FIXTURES)].map((file) => file.replace(".json", "")).sort();
    expect(files).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const [name, kinds] of Object.entries(EXPECTED)) {
    test(`${name} decodes without rejection`, () => {
      const out = decoded(name);
      expect(out.message).toBeNull();
      expect(out.rejected).toBe(0);
      expect([...new Set(out.records.map((record) => record.kind))]).toEqual(kinds);
    });
  }

  test("every example says which version of the producer's contract it follows", () => {
    for (const name of Object.keys(EXPECTED)) {
      const text = readFileSync(join(FIXTURES, `${name}.json`), "utf8");
      const stated = [...text.matchAll(/"version": "([^"]*)"/g)].map((m) => m[1]);
      expect([name, ...new Set(stated)]).toEqual([name, "1"]);
    }
  });

  test("the four harnesses send the same record, apart from the usage each one reports", () => {
    const keys = (harness: string) =>
      Object.keys(agent(harness).attributes)
        .filter((key) => !key.startsWith("gen_ai.usage.") && !key.startsWith("tracepatrol.usage."))
        .sort();
    for (const harness of HARNESSES) {
      expect(keys(harness)).toEqual(keys("claude"));
      const span = agent(harness);
      expect(span).toMatchObject({
        operation: "invoke_agent",
        kind: "CLIENT",
        sessionId: "example-host-t5x2k1/P-7",
      });
      expect(span.usage.input).toBeGreaterThan(0);
      expect(span.usage.output).toBeGreaterThan(0);
      expect(span.attributes["patrol.harness"]).toBe(harness);
    }
  });

  test("what a harness does not report stays unknown", () => {
    expect(agent("codex").reportedCostUsd).toBeNull();
    expect(agent("codex").usage.cacheWrite).toBeNull();
    expect(agent("pi").usage.reasoning).toBeNull();
    expect(agent("claude").usage.cacheWrite1h).toBeGreaterThan(0);
    expect(agent("claude").cost.usdMicros).toBeGreaterThan(0n);
  });

  test("no example has a chat span: the agent record is where tokens live", () => {
    for (const name of Object.keys(EXPECTED)) {
      for (const record of decoded(name).records) {
        if (record.kind !== "span") continue;
        expect(record.span.operation).not.toBe("chat");
        if (record.span.operation !== "invoke_agent") expect(record.span.usage.input).toBeNull();
      }
    }
  });
});
