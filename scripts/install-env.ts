/**
 * The installation's two private sources: `tracepatrol.yaml` (what it decides, validated closed in
 * `@tracepatrol/config`) and `tracepatrol-secrets.env` (passwords and the database URL, `PATROL_TRACEPATROL_<NOME>`).
 * Nothing here goes into an argument, a log or the repository.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeKind } from "../contract/runtime/index.ts";
import { DEFAULT_SETTINGS, loadSettings, type TracepatrolSettings } from "../packages/config/src/settings";
import { POSTGRES_CONTAINER, POSTGRES_PORT, type Profile } from "./stack";

export type Secrets = { nats: string; clickhouse: string };

const USER = "tracepatrol";
export const CONFIG_FILE = "tracepatrol.yaml";
export const SECRETS_ENV_FILE = "tracepatrol-secrets.env";
const DATABASE_VAR = "PATROL_TRACEPATROL_DATABASE_URL";
const SHELL_TOKEN_VAR = "PATROL_TRACEPATROL_SHELL_TOKEN";
const NATS_VAR = "PATROL_TRACEPATROL_NATS_PASSWORD";
const CLICKHOUSE_VAR = "PATROL_TRACEPATROL_CLICKHOUSE_PASSWORD";

export function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  // The mode above only applies to a new file.
  chmodSync(path, 0o600);
}

export function prepare(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function entries(path: string): Map<string, string> {
  if (!existsSync(path)) return new Map();
  if (statSync(path).mode & 0o077) throw new Error(`others can read ${path}: chmod 600 it first`);
  const found = new Map<string, string>();
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at > 0) found.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  return found;
}

const lines = (values: Record<string, string | undefined>) =>
  Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");

/** The document a new installation starts from: the profile it was asked for, and nothing else. */
export function settingsDocument(profile: Profile): string {
  const settings: TracepatrolSettings = {
    ...DEFAULT_SETTINGS,
    profile,
    ...(profile === "scale"
      ? {
          stores: {
            nats: { url: "nats://tracepatrol-nats:4222", user: USER },
            clickhouse: { url: "http://tracepatrol-clickhouse:8123", user: USER, database: "tracepatrol" },
          },
        }
      : {}),
  };
  const store = (address: { url: string; user: string }, database?: string) =>
    `      url: "${address.url}"\n      user: ${address.user}\n${database ? `      database: ${database}\n` : ""}`;
  const { gateway, ingester, stores } = settings;
  return [
    `# The TracePatrol installation. Passwords and the database URL live in ${SECRETS_ENV_FILE}.`,
    "# The query API address comes from the installation environment: PATROL_TRACEPATROL_HOST and PATROL_TRACEPATROL_PORT.",
    "tracepatrol:",
    `  profile: ${settings.profile}`,
    `  retention_days: ${settings.retention_days}`,
    "  gateway:",
    `    host: ${gateway.host}`,
    `    port: ${gateway.port}`,
    `    max_body_bytes: ${gateway.max_body_bytes}`,
    `    retry_after_seconds: ${gateway.retry_after_seconds}`,
    "  ingester:",
    `    batch_size: ${ingester.batch_size}`,
    `    batch_wait_ms: ${ingester.batch_wait_ms}`,
    ...(stores
      ? [
          "  stores:",
          "    nats:",
          store(stores.nats).trimEnd(),
          "    clickhouse:",
          store(stores.clickhouse, stores.clickhouse.database).trimEnd(),
        ]
      : []),
    "",
  ].join("\n");
}

/** Reads the document, or writes the one for `profile` when there is none yet. */
export function settingsOf(dir: string, profile: Profile): TracepatrolSettings {
  const path = join(dir, CONFIG_FILE);
  if (!existsSync(path)) writePrivate(path, settingsDocument(profile));
  const settings = loadSettings(path);
  if (settings.profile !== profile) throw new Error(`${path} says profile ${settings.profile}, not ${profile}`);
  return settings;
}

export function loadSecrets(dir: string): Secrets | null {
  const found = entries(join(dir, SECRETS_ENV_FILE));
  const nats = found.get(NATS_VAR);
  const clickhouse = found.get(CLICKHOUSE_VAR);
  return nats && clickhouse ? { nats, clickhouse } : null;
}

export function newSecrets(dir: string): Secrets {
  const password = () => `p${randomBytes(24).toString("hex")}`;
  const path = join(dir, SECRETS_ENV_FILE);
  const secrets = { nats: password(), clickhouse: password() };
  writePrivate(
    path,
    lines({ ...Object.fromEntries(entries(path)), [NATS_VAR]: secrets.nats, [CLICKHOUSE_VAR]: secrets.clickhouse }),
  );
  return secrets;
}

/** Keeps `PATROL_TRACEPATROL_DATABASE_URL` in the secrets file, reading the deploy's secrets file first when distinct. */
export function resolveDatabaseUrl(dir: string, fallback?: string, secretsPath?: string): string {
  const path = join(dir, SECRETS_ENV_FILE);
  if (secretsPath && secretsPath !== path) {
    const shared = entries(secretsPath).get(DATABASE_VAR);
    if (shared) return shared;
  }
  const found = entries(path);
  const stored = found.get(DATABASE_VAR);
  if (stored) return stored;
  const direct = fallback?.trim();
  if (!direct) throw new Error(`missing ${DATABASE_VAR}: set it in the environment or in ${secretsPath ?? path}`);
  writePrivate(path, lines({ ...Object.fromEntries(found), [DATABASE_VAR]: direct }));
  return direct;
}

