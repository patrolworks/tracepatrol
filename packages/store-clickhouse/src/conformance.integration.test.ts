import { createClient } from "@clickhouse/client";
import { describeTelemetryStore } from "@tracepatrol/telemetry-conformance";
import { connectClickHouseTelemetry } from "./index";

const env = process.env;
const options = {
  url: env.TRACEPATROL_TEST_CLICKHOUSE_URL as string,
  username: env.TRACEPATROL_TEST_CLICKHOUSE_USER as string,
  password: env.TRACEPATROL_TEST_CLICKHOUSE_PASSWORD as string,
  database: "tracepatrol",
};
/** ClickHouse deletes on merge: the suite forces the merge it would do on its own. */
async function flush() {
  const client = createClient(options);
  try {
    for (const table of ["spans", "logs", "evaluations", "metric_points"])
      await client.command({ query: `OPTIMIZE TABLE ${table} FINAL` });
  } finally {
    await client.close();
  }
}

if (env.TRACEPATROL_TEST_CLICKHOUSE_URL)
  describeTelemetryStore(
    "clickhouse",
    async () => connectClickHouseTelemetry(options),
    async () => {},
    { flush },
  );
