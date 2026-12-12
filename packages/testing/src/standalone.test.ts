/** TracePatrol runs on its own: the stack, the scripts, the configuration and the deployment name no other module. */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const OWN = ["scripts/", "apps/", "packages/config/", "packages/kernel/", "deployment/"];

test("no running part of the module names another module", () => {
  const listed = spawnSync("git", ["ls-files"], { cwd: ROOT });
  expect(listed.status).toBe(0);
  const found: string[] = [];
  for (const path of listed.stdout.toString().split("\n")) {
    if (
      !path ||
      !OWN.some((folder) => path.startsWith(folder)) ||
      !/\.(ts|tsx|json|yaml|yml|sh|Dockerfile)$/.test(path)
    )
      continue;
    if (/omnipatrol|contextpatrol/i.test(readFileSync(join(ROOT, path), "utf8"))) found.push(path);
  }
  expect(found).toEqual([]);
});
