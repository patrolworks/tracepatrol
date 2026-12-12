import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Recalled } from "@tracepatrol/kernel";
import { z } from "zod";
import { testDatabase } from "../../../contract/database/testing";
import { caseSchema, evaluate, evaluateAt } from "../memory-eval/evaluate";

const corpus = readFileSync(join(import.meta.dir, "../memory-eval/synthetic-corpus.jsonl"), "utf8");
const cases = z
  .array(caseSchema)
  .parse(JSON.parse(readFileSync(join(import.meta.dir, "../memory-eval/synthetic-cases.json"), "utf8")));

describe("offline memory evaluation", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let databaseUrl: string;
  beforeAll(async () => {
    db = await testDatabase();
    databaseUrl = db.url;
  });
  afterAll(async () => {
    await db?.drop();
  });

  test("synthetic corpus passes every gate", async () => {
    const report = await evaluateAt(databaseUrl, corpus, cases);
    expect(report.failures).toEqual([]);
    expect(Object.keys(report.byStack).sort()).toEqual(["java", "python-service", "react-web"]);
    for (const metrics of Object.values(report.byStack)) {
      expect(metrics.cases).toBe(5);
      expect(metrics.precisionAt5).toBeGreaterThanOrEqual(0.6);
    }
    expect(report.total.maxBytes).toBeLessThanOrEqual(6000);
  });

  test("a leaked phase fails the run", async () => {
    const leaky = async (): Promise<Recalled[]> => [
      {
        scope: "eval-java",
        documentId: "x",
        text: "a plan lesson that came with a spec question",
        kind: "finding",
        occurredAt: new Date("2026-11-20T00:00:00Z"),
        proofCount: 1,
        score: 1,
        tags: ["kind:finding", "phase:plan"],
        sessionId: null,
      },
    ];
    const report = await evaluate(
      leaky,
      cases.filter((sample) => sample.phase === "spec"),
    );
    expect(report.total.phaseLeaks).toBeGreaterThan(0);
    expect(report.failures.some((line) => line.includes("phase leaks"))).toBe(true);
  });

  test("cases with the wrong phase fail the run", async () => {
    const swapped = cases.map((sample) => ({
      ...sample,
      phase: sample.phase === "spec" ? ("build" as const) : ("spec" as const),
    }));
    const report = await evaluateAt(databaseUrl, corpus, swapped);
    expect(report.failures.length).toBeGreaterThan(0);
  });
});
