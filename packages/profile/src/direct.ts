/**
 * The `standard` profile: the gateway's own request writes the records. Memory and telemetry go to their own store,
 * and a record the store refuses is counted while the rest of the batch is stored.
 */
import {
  type ConsumerStatus,
  Refused,
  type TelemetryRow,
  type TelemetrySink,
  type TelemetryStore,
} from "@tracepatrol/kernel";
import type { AcceptedMemory } from "@tracepatrol/store-postgres";
import { classifyPostgresTelemetry } from "@tracepatrol/store-telemetry-postgres";

export type DirectSinkOptions = {
  telemetry: TelemetryStore;
  memory: (items: readonly AcceptedMemory[]) => Promise<void>;
};

/** Writes the rows, isolating a record the database refuses for good. Returns how many were refused. */
async function writeRows(store: TelemetryStore, rows: readonly TelemetryRow[]): Promise<number> {
  try {
    await store.insert(rows);
    return 0;
  } catch (error) {
    // Only a refusal that is certain drops a record. Anything else, an unrecognised failure included, may be passing:
    // the batch is rejected and the exporter tries again, so no record is lost on a guess.
    if (classifyPostgresTelemetry(error) !== "permanent") throw error;
  }
  let refused = 0;
  for (const row of rows) {
    try {
      await store.insert([row]);
    } catch (error) {
      if (classifyPostgresTelemetry(error) !== "permanent") throw error;
      refused++;
    }
  }
  return refused;
}

export function directSink({ telemetry, memory }: DirectSinkOptions): TelemetrySink {
  return {
    async accept(envelopes) {
      const rows: TelemetryRow[] = [];
      const memories: AcceptedMemory[] = [];
      for (const { acceptedAt, record } of envelopes) {
        if (record.kind === "memory") memories.push({ acceptedAt, memory: record.memory });
        else rows.push({ acceptedAt, record });
      }
      const [, refused] = await Promise.all([
        memories.length ? memory(memories) : Promise.resolve(),
        rows.length ? writeRows(telemetry, rows) : Promise.resolve(0),
      ]);
      if (refused) throw new Refused(refused);
    },
    /** There is no queue in this profile. */
    async status(): Promise<ConsumerStatus[]> {
      return [];
    },
    ping: () => telemetry.ping(),
    /** The gateway owns the store and closes it. */
    async close() {},
  };
}
