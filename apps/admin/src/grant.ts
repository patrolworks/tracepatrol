/**
 * `admin grant`: one credential per consumer, replaced as a whole. The scopes it needs are saved, the credentials the
 * same consumer already has are revoked, and a new one is created. Only the token goes to standard output, once.
 */
import { parseArgs } from "node:util";
import type { PostgresStore, Role } from "@tracepatrol/store-postgres";
import { slug } from "./scopes";
import { type Io, Usage } from "./usage";

type Open = () => Promise<PostgresStore>;

/** `<scope>:read,write`, one grant per role: the same shape `token create` takes. */
export function grantsOf(raw: string): { scope: string; role: Role }[] {
  const [scope, roles = "", ...extra] = raw.split(":");
  const list = roles.split(",");
  // What was typed is never repeated: it may be a token pasted in the wrong place.
  if (extra.length || !list.every((role) => role === "read" || role === "write"))
    throw new Usage("a grant is <scope>:read, :write or :read,write");
  return list.map((role) => ({ scope: slug(scope), role: role as Role }));
}

export function grantCommand(argv: string[], io: Io, actor: string): (open: Open) => Promise<void> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: { principal: { type: "string" }, grant: { type: "string", multiple: true } },
  });
  const { principal, grant } = values;
  if (!principal || !grant?.length)
    throw new Usage("grant --principal <consumer>@<instance> --grant <scope>:read,write [--grant ...]");
  const grants = grant.flatMap(grantsOf);
  const scopes = [...new Set(grants.map((entry) => entry.scope))];
  return async (open) => {
    const store = await open();
    // What is missing is created; a scope that is there keeps what it has.
    for (const scope of scopes) await store.saveScope(scope, {}, actor);
    const previous = (await store.listCredentials()).filter(
      (credential) => credential.principal === principal && credential.revokedAt === null,
    );
    for (const credential of previous) await store.revokeCredential(credential.id, actor);
    const created = await store.createCredential({ principal, grants }, actor);
    io.note(`credential ${created.id} created for ${principal}; ${previous.length} revoked`);
    io.out(created.token);
  };
}
