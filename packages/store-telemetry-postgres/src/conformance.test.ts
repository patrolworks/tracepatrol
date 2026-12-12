import { afterAll } from "bun:test";
import { describeTelemetryStore } from "@tracepatrol/telemetry-conformance";
import { testDatabase } from "../../../contract/database/testing";
import { connectPostgresTelemetry } from "./index";

let db: Awaited<ReturnType<typeof testDatabase>> | undefined;
afterAll(async () => {
  await db?.drop();
});

describeTelemetryStore(
  "postgres",
  async () => {
    db = await testDatabase();
    return connectPostgresTelemetry(db.url);
  },
  async () => {},
);
