#!/usr/bin/env bun
/**
 * Fail if tracked source files contain real-looking secret tokens.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const IGNORE_DIRS = new Set([".git", "node_modules", "dist", ".turbo"]);
const IGNORE_FILES = new Set(["redact.test.ts"]);
const PATTERNS: [string, RegExp][] = [
  ["github pat", /\bgithub_pat_[A-Za-z0-9_]{16,}\b/],
  ["github token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["sk key", /\bsk-(?:proj-|ant-|live-)[A-Za-z0-9_-]{20,}\b/],
  ["private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
];

const findings: string[] = [];

function walk(dir: string) {
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    if (IGNORE_FILES.has(entry)) continue;
    if (!/\.(ts|tsx|js|mjs|json|md|sql|yml|yaml|sh|env)$/.test(entry)) continue;
    const content = readFileSync(full, "utf8");
    for (const [label, regex] of PATTERNS) {
      if (regex.test(content)) findings.push(`${full}: matched ${label}`);
    }
  }
}

walk(process.cwd());
if (findings.length > 0) {
  console.error(`Secret check failed:\n${findings.join("\n")}`);
  process.exit(1);
}
console.log("check:secrets ok");
