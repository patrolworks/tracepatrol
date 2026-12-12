/**
 * The `standard` path end to end: OTLP into the store through the direct sink, then read back by the same store.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Envelope, TelemetryStore } from "@tracepatrol/kernel";
import { decode, readBody } from "@tracepatrol/otlp";
import { connectPostgresTelemetry } from "@tracepatrol/store-telemetry-postgres";
import { testDatabase } from "../../../contract/database/testing";
import { directSink } from "./direct";

const request = (scope: string, session: string) => ({
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: "service.namespace", value: { stringValue: scope } },
          { key: "service.name", value: { stringValue: "patrol" } },
        ],
      },
      scopeSpans: [
        {
          spans: [
            {
              traceId: "0af7651916cd43dd8448eb211c80319c",
              spanId: "b7ad6b7169203331",
              name: "invoke_agent",
              startTimeUnixNano: "1795836000000000000",
              endTimeUnixNano: "1795836001000000000",
              attributes: [
                {
                  key: "gen_ai.conversation.id",
                  value: { stringValue: session },
                },
                {
                  key: "gen_ai.operation.name",
                  value: { stringValue: "invoke_agent" },
                },
              ],
            },
          ],
        },
      ],
    },
  ],
});

describe("the direct sink with PostgreSQL", () => {
  const scope = `profile-${crypto.randomUUID().slice(0, 8)}`;
  const session = `${scope}/1`;
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let store: TelemetryStore;
  beforeAll(async () => {
    db = await testDatabase();
    store = connectPostgresTelemetry(db.url);
  });
  afterAll(async () => {
    await store?.close();
    await db?.drop();
  });

  test("an OTLP batch reaches PostgreSQL and reads back through the store", async () => {
    await store.migrate();
    const bytes = new TextEncoder().encode(JSON.stringify(request(scope, session)));
    const decoded = decode("traces", readBody("traces", bytes, "application/json"), {
      scopeFor: () => scope,
      now: new Date("2026-11-28T12:00:00Z"),
    });
    expect(decoded.rejected).toBe(0);
    const envelopes: Envelope[] = decoded.records.map((record) => ({
      acceptedAt: new Date("2026-11-28T12:00:00Z"),
      record,
    }));
    const sink = directSink({ telemetry: store, memory: async () => {} });
    await sink.accept(envelopes);

    const page = await store.listSessions({ scope, limit: 10 });
    expect(page.sessions.map((row) => row.sessionId)).toEqual([session]);
    const read = await store.getSession({
      scope,
      sessionId: session,
      limit: 10,
    });
    expect(read.spans.map((span) => span.name)).toEqual(["invoke_agent"]);
  });
});
