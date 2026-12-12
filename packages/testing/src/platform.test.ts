/**
 * Platform commands live in the runtime adapters and nowhere else: outside `contract/runtime/` no file may spawn
 * a container CLI or name one followed by a verb. The patterns are assembled from parts so this file does not
 * match itself.
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const RUN = ["conta", "iner"].join("");
const OCKER = ["doc", "ker"].join("");
const VERBS = [
  "run",
  "build",
  "pull",
  "push",
  "image",
  "images",
  "ps",
  "exec",
  "logs",
  "start",
  "stop",
  "rm",
  "rmi",
  "delete",
  "inspect",
  "network",
  "volume",
  "version",
];
const CALL = new RegExp(`\\b(?:${RUN}|${OCKER})\\s+(?:${VERBS.join("|")})\\b`, "i");
// The CLI as the first word of a call or array: the way one is spawned.
const PROGRAM = new RegExp(`[\\[(]\\s*["'\`]\\s*(?:${RUN}|${OCKER})\\s*["'\`]\\s*,`);

test("container and docker commands exist only in the runtime adapters", () => {
  const listed = spawnSync("git", ["ls-files"], { cwd: ROOT });
  expect(listed.status).toBe(0);
  const violations: string[] = [];
  for (const path of listed.stdout.toString().split("\n")) {
    if (!path || !/\.(ts|tsx|sh|js)$/.test(path)) continue;
    if (path.startsWith("contract/runtime/")) continue;
    const text = readFileSync(join(ROOT, path), "utf8");
    for (const [index, line] of text.split("\n").entries())
      if (CALL.test(line) || PROGRAM.test(line)) violations.push(`${path}:${index + 1}: ${line.trim().slice(0, 100)}`);
  }
  expect(violations).toEqual([]);
});
