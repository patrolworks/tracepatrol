#!/usr/bin/env bun
/**
 * Regenerates src/generated/otlp.{js,d.ts} from the pinned .proto files (see README.md).
 * The output is committed: nothing is generated at run time. An optional directory regenerates there instead, which
 * is how a test proves the committed artifacts still match the pinned protos.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { $ } from "bun";

const root = join(import.meta.dir, "..");
const out = process.argv[2] === undefined ? join(root, "src/generated") : resolve(process.argv[2]);
const artifacts = ["otlp.d.ts", "otlp.js", "schema.json"];
const protos = [
  "opentelemetry/proto/collector/trace/v1/trace_service.proto",
  "opentelemetry/proto/collector/logs/v1/logs_service.proto",
  "opentelemetry/proto/collector/metrics/v1/metrics_service.proto",
  "google/rpc/status.proto",
].map((file) => join(root, "proto", file));

await $`mkdir -p ${out}`;
await $`${join(root, "node_modules/.bin/pbjs")} -t static-module -w es6 --no-service --no-delimited --no-verify --force-long --path ${join(root, "proto")} -o ${join(out, "otlp.js")} ${protos}`;
await $`${join(root, "node_modules/.bin/pbts")} -o ${join(out, "otlp.d.ts")} ${join(out, "otlp.js")}`;
// The same schema as data: incoming items are checked against it (src/wire.ts).
await $`${join(root, "node_modules/.bin/pbjs")} -t json --path ${join(root, "proto")} -o ${join(out, "schema.json")} ${protos}`;

// What the committed artifacts were made from, as hashes: the test reads this instead of running pbts, whose jsdoc
// through requizzle fails when the `node` of the shebang is Bun. A changed proto, tool, generator or artifact fails.
const sha256 = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");
const tool = (name: string): string =>
  (JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")) as { version: string }).version;
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith(".proto") ? [full] : [];
  });
const pinned = walk(join(root, "proto"))
  .map((file) => relative(root, file).replaceAll("\\", "/"))
  .sort();
const manifest = {
  version: 1,
  tool: { protobufjs: tool("protobufjs"), "protobufjs-cli": tool("protobufjs-cli") },
  generator: sha256(join(root, "scripts/generate.ts")),
  protos: Object.fromEntries(pinned.map((file) => [file, sha256(join(root, file))])),
  artifacts: Object.fromEntries(artifacts.map((name) => [name, sha256(join(out, name))])),
};
writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log("generated src/generated/otlp.js, otlp.d.ts, schema.json and manifest.json");
