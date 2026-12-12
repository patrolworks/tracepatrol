/** Administration, done by local command only. Every action leaves an audit row, never a secret. */
import { createHash, randomBytes } from "node:crypto";
import { holdsSecret } from "@tracepatrol/kernel";
import type { SQL } from "bun";

export type Role = "read" | "write";
export type ScopeSettings = {
  name?: string;
};
export type NewCredential = {
  principal: string;
  grants: { scope: string; role: Role }[];
};

export const SHELL_CREDENTIAL_ID = "shell";
const SHELL_SECRET = /^[0-9a-f]{64}$/i;
const SHELL_PRINCIPAL = "patrol-shell";

export const hashSecret = (secret: string): string => createHash("sha256").update(secret).digest("hex");

const audit = (
  sql: SQL,
  actor: string,
  action: string,
  subject: string,
  detail: object,
) => sql`insert into audit_events (actor, action, subject, detail)
  values (${actor}, ${action}, ${subject}, ${JSON.stringify(detail)}::text::jsonb)`;

/** What is typed here is stored and sent on as it is, so a pasted secret is refused, not masked. */
function refuseSecrets(values: Record<string, string | null | undefined>) {
  for (const [name, value] of Object.entries(values))
    if (value && holdsSecret(value)) throw new Error(`${name} holds what looks like a secret`);
}

export function admin(sql: SQL) {
  return {
    /** What is left out keeps what the scope had; `null` clears it. */
    async saveScope(slug: string, settings: ScopeSettings, actor: string) {
      const { name } = settings;
      refuseSecrets({
        actor,
        slug,
        name,
      });
      await sql.begin(async (tx) => {
        await tx`insert into scopes (id, name) values (${slug}, ${name ?? slug})
          on conflict (id) do nothing`;
        if (name !== undefined) await tx`update scopes set name = ${name} where id = ${slug}`;
        await tx`update scopes set updated_at = now() where id = ${slug}`;
        await audit(tx, actor, "scope.save", slug, settings);
      });
    },

    /** The token is returned here and nowhere else: only its hash is kept. */
    async createCredential(
      { principal, grants }: NewCredential,
      actor: string,
    ): Promise<{ id: string; token: string }> {
      refuseSecrets({ actor, principal });
      for (const { scope } of grants) refuseSecrets({ scope });
      const id = `cred_${randomBytes(8).toString("hex")}`;
      const secret = randomBytes(32).toString("base64url");
      await sql.begin(async (tx) => {
        await tx`insert into credentials (id, principal, secret_sha256)
          values (${id}, ${principal}, ${hashSecret(secret)})`;
        for (const { scope, role } of grants) {
          const known = await tx`select 1 from scopes where id = ${scope}`;
          if (!known.length) throw new Error(`unknown scope: ${scope}`);
          await tx`insert into grants (credential_id, scope_id, role)
            values (${id}, ${scope}, ${role}) on conflict do nothing`;
        }
        await audit(tx, actor, "credential.create", id, { principal, grants });
      });
      return { id, token: `${id}.${secret}` };
    },

    /** Registers or rotates the read-only shell token hash under the fixed `shell` credential id. */
    async syncShellCredential(secret: string, actor = "deploy"): Promise<void> {
      if (!SHELL_SECRET.test(secret)) throw new Error("shell credential must be a 64-character hex token");
      refuseSecrets({ actor });
      await sql.begin(async (tx) => {
        await tx`insert into credentials (id, principal, secret_sha256, revoked_at)
          values (${SHELL_CREDENTIAL_ID}, ${SHELL_PRINCIPAL}, ${hashSecret(secret)}, null)
          on conflict (id) do update
          set principal = excluded.principal,
              secret_sha256 = excluded.secret_sha256,
              revoked_at = null`;
        await audit(tx, actor, "credential.sync", SHELL_CREDENTIAL_ID, {
          principal: SHELL_PRINCIPAL,
          role: "read",
        });
      });
    },

    async revokeCredential(id: string, actor: string) {
      refuseSecrets({ actor });
      await sql.begin(async (tx) => {
        const revoked = await tx`update credentials set revoked_at = now()
          where id = ${id} and revoked_at is null returning id`;
        if (!revoked.length) throw new Error("unknown credential");
        await audit(tx, actor, "credential.revoke", id, {});
      });
    },
  };
}
