#!/usr/bin/env bun
/**
 * `lifecycle.grant`: the deploy asks this module for one credential per consumer, and gets exactly one line back — the
 * token. The work happens in the stack, in `apps/admin` (`grant`), where the database is; what this file adds is the
 * scope names the family shares and a single line of output, so nothing else of the token's life crosses the host.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { type GrantInput, parseGrantInput } from "../contract/config/config.ts";
import type { Result } from "../contract/runtime/index.ts";
import { commands } from "./commands";
import { engine, machine } from "./machine";
import { stackOf } from "./stack";

/**
 * The scope of one repository, by the rule of `correlation.md`: `patrol-<owner>_<repo>`, `_` becomes `__` and `.`
 * becomes `_d`, at most 64 characters.
 */
export function scopeSlug(repository: string): string {
  const parts = repository.split("/");
  if (parts.length !== 2 || parts.some((part) => part === ""))
    throw new Error(`repositories: ${repository} is not owner/repo`);
  const [owner = "", repo = ""] = parts;
  const slug = `patrol-${owner}_${repo.replaceAll("_", "__").replaceAll(".", "_d")}`;
  if (slug.length > 64)
    throw new Error(`repositories: ${repository} gives a scope of ${slug.length}, over 64 characters`);
  return slug;
}

/** The arguments `apps/admin grant` takes for one input: the principal is the consumer of the instance that asks. */
export function grantArgs(input: GrantInput): string[] {
  const checked = parseGrantInput(input);
  const principal = `${checked.consumer}@${checked.instance}`;
  return [
    "grant",
    "--principal",
    principal,
    ...[...new Set(checked.repositories)].flatMap((repository) => [
      "--grant",
      `${scopeSlug(repository)}:${checked.role}`,
    ]),
  ];
}

/** Runs `apps/admin grant` inside the stack and returns its one line: the token, or the reason it failed. */
export async function grantToken(input: GrantInput, admin: (args: string[]) => Promise<Result>): Promise<string> {
  const result = await admin(grantArgs(input));
  if (result.code !== 0) throw new Error(result.err.trim() || result.out.trim() || "the grant failed");
  const token = result.out.trim();
  if (token === "" || token.includes("\n")) throw new Error("the grant answered with no token");
  return token;
}

export async function main(): Promise<number> {
  try {
    const text = await new Response(Bun.stdin.stream()).text();
    const input = parseGrantInput(JSON.parse(text));
    const root = join(import.meta.dir, "..");
    const c = commands(stackOf({ home: homedir(), root }), engine("auto"), machine(root));
    // The token is the whole of standard output, and nothing about it is printed anywhere else.
    process.stdout.write(`${await grantToken(input, (args) => c.admin(args))}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main());
