import type { Recalled } from "@tracepatrol/kernel";

/** Keep the incoming order, skipping documents that exceed the remaining UTF-8 byte budget. */
export function budget(items: Recalled[], maxTokens: number): Recalled[] {
  let remaining = maxTokens * 4;
  return items.filter((item) => {
    const bytes = Buffer.byteLength(item.text);
    if (bytes > remaining) return false;
    remaining -= bytes;
    return true;
  });
}
