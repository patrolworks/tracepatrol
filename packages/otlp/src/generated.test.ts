import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const pkg = join(import.meta.dir, "..");
const generated = join(import.meta.dir, "generated");

type Manifest = {
  version: number;
  tool: Record<string, string>;
  generator: string;
  protos: Record<string, string>;
  artifacts: Record<string, string>;
};

const sha256 = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith(".proto") ? [full] : [];
  });

/**
 * The artifacts are committed, so nothing here is generated at run time. `manifest.json` is written by
 * `bun run generate` in the same run that writes them: it names every pinned proto, the generator and the toolchain by
 * hash, and the three artifacts by hash. This test recomputes all of it.
 *
 * The generation is not run here on purpose: `pbts` goes through jsdoc and requizzle, whose `new Module(...).load`
 * does not exist under Bun, and the `node` of its shebang is Bun on the runner. The hash manifest gives the same proof
 * — the committed bytes correspond to the committed protos, generator and tool versions — without that toolchain.
 */
test("the generated OTLP artifacts match the pinned protos and the toolchain", () => {
  const manifest = JSON.parse(readFileSync(join(generated, "manifest.json"), "utf8")) as Manifest;
  expect(manifest.version).toBe(1);

  // The toolchain that made them: a dependency bump without `bun run generate` changes the output.
  for (const [name, version] of Object.entries(manifest.tool)) {
    const installed = JSON.parse(readFileSync(join(pkg, "node_modules", name, "package.json"), "utf8")) as {
      version: string;
    };
    expect([name, installed.version]).toEqual([name, version]);
  }

  // The generator itself is part of the recipe, not only the protos.
  expect(sha256(join(pkg, "scripts/generate.ts"))).toBe(manifest.generator);

  // Every pinned proto, and no other: a new or changed file fails until `bun run generate` records it.
  const protos = walk(join(pkg, "proto"))
    .map((file) => relative(pkg, file).replaceAll("\\", "/"))
    .sort();
  expect(Object.keys(manifest.protos).sort()).toEqual(protos);
  for (const file of protos) expect([file, sha256(join(pkg, file))]).toEqual([file, manifest.protos[file]]);

  // The artifacts, byte for byte by hash: the same proof as regenerating them, without pbts in the test.
  expect(Object.keys(manifest.artifacts).sort()).toEqual(["otlp.d.ts", "otlp.js", "schema.json"]);
  for (const [name, hash] of Object.entries(manifest.artifacts))
    expect([name, sha256(join(generated, name))]).toEqual([name, hash]);
});
