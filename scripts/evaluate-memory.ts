#!/usr/bin/env bun
/**
 * `bun run evaluate-memory -- <corpus.jsonl> <cases.json>`: creates an isolated disposable database from
 * `PATROL_TEST_POSTGRES_URL`, loads the corpus, runs every case through the recall of the service and prints the report.
 */
import { join } from "node:path";
import { $ } from "bun";
import { testDatabase } from "../contract/database/testing";

const root = join(import.meta.dir, "..");
const [corpus, cases] = process.argv.slice(2);
if (!corpus || !cases) {
  console.error("usage: bun run evaluate-memory -- <corpus.jsonl> <cases.json>");
  process.exit(2);
}

const db = await testDatabase();
let code = 1;
try {
  const result = await $`bun packages/testing/memory-eval/run.ts ${corpus} ${cases}`
    .cwd(root)
    .env({
      ...process.env,
      PATROL_TEST_POSTGRES_URL: db.url,
    })
    .nothrow();
  code = result.exitCode;
} finally {
  await db.drop();
}
process.exit(code);
