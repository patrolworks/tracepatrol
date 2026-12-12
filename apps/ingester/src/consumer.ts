/** Writes a batch and confirms it, without letting one refused record hold the others back. */
import { type Delivery, decide } from "@tracepatrol/bus";
import { type Failure, MigrationError } from "@tracepatrol/kernel";

type Log = (line: object) => void;

/** A label for the log and the dead letter. Never the error's message: it may quote the record. */
function reasonOf(error: unknown): string {
  const { errno, code, name } = (error ?? {}) as Record<string, unknown>;
  return String((typeof errno === "string" && errno) || code || name || "unknown");
}

export async function writeBatch(
  batch: Delivery[],
  write: (items: Delivery[]) => Promise<void>,
  classify: (error: unknown) => Failure,
  log: Log,
): Promise<void> {
  if (!batch.length) return;
  const attempt = async (items: Delivery[]): Promise<unknown> => {
    try {
      await write(items);
      return null;
    } catch (error) {
      return error ?? new Error("write failed");
    }
  };
  /**
   * What cannot be confirmed, retried or set aside stays pending and comes again; the rest of the batch goes on.
   * Kept outside the write's `try`: a failure of the queue is not the record's fault.
   */
  const settle = async (action: () => unknown) => {
    try {
      await action();
    } catch (error) {
      log({ event: "ingester.delivery_failed", reason: reasonOf(error) });
    }
  };
  const confirm = async (items: Delivery[]) => {
    await Promise.all(items.map((item) => settle(() => item.ack())));
  };
  const later = (delivery: Delivery, failure: Failure) => {
    const outcome = decide(failure, delivery.attempt);
    return outcome.kind === "retry" ? settle(() => delivery.retry(outcome.delaySeconds)) : null;
  };
  const failed = (error: unknown, size: number) =>
    log({
      event: "ingester.write_failed",
      failure: classify(error),
      reason: reasonOf(error),
      records: size,
    });

  const error = await attempt(batch);
  if (!error) return confirm(batch);
  failed(error, batch.length);
  // The store is away: every record would fail the same way.
  if (classify(error) === "transient") {
    for (const delivery of batch) await later(delivery, "transient");
    return;
  }

  for (const delivery of batch) {
    const alone = await attempt([delivery]);
    if (!alone) {
      await confirm([delivery]);
      continue;
    }
    const waiting = later(delivery, classify(alone));
    if (waiting) await waiting;
    else {
      failed(alone, 1);
      await settle(() => delivery.dead(reasonOf(alone)));
    }
  }
}

/**
 * Runs `ensure` until it succeeds: true. False once told to stop. A migration that cannot be applied is thrown:
 * waiting does not change the files.
 */
export async function untilReady(
  ensure: () => Promise<void>,
  signal: AbortSignal,
  log: Log,
  pauseMs = 2000,
): Promise<boolean> {
  while (!signal.aborted) {
    try {
      await ensure();
      return true;
    } catch (error) {
      if (error instanceof MigrationError) throw error;
      log({ event: "ingester.store_not_ready", reason: reasonOf(error) });
      await Bun.sleep(pauseMs);
    }
  }
  return false;
}
