/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { loadGatewayConfig, loadIngesterConfig, loadQueryConfig, profileOf } from "./index";

const NATS = {
  TRACEPATROL_NATS_URL: "nats://n:4222",
  TRACEPATROL_NATS_USER: "u",
  TRACEPATROL_NATS_PASSWORD: "p",
};
const CLICKHOUSE = {
  TRACEPATROL_CLICKHOUSE_URL: "http://h:8123",
  TRACEPATROL_CLICKHOUSE_USER: "u",
  TRACEPATROL_CLICKHOUSE_PASSWORD: "p",
};
const POSTGRES = { PATROL_TRACEPATROL_DATABASE_URL: "postgres://u:p@h/db" };
const SCALE = {
  TRACEPATROL_PROFILE: "scale",
  ...POSTGRES,
  ...NATS,
  ...CLICKHOUSE,
};

describe("config", () => {
  test("the standard profile is the default and needs only PostgreSQL", () => {
    expect(profileOf({})).toBe("standard");
    expect(loadGatewayConfig(POSTGRES)).toEqual({
      profile: "standard",
      retentionDays: 90,
      postgresUrl: "postgres://u:p@h/db",
      host: "127.0.0.1",
      port: 4318,
      maxBodyBytes: 4194304,
      retryAfterSeconds: 5,
    });
    const query = loadQueryConfig(POSTGRES);
    expect(query).not.toHaveProperty("clickhouse");
    const ingester = loadIngesterConfig(POSTGRES);
    expect(ingester).not.toHaveProperty("nats");
    expect(ingester).not.toHaveProperty("clickhouse");
  });

  test("the scale profile carries the queue and ClickHouse", () => {
    expect(loadGatewayConfig(SCALE)).toMatchObject({
      profile: "scale",
      nats: { url: "nats://n:4222", user: "u", password: "p" },
    });
    expect(loadIngesterConfig(SCALE)).toMatchObject({
      profile: "scale",
      clickhouse: { database: "tracepatrol", username: "u" },
      batch: { size: 500, waitMs: 1000 },
    });
    expect(loadQueryConfig(SCALE)).toMatchObject({
      profile: "scale",
      clickhouse: { url: "http://h:8123" },
    });
  });

  test("a missing or empty variable is named, and no value is repeated", () => {
    for (const name of ["PATROL_TRACEPATROL_DATABASE_URL", "PORT"]) {
      const env = { ...SCALE, [name]: "" };
      expect(() => loadGatewayConfig(env)).toThrow(name);
    }
    expect(() => loadQueryConfig({})).toThrow("PATROL_TRACEPATROL_DATABASE_URL");
    expect(() => loadQueryConfig({ PATROL_TRACEPATROL_DATABASE_URL: "   " })).toThrow(
      /PATROL_TRACEPATROL_DATABASE_URL/,
    );
    expect(() => loadGatewayConfig({ ...SCALE, PORT: "secret-value" })).toThrow(/^(?!.*secret-value)/s);
    expect(() => loadGatewayConfig({ ...POSTGRES, TRACEPATROL_PROFILE: "huge" })).toThrow("TRACEPATROL_PROFILE");
  });

  test("NATS variables under the standard profile are a configuration error", () => {
    expect(() => loadGatewayConfig({ ...POSTGRES, TRACEPATROL_NATS_URL: "nats://n:4222" })).toThrow(
      "TRACEPATROL_NATS_URL is set but TRACEPATROL_PROFILE is standard",
    );
    expect(() => loadQueryConfig({ ...POSTGRES, ...CLICKHOUSE })).toThrow("is set but TRACEPATROL_PROFILE is standard");
    expect(() => loadIngesterConfig({ ...POSTGRES, ...NATS })).toThrow(
      "TRACEPATROL_NATS_URL is set but TRACEPATROL_PROFILE is standard",
    );
  });

  test("scale profile requires NATS and ClickHouse variables", () => {
    expect(() => loadGatewayConfig({ TRACEPATROL_PROFILE: "scale", ...POSTGRES })).toThrow("TRACEPATROL_NATS_URL");
    expect(() => loadQueryConfig({ TRACEPATROL_PROFILE: "scale", ...POSTGRES })).toThrow("TRACEPATROL_CLICKHOUSE_URL");
    expect(() =>
      loadIngesterConfig({
        TRACEPATROL_PROFILE: "scale",
        ...POSTGRES,
        ...NATS,
        ...CLICKHOUSE,
        TRACEPATROL_CLICKHOUSE_PASSWORD: "",
      }),
    ).toThrow("TRACEPATROL_CLICKHOUSE_PASSWORD");
  });
});
