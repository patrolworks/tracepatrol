import type { QueryConfig } from "@tracepatrol/config";
import { openTelemetryStore } from "@tracepatrol/profile";
import { connectPostgres } from "@tracepatrol/store-postgres";
import { DEADLINES } from "./deadlines";
import { createQuery } from "./handler";

export async function startQuery(config: QueryConfig) {
  const postgres = connectPostgres(config.postgresUrl);
  const store = openTelemetryStore(config);
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: DEADLINES.idleSeconds,
    fetch: createQuery({
      authenticate: postgres.authenticate,
      listScopes: postgres.listScopes,
      recallDocuments: postgres.recallDocuments,
      listMemories: postgres.listMemories,
      reader: store,
      async ping() {
        const [database, telemetry] = await Promise.all([postgres.ping(), store.ping().catch(() => false)]);
        return { postgres: database, telemetry };
      },
      deadlineMs: DEADLINES.requestMs,
      now: () => new Date(),
    }),
  });
  return {
    url: `http://${server.hostname}:${server.port}`,
    async stop() {
      await server.stop();
      await store.close();
      await postgres.close();
    },
  };
}
