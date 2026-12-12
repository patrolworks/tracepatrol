/** The environment of each process, validated. Messages name variables, never values. */
import type { Profile } from "@tracepatrol/kernel";
import { z } from "zod";

const required = z.string().trim().min(1);
const whole = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

/** The store variables of the `scale` profile. The `standard` profile refuses them. */
const STORE_VARIABLES = [
  "TRACEPATROL_NATS_URL",
  "TRACEPATROL_NATS_USER",
  "TRACEPATROL_NATS_PASSWORD",
  "TRACEPATROL_CLICKHOUSE_URL",
  "TRACEPATROL_CLICKHOUSE_USER",
  "TRACEPATROL_CLICKHOUSE_PASSWORD",
] as const;

const STORES = z.object({
  TRACEPATROL_NATS_URL: z.string().optional(),
  TRACEPATROL_NATS_USER: z.string().optional(),
  TRACEPATROL_NATS_PASSWORD: z.string().optional(),
  TRACEPATROL_CLICKHOUSE_URL: z.string().optional(),
  TRACEPATROL_CLICKHOUSE_USER: z.string().optional(),
  TRACEPATROL_CLICKHOUSE_PASSWORD: z.string().optional(),
  TRACEPATROL_CLICKHOUSE_DATABASE: z.string().default("tracepatrol"),
});

const BASE = {
  TRACEPATROL_PROFILE: z.enum(["standard", "scale"]).default("standard"),
  TRACEPATROL_RETENTION_DAYS: z.coerce.number().int().min(1).default(90),
  PATROL_TRACEPATROL_DATABASE_URL: required,
};

const GATEWAY = z.object({
  ...BASE,
  ...STORES.shape,
  HOST: z.string().default("127.0.0.1"),
  PORT: whole(4318, 1, 65535),
  TRACEPATROL_MAX_BODY_BYTES: whole(4 * 1024 * 1024, 1024, 64 * 1024 * 1024),
  TRACEPATROL_RETRY_AFTER_SECONDS: whole(5, 1, 3600),
});
const INGESTER = z.object({
  ...BASE,
  ...STORES.shape,
  TRACEPATROL_BATCH_SIZE: whole(500, 1, 10_000),
  TRACEPATROL_BATCH_WAIT_MS: whole(1000, 1000, 60_000),
});

const QUERY = z.object({
  ...BASE,
  ...STORES.shape,
  /** The API address comes from the installation: the deploy or the stack writes exactly these two. */
  PATROL_TRACEPATROL_HOST: z.string().default("127.0.0.1"),
  PATROL_TRACEPATROL_PORT: whole(3202, 1, 65535),
});

type Env = Record<string, string | undefined>;

function parse<T>(schema: z.ZodType<T>, env: Env): T {
  const result = schema.safeParse(env);
  if (result.success) return result.data;
  const names = [...new Set(result.error.issues.map((i) => i.path.join(".")))];
  throw new Error(`missing or invalid environment: ${names.join(", ")}`);
}

/**
 * `standard` is the default. A store variable set there is an error: nobody should think the queue or ClickHouse is
 * being used when it is not.
 */
export function profileOf(env: Env = process.env): Profile {
  const raw = (env.TRACEPATROL_PROFILE ?? "").trim() || "standard";
  if (raw !== "standard" && raw !== "scale") throw new Error("missing or invalid environment: TRACEPATROL_PROFILE");
  if (raw === "standard")
    for (const name of STORE_VARIABLES)
      if ((env[name] ?? "").trim()) throw new Error(`${name} is set but TRACEPATROL_PROFILE is standard`);
  return raw;
}

function need(e: z.infer<typeof STORES>, names: readonly string[]) {
  for (const name of names)
    if (!(e as Record<string, unknown>)[name]) throw new Error(`missing or invalid environment: ${name}`);
}

