/**
 * Independent consumers: telemetry into the telemetry store and memory into Postgres. The `scale` profile only.
 */
import { type ConsumerId, connectBus, type Delivery } from "@tracepatrol/bus";
import type { IngesterConfig } from "@tracepatrol/config";
import type { Failure, TelemetryStore } from "@tracepatrol/kernel";
import { openTelemetryStore } from "@tracepatrol/profile";
import { classifyClickHouse } from "@tracepatrol/store-clickhouse";
import { classifyPostgres, connectPostgres } from "@tracepatrol/store-postgres";
import { untilReady, writeBatch } from "./consumer";

const log = (line: object) => console.warn(JSON.stringify(line));

type Sink = {
  id: ConsumerId;
  ensure(): Promise<void>;
  write(items: Delivery[]): Promise<void>;
  classify(error: unknown): Failure;
};

export async function startIngester(
  config: IngesterConfig,
  override: {
    fatal?: (error: unknown) => void;
  } = {},
) {
  if (!config.nats || !config.clickhouse) throw new Error("the ingester runs only in the scale profile");
  const telemetry: TelemetryStore = openTelemetryStore({
    ...config,
    nats: config.nats,
    clickhouse: config.clickhouse,
  });
  const postgres = connectPostgres(config.postgresUrl);
  const bus = await connectBus(config.nats);
  const stopping = new AbortController();

  const sinks: Sink[] = [
    {
      id: "telemetry",
      ensure: async () => {
        await telemetry.migrate();
        // The writer asks ClickHouse for this profile's retention once it is up.
        await telemetry.retain(config.retentionDays);
      },
      write: (items) =>
        telemetry.insert(
          items.map(({ envelope: { acceptedAt, record } }) => ({
            acceptedAt,
            record,
          })),
        ),
      classify: classifyClickHouse,
    },
    {
      id: "memory",
      ensure: async () => {
        await postgres.migrate();
      },
      write: (items) =>
        postgres.saveMemory(
          items.flatMap(({ envelope: { acceptedAt, record } }) =>
            record.kind === "memory" ? [{ acceptedAt, memory: record.memory }] : [],
          ),
        ),
      classify: classifyPostgres,
    },
  ];

  const fatal = override.fatal ?? (() => process.exit(1));
  // A store that is down at start holds only its own consumer.
  const prepared: Promise<void>[] = [];
  const running = sinks.map(async (sink) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    prepared.push(promise);
    if (!(await untilReady(sink.ensure, stopping.signal, log))) return;
    resolve();
    await bus.consume(
      sink.id,
      config.batch,
      (batch) => writeBatch(batch, sink.write, sink.classify, log),
      stopping.signal,
    );
  });
  for (const sink of running)
    sink.catch((error) => {
      log({ event: "ingester.cannot_run", reason: (error as Error).message });
      fatal(error);
    });

  return {
    /** Every store has its schema and its consumer is reading. */
    ready: Promise.all(prepared).then(() => {}),
    /** Finishes the batch in hand, then closes. */
    async stop() {
      stopping.abort();
      await Promise.allSettled(running);
      await bus.close();
      await telemetry.close();
      await postgres.close();
    },
  };
}
