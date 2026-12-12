import type { Failure } from "@tracepatrol/kernel";

/** ClickHouse error codes that say the value itself cannot be stored. */
const REFUSED = new Set([6, 26, 27, 38, 41, 53, 69, 70, 72, 117, 131, 321, 407, 469]);
/** Those that pass with time or with an operator's fix: schema, access, resources, network. */
const WAIT = new Set([16, 60, 81, 159, 164, 192, 193, 194, 202, 209, 210, 241, 242, 243, 252, 497, 516]);
const UNREACHABLE =
  /ECONN|ETIMEDOUT|ENOTFOUND|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ConnectionRefused|FailedToOpenSocket/i;
const TIMED_OUT = /timeout|fetch failed|unable to connect|socket hang up/i;

export function classifyClickHouse(error: unknown): Failure {
  if (!(error instanceof Error)) return "unknown";
  const code = String((error as { code?: unknown }).code ?? "");
  if (/^\d+$/.test(code)) {
    if (REFUSED.has(Number(code))) return "permanent";
    return WAIT.has(Number(code)) ? "transient" : "unknown";
  }
  return UNREACHABLE.test(code) || TIMED_OUT.test(error.message) ? "transient" : "unknown";
}
