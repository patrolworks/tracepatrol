/**
 * The family standard, checked from this repository: what every module shares with the others. The source of the
 * shared files is `patrol/tooling/`; the copies here come from the sync and are never edited by hand.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSettings } from "@tracepatrol/config";

const ROOT = join(import.meta.dir, "../../..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const manifest = (): Record<string, unknown> => JSON.parse(read("package.json"));
const STANDARD_SCRIPTS = ["typecheck", "lint", "format", "test", "build", "check:secrets", "check"] as const;
const DOCUMENTS = ["architecture", "operations", "security", "correlation", "contract"] as const;

describe("the family standard", () => {
  test("the package is the module, versioned 1.0.0 and private", () => {
    const pkg = manifest();
    expect(pkg.name).toBe("tracepatrol");
    expect(pkg.type).toBe("module");
    expect(pkg.version).toBe("1.0.0");
    expect(pkg.private).toBe(true);
    expect(pkg.license).toBe("MIT");
    expect(pkg.packageManager).toBe("bun@1.4.0");
  });

  test("the root has the family's scripts, composed the same way", () => {
    const scripts = (manifest().scripts ?? {}) as Record<string, string>;
    for (const name of STANDARD_SCRIPTS) expect([name, typeof scripts[name]]).toEqual([name, "string"]);
    expect(scripts.test).toBe("turbo run test -- --timeout 30000 && bun test --timeout 30000 ./scripts");
    expect(scripts.check).toBe(
      "bun run typecheck && bun run lint && bun run test && bun run build && bun run check:secrets",
    );
  });

  test("the shared tooling is the one the sync writes", () => {
    // The source of these files is `patrol/tooling/`; `sync-module --check` proves the copy byte for byte.
    const biome = JSON.parse(read("biome.json")) as { $schema: string; formatter: { lineWidth: number } };
    expect(biome.$schema).toContain("2.6.9");
    expect(biome.formatter.lineWidth).toBe(120);
    const typescript = JSON.parse(read("tsconfig.base.json")) as { compilerOptions: Record<string, unknown> };
    for (const flag of ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"])
      expect([flag, typescript.compilerOptions[flag]]).toEqual([flag, true]);
    expect(read("tsconfig.json")).toContain('"extends": "./tsconfig.base.json"');
    expect(read(".gitignore")).toContain("node_modules/");
    // The model CI, with the module's own PostgreSQL service in the `test` job.
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toContain("name: ci\non:\n  pull_request:");
    expect(ci).toContain("permissions:\n  contents: read\n");
    expect(ci).not.toContain("secrets.");
    // The jobs are the shards and the hostile host; the typecheck, the lint, the build and the secret scan are steps of
    // the second shard, so a runner that answers no port still runs them once.
    for (const job of ["test", "hostile-host"]) expect([job, ci.includes(`\n  ${job}:\n`)]).toEqual([job, true]);
    for (const script of ["typecheck", "lint", "build", "check:secrets"])
      expect([script, ci.includes(`run: bun run ${script}\n`)]).toEqual([script, true]);
    for (const action of [...ci.matchAll(/uses:\s*(\S+)/g)]) expect(action[1]).toMatch(/@[0-9a-f]{40}$/);
  });

  test("no code lives at the root and every package has its own manifest", () => {
    for (const dir of ["src", "test", "bin"]) expect([dir, existsSync(join(ROOT, dir))]).toEqual([dir, false]);
    for (const workspace of (manifest().workspaces ?? []) as string[]) {
      for (const found of [...new Bun.Glob(`${workspace}/package.json`).scanSync({ cwd: ROOT })]) {
        const pkg = JSON.parse(read(found)) as { name?: string; private?: boolean; version?: string; license?: string };
        expect([found, pkg.name?.startsWith("@tracepatrol/")]).toEqual([found, true]);
        expect([found, pkg.private]).toEqual([found, true]);
        expect([found, pkg.version]).toEqual([found, "1.0.0"]);
        expect([found, pkg.license]).toEqual([found, "MIT"]);
      }
    }
  });

  test("the fixed documents are there, and so is the AGENTS.md of the family", () => {
    for (const name of DOCUMENTS) expect([name, read(`docs/${name}.md`).length > 0]).toEqual([name, true]);
    expect(existsSync(join(ROOT, "docs/adr"))).toBe(true);
    const agents = read("AGENTS.md");
    for (const section of ["## Commands", "## Where each change goes", "## Rules"]) expect(agents).toContain(section);
    expect(agents.startsWith("# tracepatrol")).toBe(true);
    expect(read("CLAUDE.md").trim()).toBe("@AGENTS.md");
  });

  test("the module declares itself, and its health endpoints answer without a credential", () => {
    const declared = JSON.parse(read("patrol.module.json")) as {
      id: string;
      version: string;
      health: { live: string; ready: string };
      services: { name: string; command: string }[];
      secrets: string[];
      config: string;
      database: string | null;
      lifecycle: Record<string, string>;
      listen: { port: number };
    };
    expect(declared.id).toBe("tracepatrol");
    expect(declared.version).toBe("1.0.0");
    expect(declared.health).toEqual({ live: "/health/live", ready: "/health" });
    expect(declared.config).toBe("tracepatrol.yaml");
    expect(declared.database).toBe("postgres");
    for (const secret of declared.secrets) expect(secret).toMatch(/^[A-Z][A-Z0-9_]*$/);
    // One service: the supervisor of the stack; the platform keeps it up, it keeps the containers up.
    expect(declared.services.map((service) => service.name)).toEqual(["stack"]);
    const supervisor = declared.services[0]?.command ?? "";
    expect(supervisor).toBe("bun scripts/stack.ts run");
    expect(existsSync(join(ROOT, supervisor.split(" ")[1] ?? ""))).toBe(true);
    // The lifecycle is one line each, run at the installed root; nothing of it carries a secret.
    for (const [name, line] of Object.entries(declared.lifecycle))
      expect([name, /^[^ \t].*[^\r\n]$/.test(line) && !line.includes("\n")]).toEqual([name, true]);
    // The API port the deploy publishes is the one the unit answers on.
    expect(declared.listen.port).toBe(3202);
    // Both services register the two routes without a token.
    for (const app of ["gateway", "query"]) {
      const sources = [...new Bun.Glob(`apps/${app}/src/**/*.ts`).scanSync({ cwd: ROOT })];
      const text = sources.map((file) => read(`apps/${app}/src/${file.slice(`apps/${app}/src/`.length)}`)).join("\n");
      expect([app, text.includes("/health")]).toEqual([app, true]);
    }
  });

  test("the configuration is the strict document the family uses, with PATROL_TRACEPATROL_ secrets", () => {
    expect(() => parseSettings({ tracepatrol: { profile: "standard", unknown: 1 } })).toThrow("tracepatrol.yaml");
    expect(parseSettings({ tracepatrol: {} }).profile).toBe("standard");
    const secrets = read("scripts/install-env.ts");
    for (const name of [
      "PATROL_TRACEPATROL_DATABASE_URL",
      "PATROL_TRACEPATROL_NATS_PASSWORD",
      "PATROL_TRACEPATROL_CLICKHOUSE_PASSWORD",
    ])
      expect([name, secrets.includes(name)]).toEqual([name, true]);
    expect(secrets).toContain('"tracepatrol.yaml"');
  });
});

test("the installation proof calls the hosted install workflow for this module", () => {
  const workflow = read(".github/workflows/install-e2e.yml");
  expect(workflow).toContain("pull_request:");
  expect(workflow).toMatch(/uses:\s*patrolworks\/patrol\/\.github\/workflows\/install-linux\.yml@[0-9a-f]{40}/);
  expect(workflow).toMatch(/^\s*cases:\s*tracepatrol\s*$/m);
  expect([...workflow.matchAll(/^\s*cases:/gm)]).toHaveLength(1);
  expect(workflow).toContain("tracepatrol: ${{ github.event.pull_request.head.sha }}");
  expect(workflow).toContain("permissions:\n  contents: read\n");
  expect(workflow).not.toContain("secrets.");
  expect(workflow).not.toMatch(/\bruns-on\s*:/);
  expect(workflow).not.toMatch(/^\s*(?:omnipatrol|contextpatrol):/m);
  expect(existsSync(join(ROOT, ".github/workflows/macos.yml"))).toBe(false);
});
