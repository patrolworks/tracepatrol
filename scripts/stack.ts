/** One installation, named by its prefix: containers, volumes, network, folder and ports. */
import { join } from "node:path";
import { installationNames, type RuntimeKind } from "../contract/runtime/index.ts";

/** The PostgreSQL container of the deploy (`patrol/deploy/postgres.ts`, default install). */
export const POSTGRES_CONTAINER = "patrol-postgres";
/** The port PostgreSQL answers on inside its container; the URL's own port is the host publish. */
export const POSTGRES_PORT = 5432;

/**
 * The user this module's own containers run as. A bind mount keeps the owner it has on the host, and a private file of
 * the installation is only readable by its owner — so on the docker runtime the container has to be the user that
 * installs. The Apple runtime maps the host's users into the container itself and is left alone.
 */
export function containerUser(kind: RuntimeKind): string | undefined {
  if (kind !== "docker") return undefined;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return uid === undefined || gid === undefined ? undefined : `${uid}:${gid}`;
}

export const PROFILES = ["standard", "scale"] as const;
export type Profile = (typeof PROFILES)[number];

export const SERVICES = ["nats", "clickhouse", "gateway", "ingester", "query"] as const;
export type Service = (typeof SERVICES)[number];
/** Those that hold data and keep their containers; the others are recreated whenever they start. */
export const STORES = ["nats", "clickhouse"] as const;
export type Store = (typeof STORES)[number];

/** Container networks, all derived from one base: the stack, the producer check and the smoke never share a range. */
const range = (octet: number) => `10.99.${octet}.0/24`;
export const DEFAULT_SUBNET = range(76);
export const VERIFY_PRODUCER_SUBNET = range(78);
export const SMOKE_SUBNET = range(79);
export const APPS = ["gateway", "ingester", "query"] as const;
export type App = (typeof APPS)[number];

/** What each profile installs. */
export const STORES_OF: Record<Profile, readonly Store[]> = {
  standard: [],
  scale: ["nats", "clickhouse"],
};
export const APPS_OF: Record<Profile, readonly App[]> = {
  standard: ["gateway", "query"],
  scale: ["gateway", "ingester", "query"],
};

export type Stack = {
  profile: Profile;
  prefix: string;
  namespace?: string;
  postgres: string;
  network: string;
  subnet: string | undefined;
  /** Rendered service files and the release record. */
  dir: string;
  /** `tracepatrol.yaml`: the installation's settings. */
  config: string;
  /** `tracepatrol-secrets.env`: passwords and the database URL, mode 0600. */
  secrets: string;
  /** The checkout the image is built from. */
  root: string;
  /** External PostgreSQL database URL when supplied directly instead of `tracepatrol-secrets.env`. */
  databaseUrl?: string;
  containers: Record<Service, string>;
  volumes: Record<Store, string>;
  gatewayPort: number;
  queryPort: number;
  /** The loopback address the unit publishes; the deploy passes it in the environment. */
  queryHost: string;
};

const each = <K extends string>(keys: readonly K[], of: (key: K) => string) =>
  Object.fromEntries(keys.map((key) => [key, of(key)])) as Record<K, string>;

function suppliedPort(env: Record<string, string | undefined>, key: string): number | undefined {
  const raw = (env[key] ?? "").trim();
  if (!raw) return undefined;
  if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) throw new Error(`${key} is not a port`);
  return Number(raw);
}

