/**
 * Gives what the work gives, or gives up when the signal fires: nothing waited for may hold a request forever.
 * Past the deadline nothing new is started.
 */
export async function within<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let give: () => void = () => {};
  const gaveUp = new Promise<never>((_, reject) => {
    give = () => reject(signal.reason);
    signal.addEventListener("abort", give, { once: true });
  });
  try {
    return await Promise.race([work(), gaveUp]);
  } finally {
    signal.removeEventListener("abort", give);
  }
}
