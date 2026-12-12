import { timingSafeEqual } from "node:crypto";
import type { SQL } from "bun";
import { hashSecret, type Role, SHELL_CREDENTIAL_ID } from "./admin";

export type Caller = {
  credentialId: string;
  principal: string;
  roles: ReadonlyMap<string, ReadonlySet<Role>>;
};

const BEARER = /^Bearer\s+([a-z0-9][a-z0-9_-]{1,63})\.([^\s]{16,})$/i;
const SHELL_BEARER = /^Bearer\s+([0-9a-f]{64})$/i;

type Grant = {
  principal: string;
  secret_sha256: string;
  scope: string | null;
  role: Role | null;
};

type ShellCredentialRow = {
  principal: string;
  secret_sha256: string;
};

const matchesHash = (secret: string, expectedSha256: string): boolean => {
  const actual = Buffer.from(hashSecret(secret));
  const expected = Buffer.from(expectedSha256);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

export function access(sql: SQL) {
  return {
    /** Null for a header that gives no access. A database that cannot answer throws: that is not "no". */
    async authenticate(authorization: string | null): Promise<Caller | null> {
      const header = authorization?.trim() ?? "";
      const parsed = BEARER.exec(header);
      if (parsed) {
        const [, id = "", secret = ""] = parsed;
        if (id.toLowerCase() === SHELL_CREDENTIAL_ID) return null;
        const rows: Grant[] = await sql`
          select c.principal, c.secret_sha256, g.scope_id as scope, g.role
          from credentials c left join grants g on g.credential_id = c.id
          where c.id = ${id} and c.revoked_at is null`;
        const [first] = rows;
        if (!first || !matchesHash(secret, first.secret_sha256)) return null;
        const roles = new Map<string, Set<Role>>();
        for (const { scope, role } of rows)
          if (scope && role) roles.set(scope, (roles.get(scope) ?? new Set()).add(role));
        return { credentialId: id, principal: first.principal, roles };
      }

      const shellParsed = SHELL_BEARER.exec(header);
      if (!shellParsed) return null;
      const secret = shellParsed[1] ?? "";
      const rows: ShellCredentialRow[] = await sql`
        select principal, secret_sha256
        from credentials
        where id = ${SHELL_CREDENTIAL_ID} and revoked_at is null`;
      const [first] = rows;
      if (!first || !matchesHash(secret, first.secret_sha256)) return null;
      // The shell token grants read-only access across all configured scopes without listing each scope at install time.
      const scopes: { id: string }[] = await sql`select id from scopes`;
      const roles = new Map<string, Set<Role>>();
      for (const { id: scope } of scopes) roles.set(scope, new Set<Role>(["read"]));
      return { credentialId: SHELL_CREDENTIAL_ID, principal: first.principal, roles };
    },
  };
}
