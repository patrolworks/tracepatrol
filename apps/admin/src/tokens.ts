/** Tokens. The secret is shown, or written, exactly once, here. */
import { closeSync, openSync, rmSync, writeSync } from "node:fs";
import { parseArgs } from "node:util";
import type { PostgresStore, Role } from "@tracepatrol/store-postgres";
import { slug } from "./scopes";
import { type Io, Usage } from "./usage";

type Open = () => Promise<PostgresStore>;

/** `<scope>:read,write`, one grant per role. */
function grantsOf(raw: string): { scope: string; role: Role }[] {
  const [scope, roles = "", ...extra] = raw.split(":");
  const list = roles.split(",");
  if (extra.length || !list.every((r) => r === "read" || r === "write"))
    // What was typed is never repeated: it may be a token pasted in the wrong place.
    throw new Usage("a grant is <scope>:read, :write or :read,write");
  return list.map((role) => ({ scope: slug(scope), role: role as Role }));
}

/** A new private file, made before the credential: if it cannot be, nothing is created. */
function reserve(path: string): number {
  try {
    return openSync(path, "wx", 0o600);
  } catch {
    throw new Error("the --out file cannot be created, or already exists");
  }
}

export function tokenCommand(argv: string[], io: Io, actor: string): (open: Open) => Promise<void> {
  const [verb, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: true,
    options: {
      principal: { type: "string" },
      grant: { type: "string", multiple: true },
      out: { type: "string" },
    },
  });
  if (verb === "list" && !rest.length)
    return async (open) => {
      for (const credential of await (await open()).listCredentials()) io.out(JSON.stringify(credential));
    };
  const [id] = positionals;
  if (verb === "revoke" && id && rest.length === 1)
    return async (open) => {
      await (await open()).revokeCredential(id, actor);
      io.note(`${id} revoked`);
    };
  const { principal, grant, out } = values;
  if (verb !== "create" || positionals.length || !principal || !grant?.length)
    throw new Usage(
      "token create --principal P --grant <scope>:read,write [--out file] | token list | token revoke <id>",
    );
  const grants = grant.flatMap(grantsOf);
  return async (open) => {
    const store = await open();
    const file = out ? reserve(out) : null;
    try {
      const created = await store.createCredential({ principal, grants }, actor);
      if (file === null) io.out(created.token);
      else writeSync(file, `${created.token}\n`);
      io.note(`credential ${created.id} created${out ? `, token in ${out}` : "; the token is shown only now"}`);
    } catch (error) {
      if (out) rmSync(out, { force: true });
      throw error;
    } finally {
      if (file !== null) closeSync(file);
    }
  };
}
