/** The queue's state and its dead letters. Metadata only, never the content of a record. */
import type { Bus } from "@tracepatrol/bus";
import { type Io, Usage } from "./usage";

export function streamsCommand([verb, id, ...extra]: string[], io: Io): (bus: Bus) => Promise<void> {
  if (extra.length === 0) {
    if (verb === "status" && !id)
      return async (bus) => {
        for (const row of await bus.status()) io.out(JSON.stringify(row));
      };
    if (verb === "dead" && !id)
      return async (bus) => {
        for (const letter of await bus.deadLetters()) io.out(JSON.stringify(letter));
      };
    if (verb === "replay" && id)
      return async (bus) => {
        await bus.replay(id);
        io.note(`${id} sent again to who gave up on it`);
      };
  }
  throw new Usage("streams status | streams dead | streams replay <id>");
}
