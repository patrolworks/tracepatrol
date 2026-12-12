/** The module declares itself with the synchronized manifest parser: this file is checked as the deploy reads it. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "../../../contract/module/manifest.ts";
import { stackOf } from "../../../scripts/stack";

const ROOT = join(import.meta.dir, "../../..");

test("patrol.module.json parses with the synchronized contract", () => {
  const declared = parseManifest(JSON.parse(readFileSync(join(ROOT, "patrol.module.json"), "utf8")));
  expect(declared.id).toBe("tracepatrol");
  expect(declared.database).toBe("postgres");
  expect(declared.config).toBe("tracepatrol.yaml");
  expect(declared.listen.port).toBe(3202);
  // The order `parseManifest` builds: the required verbs first, then the optional ones it finds.
  expect(Object.keys(declared.lifecycle)).toEqual([
    "install",
    "upgrade",
    "rollback",
    "verify",
    "purge",
    "configure",
    "grant",
    "doctor",
  ]);
  for (const line of Object.values(declared.lifecycle)) expect(line.includes("\n")).toBe(false);
  // Every lifecycle verb exists on the script it names, and the supervisor is that same script.
  const stackScript = join(ROOT, "scripts/stack.ts");
  const text = readFileSync(stackScript, "utf8");
  for (const verb of ["install", "upgrade", "rollback"] as const) {
    const command = declared.lifecycle[verb];
    expect(command).toBe(`bun run stack ${verb}`);
    expect(text.includes(`command === "${verb}"`)).toBe(true);
  }
  expect(declared.lifecycle.verify).toBe("bun run stack verify");
  // The two commands the deploy runs before anything exists: they are scripts of this module, and they exist.
  expect(declared.lifecycle.configure).toBe("bun scripts/configure.ts");
  expect(declared.lifecycle.grant).toBe("bun scripts/grant.ts");
  for (const file of ["scripts/configure.ts", "scripts/grant.ts", "scripts/doctor.ts"])
    expect(existsSync(join(ROOT, file))).toBe(true);
  // The doctor writes a smoke span: it runs after the stack is up, and nothing is deleted (the retention expires it).
  expect(declared.lifecycle.doctor).toBe("bun scripts/doctor.ts");
  expect(readFileSync(join(ROOT, "package.json"), "utf8")).toContain('"stack": "bun scripts/stack.ts"');
  expect(text.includes('command === "run"')).toBe(true);
  expect(declared.services[0]?.command).toBe("bun scripts/stack.ts run");
});

test("the module offers one telemetry integration, scoped, on the two addresses the family reads", () => {
  const declared = parseManifest(JSON.parse(readFileSync(join(ROOT, "patrol.module.json"), "utf8")));
  expect(declared.offers).toEqual([
    { name: "telemetry", grant: "scoped", urls: { otlp: { port: 4318 }, query: { path: "/mcp" } } },
  ]);
  // A scoped offer is only valid with a grant command, which the manifest declares.
  expect(declared.lifecycle.grant).toBeDefined();
  // The addresses are the ones the stack publishes, so no configuration can move them away from this file.
  const quiet = stackOf({ home: "/h", root: "/r", env: {} });
  expect(quiet.gatewayPort).toBe(4318);
});

test("the listen port is the default of the stack and the query answers from the env", () => {
  const declared = parseManifest(JSON.parse(readFileSync(join(ROOT, "patrol.module.json"), "utf8")));
  const quiet = stackOf({ home: "/h", root: "/r", env: {} });
  expect(quiet.queryPort).toBe(declared.listen.port);
  expect(quiet.queryHost).toBe("127.0.0.1");
  const unit = stackOf({
    home: "/h",
    root: "/r",
    env: { PATROL_TRACEPATROL_HOST: "127.0.0.1", PATROL_TRACEPATROL_PORT: "3111" },
  });
  expect(unit.queryPort).toBe(3111);
});
