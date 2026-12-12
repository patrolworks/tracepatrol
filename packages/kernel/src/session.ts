/** `gen_ai.conversation.id`, then `session.id`, then the trace: decided without any history. */
export function sessionOf(attributes: Record<string, unknown>, traceId: string | null): string | null {
  for (const key of ["gen_ai.conversation.id", "session.id"]) {
    const value = attributes[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return traceId;
}
