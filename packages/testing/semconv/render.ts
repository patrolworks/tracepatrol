/** Renders docs/semconv.md from the matrix. `bun run semconv:doc` writes it; the test checks it is current. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { MATRIX, SEMCONV, SIGNALS, type Signal } from "./matrix";

const TITLES: Record<Signal, string> = {
  resource: "Resource",
  span: "Span",
  "memory span": "Memory span (`create_memory` / `update_memory` / `upsert_memory`)",
  "inference event": "Event `gen_ai.client.inference.operation.details`",
  "evaluation event": "Event `gen_ai.evaluation.result`",
  log: "Other logs",
  metric: "Metrics",
};

export function renderSemconvDoc(): string {
  const lines = [
    "# OpenTelemetry GenAI conformance",
    "",
    "<!-- Generated from packages/testing/semconv/matrix.ts by `bun run semconv:doc`. Do not edit by hand. -->",
    "",
    `Pinned to \`${SEMCONV.repository}\` at commit \`${SEMCONV.commit}\` (${SEMCONV.date}). Status: ${SEMCONV.status}.`,
    "",
    "Support: **reads** = parsed into a typed field; **preserves** = kept in the stored attributes; **moved** = taken",
    "off the span into a log or a memory record; **stripped** = never stored; **out** = not kept. Everything but",
    "**out** is probed by `packages/testing/semconv/semconv.test.ts`.",
    "",
  ];
  for (const signal of SIGNALS) {
    lines.push(
      `## ${TITLES[signal]}`,
      "",
      "| Name | Level | Support | Note |",
      "|---|---|---|---|",
      ...MATRIX.filter((entry) => entry.signal === signal).map(
        (e) => `| \`${e.name}\` | ${e.level} | ${e.support} | ${e.note ?? ""} |`,
      ),
      "",
    );
  }
  return lines.join("\n");
}

/**
 * The document as it lives on disk: the family's Biome formats markdown tables, so the generated text
 * passes through the same formatter the repository runs. The test and the writer share this one path.
 */
export function renderSemconvDocument(): string {
  const biome = join(import.meta.dir, "../../../node_modules/.bin/biome");
  const done = spawnSync(biome, ["format", "--stdin-file-path", "docs/semconv.md"], { input: renderSemconvDoc() });
  if (done.status !== 0) throw new Error(`biome could not format the rendered document: ${done.stderr.toString()}`);
  return done.stdout.toString();
}
