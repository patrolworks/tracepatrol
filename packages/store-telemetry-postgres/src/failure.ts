import type { Failure } from "@tracepatrol/kernel";

const UNREACHABLE =
  /ECONN|ETIMEDOUT|ENOTFOUND|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ConnectionRefused|FailedToOpenSocket|ERR_POSTGRES_(CONNECTION|IDLE_TIMEOUT|LIFETIME_TIMEOUT)/i;
export function classifyPostgresTelemetry(error: unknown): Failure {
  if (!(error instanceof Error)) return "unknown";
  const { code, errno } = error as { code?: unknown; errno?: unknown };
  const state = typeof errno === "string" ? errno : "";
  if (/^[0-9A-Z]{5}$/.test(state)) {
    if (/^(08|53|57|40|28|3D)|^55P03$|^42(P01|703|501)$/.test(state)) return "transient";
    if (/^(22|23)/.test(state)) return "permanent";
  }
  return typeof code === "string" && UNREACHABLE.test(code) ? "transient" : "unknown";
}
