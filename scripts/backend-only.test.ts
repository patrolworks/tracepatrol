import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "../contract/module/manifest.ts";
import { APPS_OF, SERVICES } from "./stack";

test("the installed profiles contain only backend services", () => {
  expect(APPS_OF.standard).toEqual(["gateway", "query"]);
  expect(APPS_OF.scale).toEqual(["gateway", "ingester", "query"]);
  expect(SERVICES).toEqual(["nats", "clickhouse", "gateway", "ingester", "query"]);
});

test("patrol.module.json declares postgres and matches the module contract required fields", () => {
  const root = join(import.meta.dir, "..");
  const schema = JSON.parse(readFileSync(join(root, "contract/module/module.schema.json"), "utf8")) as {
    required: string[];
  };
  const raw = JSON.parse(readFileSync(join(root, "patrol.module.json"), "utf8")) as Record<string, unknown>;
  for (const field of schema.required) expect(field in raw).toBe(true);
  const manifest = parseManifest(raw);
  expect(manifest.id).toBe("tracepatrol");
  expect(manifest.database).toBe("postgres");
  expect(manifest.secrets).toContain("DATABASE_URL");
  expect(manifest.secrets).toContain("SHELL_TOKEN");
  expect(manifest.credentials).toEqual([{ secret: "SHELL_TOKEN", role: "read" }]);
  expect(manifest.lifecycle.purge).toBe("bun run stack teardown --volumes --confirm");
});
