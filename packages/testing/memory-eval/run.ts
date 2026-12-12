/** `bun packages/testing/memory-eval/run.ts <corpus.jsonl> <cases.json>` against PATROL_TEST_POSTGRES_URL. Prints the report. */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { caseSchema, evaluateAt } from "./evaluate";

const [corpusPath, casesPath] = Bun.argv.slice(2);
const url = Bun.env.PATROL_TEST_POSTGRES_URL;
if (!corpusPath || !casesPath || !url)
  throw new Error(
    "usage: PATROL_TEST_POSTGRES_URL=<disposable database> bun packages/testing/memory-eval/run.ts <corpus.jsonl> <cases.json>",
  );
const samples = z
  .array(caseSchema)
  .min(1)
  .parse(JSON.parse(readFileSync(casesPath, "utf8")));
const report = await evaluateAt(url, readFileSync(corpusPath, "utf8"), samples);
console.log(JSON.stringify(report, null, 2));
process.exit(report.failures.length === 0 ? 0 : 1);
