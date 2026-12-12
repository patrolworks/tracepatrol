/** A request body as it arrives, so that both its size and the time spent on it are bounded. */
import { within } from "./deadline";

export class BodyTooLarge extends Error {
  override name = "BodyTooLarge";
}

export async function received(request: Request, max: number, signal: AbortSignal): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  try {
    if (Number(request.headers.get("content-length") ?? 0) > max) throw new BodyTooLarge();
    if (!reader) return new Uint8Array();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await within(signal, () => reader.read());
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new BodyTooLarge();
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      all.set(chunk, at);
      at += chunk.byteLength;
    }
    return all;
  } catch (error) {
    // Not waited for: letting go must not hang either.
    reader?.cancel().catch(() => {});
    throw error;
  }
}