const nats = (e: z.infer<typeof STORES>) => {
  need(e, ["TRACEPATROL_NATS_URL", "TRACEPATROL_NATS_USER", "TRACEPATROL_NATS_PASSWORD"]);
  return {
    url: e.TRACEPATROL_NATS_URL as string,
    user: e.TRACEPATROL_NATS_USER as string,
    password: e.TRACEPATROL_NATS_PASSWORD as string,
  };
};

const clickhouse = (e: z.infer<typeof STORES>) => {
  need(e, ["TRACEPATROL_CLICKHOUSE_URL", "TRACEPATROL_CLICKHOUSE_USER", "TRACEPATROL_CLICKHOUSE_PASSWORD"]);
  return {
    url: e.TRACEPATROL_CLICKHOUSE_URL as string,
    username: e.TRACEPATROL_CLICKHOUSE_USER as string,
    password: e.TRACEPATROL_CLICKHOUSE_PASSWORD as string,
    database: e.TRACEPATROL_CLICKHOUSE_DATABASE,
  };
};

export function loadGatewayConfig(env: Env = process.env) {
  const profile = profileOf(env);
  const e = parse(GATEWAY, env);
  return {
    profile,
    retentionDays: e.TRACEPATROL_RETENTION_DAYS,
    postgresUrl: e.PATROL_TRACEPATROL_DATABASE_URL,
    ...(profile === "scale" ? { nats: nats(e) } : {}),
    host: e.HOST,
    port: e.PORT,
    maxBodyBytes: e.TRACEPATROL_MAX_BODY_BYTES,
    retryAfterSeconds: e.TRACEPATROL_RETRY_AFTER_SECONDS,
  };
}

export function loadIngesterConfig(env: Env = process.env) {
  const profile = profileOf(env);
  const e = parse(INGESTER, env);
  return {
    profile,
    retentionDays: e.TRACEPATROL_RETENTION_DAYS,
    postgresUrl: e.PATROL_TRACEPATROL_DATABASE_URL,
    ...(profile === "scale" ? { nats: nats(e), clickhouse: clickhouse(e) } : {}),
    batch: {
      size: e.TRACEPATROL_BATCH_SIZE,
      waitMs: e.TRACEPATROL_BATCH_WAIT_MS,
    },
  };
}

export function loadQueryConfig(env: Env = process.env) {
  const profile = profileOf(env);
  const e = parse(QUERY, env);
  return {
    profile,
    postgresUrl: e.PATROL_TRACEPATROL_DATABASE_URL,
    ...(profile === "scale" ? { clickhouse: clickhouse(e) } : {}),
    host: e.PATROL_TRACEPATROL_HOST,
    port: e.PATROL_TRACEPATROL_PORT,
  };
}

/** Which profile the installation runs, for the commands that have nothing in one of them. */
export function loadAdminProfile(env: Env = process.env): Profile {
  return profileOf(env);
}

/** Each command of administration asks only for what it uses. */
export function loadAdminPostgres(env: Env = process.env) {
  return parse(z.object({ PATROL_TRACEPATROL_DATABASE_URL: required }), env).PATROL_TRACEPATROL_DATABASE_URL;
}

export function loadAdminNats(env: Env = process.env) {
  const e = parse(
    z.object({
      TRACEPATROL_NATS_URL: required,
      TRACEPATROL_NATS_USER: required,
      TRACEPATROL_NATS_PASSWORD: required,
    }),
    env,
  );
  return {
    url: e.TRACEPATROL_NATS_URL,
    user: e.TRACEPATROL_NATS_USER,
    password: e.TRACEPATROL_NATS_PASSWORD,
  };
}

export type GatewayConfig = ReturnType<typeof loadGatewayConfig>;
export type IngesterConfig = ReturnType<typeof loadIngesterConfig>;
export type QueryConfig = ReturnType<typeof loadQueryConfig>;

export {
  DEFAULT_SETTINGS,
  loadSettings,
  parseSettings,
  type TracepatrolSettings,
  type TracepatrolStores,
} from "./settings";
export type { Profile };