export function stackOf(options: {
  home: string;
  root: string;
  prefix?: string;
  profile?: Profile;
  subnet?: string;
  databaseUrl?: string;
  gatewayPort?: number;
  queryPort?: number;
  queryHost?: string;
  env?: Record<string, string | undefined>;
}): Stack {
  const e = options.env ?? process.env;
  const namespace = e.PATROL_NAMESPACE || undefined;
  const names = installationNames(namespace);
  if (namespace && options.prefix !== undefined && options.prefix !== names.tracePrefix)
    throw new Error("--prefix conflicts with PATROL_NAMESPACE");
  const prefix = options.prefix ?? names.tracePrefix;
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(prefix)) throw new Error("a prefix is lower case letters, digits and -");
  const profile = options.profile ?? "standard";
  if (!PROFILES.includes(profile)) throw new Error(`a profile is ${PROFILES.join(" or ")}`);
  const dir = join(options.home, ".config/tracepatrol", prefix);
  // The installation the machine runs keeps its settings where the family keeps them; a test installation keeps its own.
  const configDir =
    prefix === "tracepatrol" || namespace !== undefined
      ? join(options.home, ".config/patrol")
      : join(options.home, ".config/tracepatrol", prefix);
  // The unit's environment is the address of the API: only the two injected variables name it.
  const listenPort = suppliedPort(e, "PATROL_LISTEN_PORT");
  const otlpPort = suppliedPort(e, "PATROL_ENDPOINT_OTLP");
  const envPort = (e.PATROL_TRACEPATROL_PORT ?? "").trim();
  if (envPort !== "" && (!/^[0-9]+$/.test(envPort) || Number(envPort) < 1 || Number(envPort) > 65535))
    throw new Error("PATROL_TRACEPATROL_PORT is not a port");
  const envHost = (e.PATROL_TRACEPATROL_HOST ?? "").trim();
  if (envHost !== "" && !/^[A-Za-z0-9.:-]+$/.test(envHost))
    throw new Error("PATROL_TRACEPATROL_HOST is not an address");
  return {
    profile,
    prefix,
    ...(namespace === undefined ? {} : { namespace }),
    postgres: names.postgres,
    network: names.network,
    subnet: options.subnet ?? (namespace ? undefined : DEFAULT_SUBNET),
    dir,
    config: join(configDir, "tracepatrol.yaml"),
    secrets: join(configDir, "tracepatrol-secrets.env"),
    root: options.root,
    ...(options.databaseUrl !== undefined ? { databaseUrl: options.databaseUrl } : {}),
    containers: each(SERVICES, (service) => `${prefix}-${service}`),
    volumes: each(STORES, (store) => `${prefix}_${store}`),
    gatewayPort: options.gatewayPort ?? otlpPort ?? 4318,
    queryPort: options.queryPort ?? listenPort ?? (envPort === "" ? 3202 : Number(envPort)),
    queryHost: options.queryHost ?? (envHost === "" ? "127.0.0.1" : envHost),
  };
}

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join as pathJoin } from "node:path";
import { parseArgs } from "node:util";
/** The installation's own command: `bun run stack <verb>`. The engine comes from the runtime port (`--runtime`). */
import { isRuntimeKind, type RuntimeChoice } from "../contract/runtime/index.ts";
import { commands } from "./commands";
import { engine, machine } from "./machine";

const USAGE = `usage: bun run stack [--runtime auto|apple|docker] [--prefix p] [--profile standard|scale] [--subnet s] [--gateway-port n] [--query-port n] <command>
  install                  prepare this commit: settings, passwords, network, volumes, image
  run                      the service unit's supervisor: bring the stack up, stay with it, stop it on a signal
  upgrade                  build this commit and replace the services
  rollback                 the services of the previous image
  start | stop | status | verify
  logs <${SERVICES.join("|")}> [--tail n]
  admin <command>          scopes, tokens, queue, inside the stack
  teardown [--volumes --confirm]  remove containers; volumes and images only with a confirmed --volumes`;

const NAMES = [
  "install",
  "run",
  "upgrade",
  "rollback",
  "start",
  "stop",
  "status",
  "verify",
  "logs",
  "admin",
  "teardown",
];

const validPort = (value: unknown): number | undefined => {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
};

/** The health address of this installation: the environment first, then the record, then the manifest. */
export async function checkHealth(
  env: Record<string, string | undefined> = process.env,
  wait: { attempts: number; pauseMs: number } = {
    attempts: validPort(env.PATROL_TRACEPATROL_VERIFY_ATTEMPTS) ?? 36,
    pauseMs: 5000,
  },
): Promise<string> {
  const fromEnvironment = suppliedPort(env, "PATROL_LISTEN_PORT") ?? validPort(env.PATROL_TRACEPATROL_PORT);
  const fromInstalled = () => {
    try {
      const state = JSON.parse(
        readFileSync(pathJoin(homedir(), ".patrol", "installed", "tracepatrol.json"), "utf8"),
      ) as {
        url?: string;
      };
      return validPort(/^http:\/\/127\.0\.0\.1:(\d+)$/.exec(state.url ?? "")?.[1]);
    } catch {
      return undefined;
    }
  };
  const fromManifest = () =>
    validPort(
      (
        JSON.parse(readFileSync(new URL("../patrol.module.json", import.meta.url), "utf8")) as {
          listen: { port: number };
        }
      ).listen.port,
    );
  const host = (env.PATROL_TRACEPATROL_HOST ?? "").trim() || "127.0.0.1";
  const port = fromEnvironment ?? fromInstalled() ?? fromManifest();
  if (port === undefined)
    throw new Error("no usable port: check the environment, the installed record and the manifest");
  // Right after an install the supervisor is still starting the containers: give them time before calling it a failure.
  for (let attempt = 1; attempt <= wait.attempts; attempt++) {
    const response = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(5000) }).catch(
      () => null,
    );
    if (response?.ok) return `healthy on ${host}:${port}`;
    if (attempt < wait.attempts) await Bun.sleep(wait.pauseMs);
  }
  throw new Error(`health did not answer on ${host}:${port}`);
}

