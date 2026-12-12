import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseGrantInput } from "../contract/config/config.ts";
import { grantArgs, grantToken, scopeSlug } from "./grant";

const ROOT = join(import.meta.dir, "..");
const vector = () =>
  parseGrantInput(JSON.parse(readFileSync(join(ROOT, "contract/config/fixtures/grant.input.json"), "utf8")));

test("a scope is the name the three modules share, with its two escapes", () => {
  expect(scopeSlug("acme/web")).toBe("patrol-acme_web");
  expect(scopeSlug("acme/my_repo")).toBe("patrol-acme_my__repo");
  expect(scopeSlug("acme/web.app")).toBe("patrol-acme_web_dapp");
  expect(scopeSlug("Acme-1/Web_2.app")).toBe("patrol-Acme-1_Web__2_dapp");
});

test("a scope nobody could store is refused, and so is a name that is not owner/repo", () => {
  expect(() => scopeSlug(`acme/${"x".repeat(64)}`)).toThrow("64");
  expect(() => scopeSlug("acme")).toThrow("owner/repo");
  expect(() => scopeSlug("")).toThrow("owner/repo");
});

test("the grant asks for one scope per repository of the input, with the role it was given", () => {
  // The principal is the consumer of the instance that asks, taken from the input and not from a list here.
  const input = vector();
  expect(grantArgs(input)).toEqual([
    "grant",
    "--principal",
    `${input.consumer}@${input.instance}`,
    "--grant",
    "patrol-acme_api:read,write",
    "--grant",
    "patrol-acme_web:read,write",
  ]);
  expect(grantArgs({ ...input, repositories: [], role: "read" })).toEqual([
    "grant",
    "--principal",
    `${input.consumer}@${input.instance}`,
  ]);
});

test("the input is the contract version 1, and the consumer is a module", () => {
  expect(() => grantArgs({ ...vector(), version: 2 } as unknown as Parameters<typeof grantArgs>[0])).toThrow("version");
  expect(() => grantArgs({ ...vector(), consumer: "Omni Patrol" })).toThrow("consumer");
  expect(() => grantArgs({ ...vector(), instance: "Example Host" })).toThrow("instance");
});

test("the grant goes into the stack's admin, and the token is the one line it answers", async () => {
  const asked: string[][] = [];
  const token = await grantToken(vector(), async (args) => {
    asked.push(args);
    return { code: 0, out: "cred_9.onlyThisLine\n", err: "" };
  });
  expect(asked).toEqual([grantArgs(vector())]);
  expect(token).toBe("cred_9.onlyThisLine");
  const refused = await grantToken(vector(), async () => ({ code: 1, out: "", err: "unknown scope" })).catch(
    (error: Error) => error.message,
  );
  expect(refused).toBe("unknown scope");
});