/** Reads `PATROL_TRACEPATROL_SHELL_TOKEN` from the deploy secrets file, installation dir, or environment without writing it. */
export function resolveShellToken(secretsPath: string, dir: string, fallback?: string): string | null {
  const fromShared = entries(secretsPath).get(SHELL_TOKEN_VAR)?.trim();
  if (fromShared) return fromShared;
  const localPath = join(dir, SECRETS_ENV_FILE);
  if (localPath !== secretsPath) {
    const fromLocal = entries(localPath).get(SHELL_TOKEN_VAR)?.trim();
    if (fromLocal) return fromLocal;
  }
  return fallback?.trim() || null;
}

/** What each store is started with. */
export function storeEnv(secrets: Secrets): Record<string, string> {
  return {
    "nats.env": lines({ NATS_USER: USER, NATS_PASSWORD: secrets.nats }),
    "clickhouse.env": lines({
      CLICKHOUSE_USER: USER,
      CLICKHOUSE_PASSWORD: secrets.clickhouse,
      CLICKHOUSE_DB: "tracepatrol",
    }),
  };
}

/** The store's address as it is now: a container gets a new one each time it is created. */
const at = (url: string, container: string | undefined): string => {
  if (container === undefined) return url;
  const parsed = new URL(url);
  parsed.hostname = container;
  return parsed.toString().replace(/\/$/, "");
};

/** What each service is started with: only what its profile uses. */
export function appEnv(input: {
  settings: TracepatrolSettings;
  secrets: Secrets | null;
  databaseUrl: string;
  address: {
    nats?: string;
    clickhouse?: string;
  };
}): Record<string, string> {
  const { settings, secrets, databaseUrl, address } = input;
  const database = { [DATABASE_VAR]: databaseUrl };
  const chosen = { TRACEPATROL_PROFILE: settings.profile };
  const retention = { TRACEPATROL_RETENTION_DAYS: String(settings.retention_days) };
  if (settings.profile === "standard") {
    return {
      "gateway.env": lines({
        ...database,
        ...chosen,
        ...retention,
        HOST: "0.0.0.0",
        PORT: String(settings.gateway.port),
        TRACEPATROL_MAX_BODY_BYTES: String(settings.gateway.max_body_bytes),
        TRACEPATROL_RETRY_AFTER_SECONDS: String(settings.gateway.retry_after_seconds),
      }),
      "query.env": lines({
        ...database,
        ...chosen,
        ...retention,
        // Inside the network the API answers on its own port; the unit publishes it from its environment.
        PATROL_TRACEPATROL_HOST: "0.0.0.0",
        PATROL_TRACEPATROL_PORT: "3202",
      }),
    };
  }
  if (!secrets || !settings.stores) throw new Error("missing scale store secrets");
  const queue = {
    TRACEPATROL_NATS_URL: at(settings.stores.nats.url, address.nats),
    TRACEPATROL_NATS_USER: settings.stores.nats.user,
    TRACEPATROL_NATS_PASSWORD: secrets.nats,
  };
  const telemetry = {
    TRACEPATROL_CLICKHOUSE_URL: at(settings.stores.clickhouse.url, address.clickhouse),
    TRACEPATROL_CLICKHOUSE_USER: settings.stores.clickhouse.user,
    TRACEPATROL_CLICKHOUSE_PASSWORD: secrets.clickhouse,
    TRACEPATROL_CLICKHOUSE_DATABASE: settings.stores.clickhouse.database,
  };
  return {
    "gateway.env": lines({
      ...database,
      ...chosen,
      ...retention,
      ...queue,
      HOST: "0.0.0.0",
      PORT: String(settings.gateway.port),
    }),
    "ingester.env": lines({
      ...queue,
      ...database,
      ...telemetry,
      ...chosen,
      ...retention,
      TRACEPATROL_BATCH_SIZE: String(settings.ingester.batch_size),
      TRACEPATROL_BATCH_WAIT_MS: String(settings.ingester.batch_wait_ms),
    }),
    "query.env": lines({
      ...database,
      ...chosen,
      ...retention,
      ...telemetry,
      PATROL_TRACEPATROL_HOST: "0.0.0.0",
      PATROL_TRACEPATROL_PORT: "3202",
    }),
  };
}

export const forget = (dir: string, names: readonly string[]): void => {
  for (const name of names) rmSync(join(dir, name), { force: true });
};

/**
 * The URL the deploy provisions names the host's loopback — inside a container that is the container itself.
 * On the shared network docker answers for the container by name; the Apple engine only by the address it reports.
 * A URL that already names something else (a development override) passes through untouched.
 */
export function containerDatabaseUrl(
  url: string,
  kind: RuntimeKind,
  address: string | null,
  postgres = POSTGRES_CONTAINER,
): string {
  const parsed = new URL(url);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return url;
  const host = kind === "docker" ? postgres : address;
  if (host === null) throw new Error(`${postgres} answers on no address: start the base before this module`);
  parsed.hostname = host;
  // Inside the network the engine's published port means nothing: PostgreSQL listens on its own.
  parsed.port = String(POSTGRES_PORT);
  return parsed.toString().replace(/\/$/, "");
}
