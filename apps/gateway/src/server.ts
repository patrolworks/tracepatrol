import type { GatewayConfig } from "@tracepatrol/config";
import { expectedConsumers, openSink, openTelemetryStore } from "@tracepatrol/profile";
import { connectPostgres } from "@tracepatrol/store-postgres";
import { createGateway } from "./handler";

/** The gateway is the only writer of the standard profile, so it also drops what expired. */
const RETAIN_EVERY_MS = 6 * 60 * 60 * 1000;

/** The schema and the consumers exist before the first request is accepted. */
export async function startGateway(config: GatewayConfig) {
  const postgres = connectPostgres(config.postgresUrl);
  await postgres.migrate();
  // Only the standard profile writes here: in `scale` the sink publishes to the queue.
  const store = config.profile === "standard" ? openTelemetryStore(config) : null;
  let retention: ReturnType<typeof setInterval> | null = null;
  if (store) {
    await store.migrate();
    await store.retain(config.retentionDays);
    retention = setInterval(() => {
      store.retain(config.retentionDays).catch((error: unknown) =>
        console.warn(
          JSON.stringify({
            event: "gateway.retention_failed",
            error: (error as Error).name,
          }),
        ),
      );
    }, RETAIN_EVERY_MS);
  }
  const sink = await openSink(config, store, postgres);
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: config.maxBodyBytes,
    fetch: createGateway({
      authenticate: postgres.authenticate,
      sink,
      consumers: expectedConsumers(config.profile),
      ping: postgres.ping,
      maxBodyBytes: config.maxBodyBytes,
      retryAfterSeconds: config.retryAfterSeconds,
      // Longer than the database's own limit, so its error arrives first.
      deadlineMs: 10_000,
      maxPublishBytes: 64 * 1024 * 1024,
      clock: () => performance.now(),
      now: () => new Date(),
    }),
  });
  return {
    url: `http://${server.hostname}:${server.port}`,
    async stop() {
      if (retention) clearInterval(retention);
      await server.stop();
      await sink.close();
      await store?.close();
      await postgres.close();
    },
  };
}
