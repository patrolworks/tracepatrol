import { expect, test } from "bun:test";
import { DEFAULT_SETTINGS, parseSettings } from "./settings";

test("the standard profile needs no stores and keeps the defaults", () => {
  expect(parseSettings({ tracepatrol: {} })).toEqual(DEFAULT_SETTINGS);
  expect(DEFAULT_SETTINGS.gateway).toEqual({
    host: "127.0.0.1",
    port: 4318,
    max_body_bytes: 4 * 1024 * 1024,
    retry_after_seconds: 5,
  });
  expect(DEFAULT_SETTINGS.retention_days).toBe(90);
});

const store = { url: "http://nats:4222", user: "tracepatrol" };

test("the scale profile needs both stores, and a standard file refuses them", () => {
  const stores = { nats: store, clickhouse: { ...store, database: "tracepatrol" } };
  expect(parseSettings({ tracepatrol: { profile: "scale", stores } }).stores?.nats.user).toBe("tracepatrol");
  expect(() => parseSettings({ tracepatrol: { profile: "scale" } })).toThrow("profile scale needs stores");
  expect(() => parseSettings({ tracepatrol: { stores } })).toThrow("profile is standard");
});

test("an unknown key anywhere is an error, and so is a bad value", () => {
  const bad = [
    { tracepatrol: { profile: "standard", profiles: "scale" } },
    { tracepatrol: { gateway: { port: 4318, retries: 2 } } },
    { tracepatrol: { query: { port: 70000 } } },
    { tracepatrol: { profile: "turbo" } },
    { tracepatrol: { retention_days: 0 } },
    { other: {} },
  ];
  for (const raw of bad) expect(() => parseSettings(raw)).toThrow(/tracepatrol\.yaml/);
});

test("a refused key is named by its whole path, a key the schema does not know included", () => {
  // A key the schema does not know is the one a person most needs named: zod reports the object, not the key.
  expect(() => parseSettings({ tracepatrol: { profile: "standard", colours: true } })).toThrow("tracepatrol.colours");
  expect(() => parseSettings({ tracepatrol: { gateway: { port: 4318, retries: 2 } } })).toThrow(
    "tracepatrol.gateway.retries",
  );
  expect(() => parseSettings({ tracepatrol: { profile: 1 } })).toThrow("tracepatrol.profile");
  // Every path once, in the order the schema found them.
  expect(() => parseSettings({ tracepatrol: { colours: true, shape: true } })).toThrow(
    "tracepatrol.colours, tracepatrol.shape",
  );
  // No path is ever repeated with the module prefix twice.
  expect(() => parseSettings({ tracepatrol: { profile: 1 } })).not.toThrow("tracepatrol.tracepatrol");
});
