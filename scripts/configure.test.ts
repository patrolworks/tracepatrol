import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfigureInput } from "../contract/config/config.ts";
import { loadSettings } from "../packages/config/src/settings";
import { configure } from "./configure";

const ROOT = join(import.meta.dir, "..");
const vector = () =>
  parseConfigureInput(JSON.parse(readFileSync(join(ROOT, "contract/config/fixtures/tracepatrol.input.json"), "utf8")));

/** The document the deploy writes as `tracepatrol.yaml`, byte for byte. */
const EXPECTED = `tracepatrol:
  profile: standard
  retention_days: 90
  gateway:
    host: 127.0.0.1
    port: 4318
    max_body_bytes: 4194304
    retry_after_seconds: 5
  ingester:
    batch_size: 500
    batch_wait_ms: 1000
`;

test("the vector of the contract gives the module's whole configuration", () => {
  expect(configure(vector())).toBe(EXPECTED);
});

test("the same input gives the same bytes, and the output is a configuration the module reads back", () => {
  const once = configure(vector());
  expect(configure(vector())).toBe(once);
  // What the deploy writes must load: the profile, the defaults and nothing the schema refuses.
  expect(loadSettings(writeTemporary(once)).profile).toBe("standard");
});

test("the settings of patrol.yaml decide the profile, and a store section follows it", () => {
  const scale = {
    ...vector(),
    settings: {
      profile: "scale",
      stores: {
        nats: { url: "nats://nats:4222", user: "tracepatrol" },
        clickhouse: { url: "http://clickhouse:8123", user: "tracepatrol", database: "tracepatrol" },
      },
    },
  };
  const text = configure(scale);
  expect(text).toContain("profile: scale");
  expect(loadSettings(writeTemporary(text)).stores?.clickhouse.database).toBe("tracepatrol");
  // A `scale` profile without its stores is refused, as the module's own file would be.
  expect(() => configure({ ...vector(), settings: { profile: "scale" } })).toThrow("profile scale needs stores");
  // A sentence about a value is not a path: it is not rewritten as one.
  expect(() => configure({ ...vector(), settings: { profile: "scale" } })).not.toThrow("modules.profile");
});

test("an unknown key is refused with the path of the key under modules", () => {
  expect(() => configure({ ...vector(), settings: { profile: "standard", colours: true } })).toThrow(
    "modules.tracepatrol.colours",
  );
  expect(() => configure({ ...vector(), settings: { gateway: { port: 4318, retries: 2 } } })).toThrow(
    "modules.tracepatrol.gateway.retries",
  );
});

test("the input is the contract version 1 of this module", () => {
  expect(() => configure({ ...vector(), module: "another-module" })).toThrow("module");
  // What the deploy sends is checked as it arrives: a version it does not know is refused before settings are read.
  expect(() => configure({ ...vector(), version: 2 } as unknown as Parameters<typeof configure>[0])).toThrow("version");
});

function writeTemporary(text: string): string {
  const dir = require("node:fs").mkdtempSync(join(require("node:os").tmpdir(), "tracepatrol-configure-"));
  const path = join(dir, "tracepatrol.yaml");
  require("node:fs").writeFileSync(path, text);
  return path;
}
