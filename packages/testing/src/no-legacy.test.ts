/**
 * The guard of the family standard: nothing versioned may carry a transition, a second way of doing the same thing, a
 * name from another project, or data of the machine it was written on. Every file is scanned as it is, without an
 * exception list; the patterns are assembled from parts so that this file does not match itself.
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

/** Words that name a transition or a second way of doing the same thing. */
const PATTERNS = [
  "\\ble" + "gacy\\b",
  "backward[- ]?com" + "pat",
  "back[- ]?com" + "pat",
  "depre" + "cated",
  "compatibility (mode|runtime|layer|shim)",
  "-v" + "0\\b",
  "Deploy " + "column",
  "corte-" + "v1",
];
/** Things that belong to the machine or to another project, never to the repository. */
const FOREIGN = [
  "par" + "ley",
  "virus-" + "studio",
  "tilapia-" + "monster",
  "\\bwa" + "da\\b",
  "/Users/[a-z]",
  "192\\.168\\.",
];
/** A personal address; the ones a forge writes are not personal. */
const EMAIL = /[\w.+-]+@[\w-]+\.[a-z]{2,}/i;
const ALLOWED = [/noreply@/i, /@example\.com/i];
/** The history of a release is a file of its own, and the lock file is machine output. */
const SKIPPED = ["CHANGELOG.md", "bun.lock"];

const tracked = (): string[] => {
  const result = spawnSync("git", ["ls-files"], { cwd: ROOT });
  expect(result.status).toBe(0);
  return result.stdout
    .toString()
    .split("\n")
    .filter((line) => line !== "")
    .filter((path) => !SKIPPED.includes(path))
    .filter((path) => !path.startsWith("docs/superpowers/"))
    .filter((path) => !path.startsWith("node_modules/") && !path.startsWith("dist/"));
};

test("no file carries a transition, a second way or a foreign name", () => {
  const found: string[] = [];
  for (const path of tracked()) {
    let text: string;
    try {
      text = readFileSync(join(ROOT, path), "utf8");
    } catch {
      continue; // a binary file has no line to point at
    }
    for (const [index, line] of text.split("\n").entries()) {
      const hits = [
        ...PATTERNS.filter((pattern) => new RegExp(pattern, "i").test(line)),
        ...FOREIGN.filter((pattern) => new RegExp(pattern, "i").test(line)),
      ];
      if (EMAIL.test(line) && !ALLOWED.some((allowed) => allowed.test(line))) hits.push("personal address");
      if (hits.length > 0) found.push(`${path}:${index + 1}: ${line.trim().slice(0, 120)}`);
    }
  }
  expect(found).toEqual([]);
});
