/** What happens to a message whose delivery failed. */
import type { Failure } from "@tracepatrol/kernel";

export type Outcome = { kind: "retry"; delaySeconds: number } | { kind: "dead" };

const MAX_DELAY_SECONDS = 300;
const UNKNOWN_ATTEMPTS = 10;

export function decide(failure: Failure, attempt: number): Outcome {
  if (failure === "permanent" || (failure === "unknown" && attempt >= UNKNOWN_ATTEMPTS)) return { kind: "dead" };
  return {
    kind: "retry",
    delaySeconds: Math.min(MAX_DELAY_SECONDS, 2 ** Math.min(attempt - 1, 9)),
  };
}
