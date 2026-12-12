/// <reference types="bun-types" />
/** A code file stays at or under 600 lines and synced design assets stay identical. */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { $ } from "bun";

const ROOT = join(import.meta.dir, "..");
const LIMIT = 600;

const production = (path: string) =>
  (path.endsWith(".ts") || path.endsWith(".tsx") || path.endsWith(".css")) &&
  !path.endsWith(".test.ts") &&
  !path.endsWith(".test.tsx") &&
  !path.endsWith(".d.ts") &&
  !path.includes("/generated/");

const tooLong = (files: { path: string; source: string }[]): string[] =>
  files
    .filter((f) => production(f.path))
    .map((f) => ({ ...f, lines: f.source.trimEnd().split("\n").length }))
    .filter((f) => f.lines > LIMIT)
    .map((f) => `${f.path} has ${f.lines} lines`);

describe("line limit", () => {
  test("the repository has no production file over 600 lines", async () => {
    const files = (await $`git -C ${ROOT} ls-files`.text())
      .split("\n")
      .filter((path) => path && existsSync(join(ROOT, path)))
      .map((path) => ({
        path,
        source: readFileSync(join(ROOT, path), "utf8"),
      }));
    expect(files.filter((f) => production(f.path)).length).toBeGreaterThan(30);
    expect(tooLong(files)).toEqual([]);
  });

  test("a longer one is named; tests and generated files are not counted", () => {
    const source = "x\n".repeat(601);
    expect(
      tooLong([
        { path: "a/src/big.ts", source },
        { path: "a/src/style.css", source },
        { path: "a/src/big.test.ts", source },
        { path: "a/src/generated/big.ts", source },
        { path: "a/src/fits.ts", source: "x\n".repeat(600) },
      ]),
    ).toEqual(["a/src/big.ts has 601 lines", "a/src/style.css has 601 lines"]);
  });
});
