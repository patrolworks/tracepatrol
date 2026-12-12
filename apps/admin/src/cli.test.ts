/// <reference types="bun-types" />
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Deps, run } from "./cli";

const folder = mkdtempSync(join(tmpdir(), "admin-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function cli(extra: Record<string, unknown> = {}) {
  const calls: unknown[][] = [];
  const out: string[] = [];
  const errors: string[] = [];
  let opened = 0;
  const store = {
    saveScope: async (...args: unknown[]) => {
      calls.push(["saveScope", ...args]);
    },
    allScopes: async () => [{ slug: "a", name: "A" }],
    createCredential: async (...args: unknown[]) => {
      calls.push(["createCredential", ...args]);
      return { id: "cred_1", token: "cred_1.the-secret-token" };
    },
    revokeCredential: async (...args: unknown[]) => {
      calls.push(["revokeCredential", ...args]);
    },
    listCredentials: async () => [
      {
        id: "cred_1",
        principal: "patrol",
        createdAt: new Date("2026-11-28T00:00:00Z"),
        revokedAt: null,
        grants: [{ scope: "a", role: "write" }],
      },
    ],
    close: async () => {},
    ...extra,
  };
  const deps: Deps = {
    actor: "operator",
    profile: "scale",
    postgres: async () => {
      opened++;
      return store as never;
    },
    bus: async () => {
      throw new Error("no queue in this test");
    },
    out: (line) => out.push(line),
    note: (line) => errors.push(line),
  };
  return {
    calls,
    out,
    errors,
    opened: () => opened,
    run: (...argv: string[]) => run(argv, deps),
  };
}

describe("admin scope", () => {
  test("saves a scope with its name", async () => {
    const c = cli();
    expect(await c.run("scope", "save", "repo-a", "--name", "Repo A")).toBe(0);
    expect(c.calls).toEqual([["saveScope", "repo-a", { name: "Repo A" }, "operator"]]);
  });

  test("lists, one scope per line", async () => {
    const c = cli();
    expect(await c.run("scope", "list")).toBe(0);
    expect(c.out.map((line) => JSON.parse(line))).toEqual([{ slug: "a", name: "A" }]);
  });

  test("a command mistyped says what is wrong and touches nothing", async () => {
    for (const argv of [
      [],
      ["scope"],
      ["scope", "save"],
      ["scope", "save", "Bad Slug"],
      ["scope", "save", "a", "--nmae", "x"],
      ["scope", "save", "a", "--name"],
      ["scope", "save", "a", "extra"],
      ["token", "create", "--principal", "p"],
      ["token", "create", "--grant", "a:read"],
      ["token", "create", "--principal", "p", "--grant", "a"],
      ["token", "create", "--principal", "p", "--grant", "a:admin"],
      ["token", "revoke"],
      ["tokens", "list"],
    ]) {
      const c = cli();
      expect([argv, await c.run(...argv)]).toEqual([argv, 2]);
      expect([c.calls, c.opened()]).toEqual([[], 0]);
      expect(c.errors.join("\n").length).toBeGreaterThan(0);
    }
  });
});

describe("admin token", () => {
  test("the shell credential grants read access only to each named scope", async () => {
    const c = cli();
    expect(
      await c.run("token", "create", "--principal", "shell", "--grant", "repo-a:read", "--grant", "repo-b:read"),
    ).toBe(0);
    expect(c.calls[0]).toEqual([
      "createCredential",
      {
        principal: "shell",
        grants: [
          { scope: "repo-a", role: "read" },
          { scope: "repo-b", role: "read" },
        ],
      },
      "operator",
    ]);
  });

  test("the token goes to standard output once, and nowhere else", async () => {
    const c = cli();
    expect(
      await c.run(
        "token",
        "create",
        "--principal",
        "patrol",
        "--grant",
        "repo-a:read,write",
        "--grant",
        "operator:read",
      ),
    ).toBe(0);
    expect(c.calls[0]).toEqual([
      "createCredential",
      {
        principal: "patrol",
        grants: [
          { scope: "repo-a", role: "read" },
          { scope: "repo-a", role: "write" },
          { scope: "operator", role: "read" },
        ],
      },
      "operator",
    ]);
    expect(c.out).toEqual(["cred_1.the-secret-token"]);
    expect(c.errors.join()).not.toContain("the-secret-token");
  });

  test("--out writes a new private file and shows nothing", async () => {
    const path = join(folder, "token");
    const c = cli();
    const args = ["token", "create", "--principal", "p", "--grant", "a:read"];
    expect(await c.run(...args, "--out", path)).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("cred_1.the-secret-token\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect([...c.out, ...c.errors].join()).not.toContain("the-secret-token");
    // Never over an existing file, and then no credential is made.
    const again = cli();
    expect(await again.run(...args, "--out", path)).toBe(1);
    expect(again.calls).toEqual([]);
  });

  test("a failure leaves no empty file behind and exits 1 with the reason", async () => {
    const path = join(folder, "failed");
    const c = cli({
      createCredential: async () => {
        throw new Error("unknown scope: zzz");
      },
    });
    expect(await c.run("token", "create", "--principal", "p", "--grant", "zzz:read", "--out", path)).toBe(1);
    expect(c.errors.join()).toContain("unknown scope: zzz");
    expect(() => statSync(path)).toThrow();
  });

  test("lists without secrets and revokes by id", async () => {
    const c = cli();
    expect(await c.run("token", "list")).toBe(0);
    expect(JSON.parse(c.out[0] as string)).toMatchObject({
      id: "cred_1",
      grants: [{ scope: "a", role: "write" }],
    });
    expect(await c.run("token", "revoke", "cred_1")).toBe(0);
    expect(c.calls.at(-1)).toEqual(["revokeCredential", "cred_1", "operator"]);
  });
});

describe("a mistake never repeats what was typed", () => {
  // Something pasted by accident: it must not reach the terminal's history or a log.
  const MARKER = "sk-proj-Zq9PastedByMistake";
  for (const argv of [
    ["token", "create", "--principal", "p", "--grant", MARKER],
    ["token", "create", "--principal", "p", "--grant", `${MARKER}:read`],
    ["token", "create", "--principal", "p", "--grant", `a:${MARKER}`],
    ["token", "list", MARKER],
    ["scope", "save", MARKER],
    ["scope", "save", "a", MARKER],
    ["scope", "list", `--${MARKER}`],
    [MARKER],
  ])
    test(argv.join(" ").replace(MARKER, "<pasted>"), async () => {
      const c = cli();
      expect(await c.run(...argv)).toBe(2);
      expect(c.opened()).toBe(0);
      expect([...c.out, ...c.errors].join("\n")).not.toContain("PastedByMistake");
      expect(c.errors.join("\n").length).toBeGreaterThan(0);
    });
});

describe("admin grant", () => {
  test("saves the scopes, revokes the consumer's previous credential and prints only the new token", async () => {
    const c = cli({
      listCredentials: async () => [
        {
          id: "cred_1",
          principal: "consumer@example-host",
          createdAt: new Date("2026-12-01T00:00:00Z"),
          revokedAt: null,
          grants: [{ scope: "patrol-acme_web", role: "write" }],
        },
      ],
    });
    expect(await c.run("grant", "--principal", "consumer@example-host", "--grant", "patrol-acme_web:read,write")).toBe(
      0,
    );
    expect(c.calls).toEqual([
      ["saveScope", "patrol-acme_web", {}, "operator"],
      ["revokeCredential", "cred_1", "operator"],
      [
        "createCredential",
        {
          principal: "consumer@example-host",
          grants: [
            { scope: "patrol-acme_web", role: "read" },
            { scope: "patrol-acme_web", role: "write" },
          ],
        },
        "operator",
      ],
    ]);
    // One line on standard output, and the token nowhere else.
    expect(c.out).toEqual(["cred_1.the-secret-token"]);
    expect(c.errors.join()).not.toContain("the-secret-token");
  });

  test("a credential of another consumer is left alone", async () => {
    const c = cli({
      listCredentials: async () => [
        { id: "cred_other", principal: "tracepatrol@example-host", createdAt: new Date(), revokedAt: null, grants: [] },
        {
          id: "cred_old",
          principal: "consumer@example-host",
          createdAt: new Date(),
          revokedAt: new Date(),
          grants: [],
        },
      ],
    });
    expect(await c.run("grant", "--principal", "consumer@example-host", "--grant", "a:read")).toBe(0);
    expect(c.calls.filter(([name]) => name === "revokeCredential")).toEqual([]);
  });

  test("granting twice leaves one active credential", async () => {
    let active: { id: string; revokedAt: Date | null }[] = [];
    const c = cli({
      listCredentials: async () =>
        active.map((row) => ({ ...row, principal: "consumer@example-host", createdAt: new Date(), grants: [] })),
      async revokeCredential(id: string) {
        active = active.filter((row) => row.id !== id);
      },
      async createCredential() {
        const id = `cred_${active.length + 1}`;
        active.push({ id, revokedAt: null });
        return { id, token: `${id}.tok` };
      },
    });
    expect(await c.run("grant", "--principal", "consumer@example-host", "--grant", "a:read")).toBe(0);
    expect(await c.run("grant", "--principal", "consumer@example-host", "--grant", "a:read")).toBe(0);
    expect(active).toHaveLength(1);
  });

  test("a grant typed wrong is refused before anything is opened", async () => {
    for (const argv of [
      ["grant"],
      ["grant", "--principal", "p"],
      ["grant", "--grant", "a:read"],
      ["grant", "--principal", "p", "--grant", "a:admin"],
      ["grant", "--principal", "p", "--grant", "Bad Scope:read"],
      ["grant", "--principal", "p", "--grant", "a:read", "extra"],
    ]) {
      const c = cli();
      expect([argv, await c.run(...argv)]).toEqual([argv, 2]);
      expect([c.calls, c.opened()]).toEqual([[], 0]);
    }
  });
});
