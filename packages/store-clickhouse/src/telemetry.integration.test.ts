import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TelemetryStore } from "@tracepatrol/kernel";
import { span } from "@tracepatrol/telemetry-conformance/records";
import { connectClickHouseTelemetry } from "./index";

const env = process.env;
describe.skipIf(!env.TRACEPATROL_TEST_CLICKHOUSE_URL)("ClickHouse telemetry port", () => {
  let store: TelemetryStore;
  beforeAll(async () => {
    store = connectClickHouseTelemetry({
      url: env.TRACEPATROL_TEST_CLICKHOUSE_URL as string,
      username: env.TRACEPATROL_TEST_CLICKHOUSE_USER as string,
      password: env.TRACEPATROL_TEST_CLICKHOUSE_PASSWORD as string,
      database: "tracepatrol",
    });
    await store.migrate();
  });
  afterAll(async () => {
    await store?.close();
  });
  test("the telemetry store combines writes and reads", async () => {
    expect(await store.ping()).toBe(true);
    expect(await store.retain(90)).toBe(0);
    const scope = `port-${crypto.randomUUID().slice(0, 8)}`;
    await store.insert([{ acceptedAt: new Date(), record: { kind: "span", span: span(scope) } }]);
    const page = await store.listSessions({ scope, limit: 10 });
    expect(page.sessions).toHaveLength(1);
    expect(page.nextCursor).toBeNull();
    expect(await store.listSessions({ scope: `${scope}-other`, limit: 10 })).toEqual({
      sessions: [],
      nextCursor: null,
    });
  });
});
