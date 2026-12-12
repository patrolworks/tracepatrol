/** One call of an operation: check the input, the caller's right to every scope, and run it within the request's deadline. */
import { BodyTooLarge, QueryError, within } from "@tracepatrol/kernel";
import { type Caller, InvalidCursorError } from "@tracepatrol/store-postgres";
import { z } from "zod";
import type { Operation } from "./operations";

export class Refusal extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 413 | 500 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const unavailable = () => new Refusal(503, "SERVICE_UNAVAILABLE", "storage unavailable; retry later");

export const invalid = (message: string) => new Refusal(400, "INVALID_REQUEST", message);

/** What is said to the caller: never the words of a database. */
export function refusalOf(error: unknown): Refusal {
  if (error instanceof Refusal) return error;
  if (error instanceof BodyTooLarge) return new Refusal(413, "PAYLOAD_TOO_LARGE", "the request is too large");
  if (error instanceof z.ZodError)
    return invalid(error.issues.map((i) => [i.path.join("."), i.message].filter(Boolean).join(": ")).join("; "));
  if (error instanceof QueryError || error instanceof InvalidCursorError) return invalid(error.message);
  console.warn(
    JSON.stringify({
      event: "query.failed",
      error: (error as Error).name,
      code: (error as { code?: unknown }).code,
    }),
  );
  return unavailable();
}

export async function call(
  operation: Operation,
  raw: unknown,
  caller: Caller,
  deadline: AbortSignal,
): Promise<unknown> {
  const input = operation.input.parse(raw) as never;
  // Every scope, or nothing.
  for (const scope of operation.scopes(input))
    if (!caller.roles.get(scope)?.has("read")) throw new Refusal(403, "FORBIDDEN", "this token cannot read that scope");
  const result = await within(deadline, () => operation.run(input, caller));
  // One form for both adapters: dates become text here, and only what is declared stays.
  const answer = operation.output.safeParse(JSON.parse(JSON.stringify(result)));
  if (answer.success) return answer.data;
  // Where it differs, never what it holds.
  console.warn(
    JSON.stringify({
      event: "query.unexpected_answer",
      operation: operation.name,
      fields: answer.error.issues.slice(0, 5).map((i) => i.path.join(".")),
    }),
  );
  throw new Refusal(500, "INTERNAL", "the answer could not be formed");
}