export async function main(argv: string[]): Promise<number> {
  const at = argv.findIndex((arg) => NAMES.includes(arg));
  if (at < 0) {
    console.error(USAGE);
    return 2;
  }
  const command = argv[at] ?? "";
  // What follows `admin` belongs to it, flags included.
  const own = command === "admin" ? argv.slice(0, at) : [...argv.slice(0, at), ...argv.slice(at + 1)];
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    strict: true,
    options: {
      runtime: { type: "string" },
      prefix: { type: "string" },
      profile: { type: "string" },
      subnet: { type: "string" },
      "gateway-port": { type: "string" },
      "query-port": { type: "string" },
      tail: { type: "string" },
      volumes: { type: "boolean" },
      confirm: { type: "boolean" },
    },
  });
  const profile = values.profile;
  if (profile !== undefined && profile !== "standard" && profile !== "scale") {
    console.error(USAGE);
    return 2;
  }
  const runtimeChoice = values.runtime ?? "auto";
  if (runtimeChoice !== "auto" && !isRuntimeKind(runtimeChoice)) {
    console.error(`--runtime is auto, apple or docker, not ${runtimeChoice}`);
    return 2;
  }
  const root = pathJoin(import.meta.dir, "..");
  const stack = stackOf({
    home: homedir(),
    root,
    prefix: values.prefix,
    profile,
    subnet: values.subnet,
    gatewayPort: values["gateway-port"] ? Number(values["gateway-port"]) : undefined,
    queryPort: values["query-port"] ? Number(values["query-port"]) : undefined,
  });
  const runtime = engine(runtimeChoice as RuntimeChoice);
  const c = commands(stack, runtime, machine(root, runtime));
  const [first] = positionals;
  if (command === "install") await c.install();
  else if (command === "teardown") await c.teardown({ volumes: values.volumes === true, confirm: values.confirm });
  else if (command === "admin") {
    const result = await c.admin(argv.slice(at + 1));
    if (result.out) process.stdout.write(result.out);
    if (result.err) process.stderr.write(result.err);
    return result.code;
  } else if (command === "logs" && SERVICES.includes(first as Service)) {
    const result = await c.logs(first as Service, values.tail === undefined ? undefined : Number(values.tail));
    if (result.out) process.stdout.write(result.out);
    if (result.err) process.stderr.write(result.err);
    return result.code;
  } else if (command === "upgrade") await c.upgrade();
  else if (command === "rollback") await c.rollback();
  else if (command === "start") await c.start();
  else if (command === "stop") await c.stop();
  else if (command === "status") console.log((await c.status()).join("\n"));
  else if (command === "verify") console.log(await checkHealth());
  else if (command === "run") {
    // The unit's supervisor: bring the stack up, stay with it, and take it down when asked to stop.
    const halt = async () => {
      try {
        await c.stop();
      } catch (error) {
        console.error(`stop: ${(error as Error).message}`);
      }
      process.exit(0);
    };
    process.once("SIGTERM", () => void halt());
    process.once("SIGINT", () => void halt());
    // The handlers come first: a stop that arrives while the stack is still coming up must take it down too.
    await c.ensure();
    const why = await c.watch();
    console.error(`the stack went down on its own: ${why}`);
    return 1;
  } else {
    console.error(USAGE);
    return 2;
  }
  return 0;
}

if (import.meta.main)
  process.exit(
    await main(process.argv.slice(2)).catch((error: Error) => {
      console.error(error.message);
      return 1;
    }),
  );
