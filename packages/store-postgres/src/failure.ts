import type { Failure } from "@tracepatrol/kernel";

const UNREACHABLE =
  /ECONN|ETIMEDOUT|ENOTFOUND|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ConnectionRefused|FailedToOpenSocket|ERR_POSTGRES_(CONNECTION|IDLE_TIMEOUT|LIFETIME_TIMEOUT)/i;
/**
 * SQLSTATE classes that pass with time or with an operator's fix: connection, resources, shutdown, a rolled back
 * transaction, credentials, a missing database or a schema not applied yet.
 */
const SQL_WAIT = /^(08|53|57|40|28|3D)|^55P03$|^42(P01|703|501)$/;
/** Data exceptions and constraint violations: the record itself is what the database refuses. */
const SQL_REFUSED = /^(22|23)/;

export function classifyPostgres(error: unknown): Failure {
  if (!(error instanceof Error)) return "unknown";
  const { code, errno } = error as { code?: unknown; errno?: unknown };
  // Bun puts the SQLSTATE of a server error in `errno`.
  const state = typeof errno === "string" ? errno : "";
  if (/^[0-9A-Z]{5}$/.test(state)) {
    if (SQL_WAIT.test(state)) return "transient";
    if (SQL_REFUSED.test(state)) return "permanent";
  }
  return typeof code === "string" && UNREACHABLE.test(code) ? "transient" : "unknown";
}
