/** The dependency arrows of the design: `kernel` depends on nothing; `otlp` only on `kernel`. */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const PACKAGES = join(import.meta.dir, "../..");
const APPS = join(PACKAGES, "../apps");
const ALLOWED: Record<string, readonly string[]> = {
  kernel: [],
  bus: ["@tracepatrol/kernel"],
  "store-clickhouse": ["@tracepatrol/kernel"],
  "telemetry-conformance": ["@tracepatrol/kernel"],
  "store-postgres": ["@tracepatrol/kernel"],
  "store-telemetry-postgres": ["@tracepatrol/kernel"],
  profile: [
    "@tracepatrol/bus",
    "@tracepatrol/kernel",
    "@tracepatrol/otlp",
    "@tracepatrol/store-clickhouse",
    "@tracepatrol/store-postgres",
    "@tracepatrol/store-telemetry-postgres",
  ],
  config: ["@tracepatrol/kernel"],
  memory: ["@tracepatrol/kernel"],
  otlp: ["@tracepatrol/kernel"],
  // The tests that cross packages may use all of them; the package has no `src` of its own.
  testing: [
    "@tracepatrol/bus",
    "@tracepatrol/gateway",
    "@tracepatrol/ingester",
    "@tracepatrol/kernel",
    "@tracepatrol/memory",
    "@tracepatrol/otlp",
    "@tracepatrol/query",
    "@tracepatrol/store-postgres",
  ],
};

/** Packages that hold library code under `src/`; `testing` is made of tests only. */
const LIBRARIES = Object.entries(ALLOWED).filter(([name]) => name !== "testing");
const IMPORT = /(?:from|import)\s*\(?\s*["']([^"']+)["']/g;

/**
 * A relative import that goes above the package's `src` reaches into another package without declaring it. The one
 * exception is the family's shared contract, which is a copy in `contract/` at the root of this repository and not a
 * package: the kernel reads it as what it is. Today that is the redaction policy (`redact.ts`), whose one implementation
 * is `contract/redact/redact.ts`; the database migrator was the first file to live there.
 */
const SHARED_CONTRACT = /^\.\.\/\.\.\/\.\.\/contract\/(?:database|redact)(?:\/|$)/;
const leaves = (file: string, spec: string): boolean => {
  if (!spec.startsWith(".")) return false;
  const resolved = normalize(join(dirname(file), spec));
  if (!resolved.startsWith("..")) return false;
  return !SHARED_CONTRACT.test(resolved);
};

function imports(name: string, from = PACKAGES): { file: string; spec: string }[] {
  const root = join(from, name, "src");
  return [...new Bun.Glob("**/*.{ts,tsx}").scanSync(root)]
    .filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx") && !file.startsWith("generated/"))
    .flatMap((file) =>
      [...readFileSync(join(root, file), "utf8").matchAll(IMPORT)].map((m) => ({
        file,
        spec: m[1] as string,
      })),
    );
}

describe("architecture", () => {
  test("query and gateway do not import storage or bus adapters", () => {
    const forbidden = ["@tracepatrol/bus", "@tracepatrol/store-clickhouse", "@tracepatrol/store-telemetry-postgres"];
    for (const app of ["gateway", "query"]) {
      const found = imports(app, APPS).filter(({ spec }) => forbidden.includes(spec));
      expect(found.map(({ file, spec }) => `${app}/${file}: ${spec}`)).toEqual([]);
    }
  });
  test("every package of the workspace has a rule", () => {
    const found = [...new Bun.Glob("*/package.json").scanSync(PACKAGES)].map((f) => f.split("/")[0]).sort();
    expect(found).toEqual(Object.keys(ALLOWED).sort());
  });

  for (const [name, allowed] of LIBRARIES) {
    test(`${name} imports only what it may`, () => {
      expect(existsSync(join(PACKAGES, name, "src/index.ts"))).toBe(true);
      const manifest = JSON.parse(readFileSync(join(PACKAGES, name, "package.json"), "utf8"));
      const declared = Object.keys(manifest.dependencies ?? {}).filter((d) => d.startsWith("@tracepatrol/"));
      const found = imports(name);
      expect(found.filter(({ file, spec }) => leaves(file, spec))).toEqual([]);
      const used = found.map(({ spec }) => spec).filter((spec) => spec.startsWith("@tracepatrol/"));
      expect([...new Set([...declared, ...used])].filter((dep) => !allowed.includes(dep))).toEqual([]);
    });
  }

  test("only the apps put implementations together, and no app uses another", () => {
    const apps = [...new Bun.Glob("*/package.json").scanSync(APPS)].map((file) => file.split("/")[0] as string);
    expect(apps.length).toBeGreaterThan(0);
    const packages = Object.keys(ALLOWED).map((name) => `@tracepatrol/${name}`);
    for (const app of apps) {
      const found = imports(app, APPS);
      expect(found.filter(({ file, spec }) => leaves(file, spec))).toEqual([]);
      expect(found.filter(({ spec }) => spec.startsWith("@tracepatrol/") && !packages.includes(spec))).toEqual([]);
    }
  });

  test("the pure package is the kernel", () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGES, "kernel/package.json"), "utf8"));
    expect(manifest.name).toBe("@tracepatrol/kernel");
    expect(Object.keys(manifest.dependencies ?? {})).toEqual([]);
  });

  test("kernel reaches no network, disk or database", () => {
    const outside = imports("kernel").filter(({ spec }) =>
      /^(node:(fs|net|http|https|dns|child_process)|bun:sqlite|pg|nats|@clickhouse)/.test(spec),
    );
    expect(outside).toEqual([]);
  });

  test("a relative import that leaves its package is caught", () => {
    expect(leaves("deep/a.ts", "../../../otlp/src/common")).toBe(true);
    expect(leaves("src/migrate.ts", "../../../../contract/database/migrate")).toBe(false);
    expect(leaves("redact.ts", "../../../contract/redact/redact.ts")).toBe(false);
    expect(leaves("redact.ts", "../../../contract/config/config.ts")).toBe(true);
    expect(leaves("deep/a.ts", "../records")).toBe(false);
    expect(leaves("a.ts", "./records")).toBe(false);
    expect(leaves("a.ts", "@tracepatrol/kernel")).toBe(false);
  });
});
