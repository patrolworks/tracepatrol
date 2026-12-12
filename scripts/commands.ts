/**
 * What the installer does, over the `ContainerRuntime` port so that it can be checked without containers: the engine
 * lives in `contract/runtime/` and this file only describes what to run. The services hold no data and are recreated
 * every time they start, with the addresses their stores have then.
 */
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ContainerInfo,
  type ContainerRuntime,
  installationNames,
  mine,
  PREFIX_LABEL,
  type Result,
} from "../contract/runtime/index.ts";
import {
  appEnv,
  CONFIG_FILE,
  containerDatabaseUrl,
  forget,
  loadSecrets,
  newSecrets,
  prepare,
  resolveDatabaseUrl,
  resolveShellToken,
  SECRETS_ENV_FILE,
  settingsOf,
  storeEnv,
  writePrivate,
} from "./install-env";
import { type Host, readiness } from "./machine.ts";
import { APPS_OF, type App, containerUser, SERVICES, type Service, STORES_OF, type Stack, type Store } from "./stack";

export type { Host };

type Release = { image: string; previous: string | null };

const IMAGES: Record<Store, string> = {
  nats: "docker.io/library/nats:2-alpine",
  clickhouse: "docker.io/clickhouse/clickhouse-server:25.8-alpine",
};
const FILES = () => ["release.json", CONFIG_FILE, SECRETS_ENV_FILE, ...SERVICES.map((service) => `${service}.env`)];

export function commands(stack: Stack, runtime: ContainerRuntime, host: Host) {
  const { containers, volumes, dir } = stack;
  const stores = STORES_OF[stack.profile];
  const apps = APPS_OF[stack.profile];
  const names = installationNames(stack.namespace);
  const owner = stack.namespace === undefined ? stack.prefix : names.prefix;
  const mark = { [PREFIX_LABEL]: owner };
  const imageRepository = stack.namespace === undefined ? "patrol-tracepatrol" : stack.prefix;
  const imageIsOurs = (reference: string): boolean => {
    if (stack.namespace === undefined) return reference.startsWith("patrol-tracepatrol:");
    const prefix = `${imageRepository}:`;
    return reference.startsWith(prefix) && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(reference.slice(prefix.length));
  };

  async function resources(): Promise<void> {
    const network = await runtime.inspectNetwork(stack.network);
    const volumesFound = await Promise.all(Object.values(volumes).map((name) => runtime.inspectVolume(name)));
    const check = (
      kind: string,
      expected: string,
      info: { name: string; labels: Record<string, string> } | null,
      owners: string[],
    ) => {
      if (!info) return;
      const ours = owners.some((prefix) => mine({ ...info, running: false, address: null }, prefix));
      // A resource is this installation's only when it carries its label: a homonym without one, or with another's, is
      // somebody else's, and nothing of it is touched.
      if (info.name !== expected || !ours)
        throw new Error(`the ${kind} ${expected} is not part of this installation: nothing was touched`);
    };
    check("network", stack.network, network, stack.namespace === undefined ? [owner, names.prefix] : [owner]);
    for (const [index, info] of volumesFound.entries()) {
      const name = Object.values(volumes)[index];
      if (name) check("volume", name, info, [owner]);
    }
  }

  /** Null when there is no such container; what somebody else made is refused, never touched. */
  async function own(name: string): Promise<ContainerInfo | null> {
    const found = await runtime.inspect(name);
    if (found && !mine(found, owner))
      throw new Error(
        `the container ${name} exists and is not part of this installation (no ${PREFIX_LABEL}=${owner}): nothing was touched`,
      );
    return found;
  }

  const releaseFile = join(dir, "release.json");
  const current = (): Release => {
    if (!existsSync(releaseFile)) throw new Error("not installed: run install");
    const release = JSON.parse(readFileSync(releaseFile, "utf8")) as Release;
    if (
      stack.namespace !== undefined &&
      (typeof release.image !== "string" ||
        !imageIsOurs(release.image) ||
        (release.previous !== null && (typeof release.previous !== "string" || !imageIsOurs(release.previous))))
    )
      throw new Error("image is not part of this installation");
    return release;
  };
  const record = (release: Release) => writePrivate(releaseFile, JSON.stringify(release));
  const hostDatabaseUrl = () =>
    resolveDatabaseUrl(dir, stack.databaseUrl ?? process.env.PATROL_TRACEPATROL_DATABASE_URL, stack.secrets);
  const syncShellToken = async (url: string) => {
    const token = resolveShellToken(stack.secrets, dir, process.env.PATROL_TRACEPATROL_SHELL_TOKEN);
    if (token) await host.syncShellToken(url, token);
  };
  const recordedImages = (): string[] => {
    if (!existsSync(releaseFile)) return [];
    const release = JSON.parse(readFileSync(releaseFile, "utf8")) as Partial<Release>;
    return [
      ...new Set(
        [release.image, release.previous].filter((ref): ref is string => typeof ref === "string" && imageIsOurs(ref)),
      ),
    ];
  };

  const secrets = () => {
    const found = loadSecrets(dir);
    if (!found) throw new Error(`no passwords in ${dir}: run install`);
    return found;
  };

  const writeAll = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) writePrivate(join(dir, name), content);
  };

  const build = async (): Promise<string> => {
    const image = `${imageRepository}:${await host.release()}`;
    if (stack.namespace !== undefined && !imageIsOurs(image))
      throw new Error("invalid image reference for this installation");
    host.say(`building ${image}`);
    await runtime.build(image, stack.root, { dockerfile: join(stack.root, "Dockerfile"), labels: mark });
    return image;
  };

  /** The address of a store, from inside the network the engine reports for it. */
  async function storeAddress(name: string): Promise<string> {
    await host.wait(`the address of ${name}`, async () => (await runtime.inspect(name))?.address !== null);
    const info = await runtime.inspect(name);
    if (!info?.address) throw new Error(`the container ${name} has no address`);
    return info.address;
  }

  async function storesReady() {
    for (const store of stores)
      await host.wait(store, async () => (await runtime.exec(containers[store], readiness(store))).code === 0);
  }

  /**
   * A store is somebody else's image, with a user of its own and a volume the engine fills from that image: the host's
   * uid is nothing to it, and nothing private of this installation is mounted into it but a read-only configuration.
   */
  const createStore = (store: Store) =>
    runtime.run(
      store === "nats"
        ? {
            name: containers.nats,
            image: IMAGES.nats,
            network: stack.network,
            envFile: join(dir, "nats.env"),
            mounts: [
              { source: volumes.nats, target: "/data" },
              { source: join(dir, "nats"), target: "/etc/nats", readOnly: true },
            ],
            labels: mark,
            command: ["-c", "/etc/nats/nats.conf"],
          }
        : {
            name: containers.clickhouse,
            image: IMAGES.clickhouse,
            network: stack.network,
            envFile: join(dir, "clickhouse.env"),
            mounts: [{ source: volumes.clickhouse, target: "/var/lib/clickhouse" }],
            memoryMb: 3072,
            labels: mark,
          },
    );

  /** A store is brought back to running: made when absent, started when stopped, left alone when up. */
  async function upStore(store: Store): Promise<void> {
    const found = await own(containers[store]);
    if (!found) await createStore(store);
    else if (!found.running) await runtime.start(containers[store]);
  }

  async function removeContainer(service: Service) {
    if (!(await own(containers[service]))) return;
    await runtime.remove(containers[service]);
  }

  async function startApps(release: Release) {
    await resources();
    const scale = stack.profile === "scale";
    const rawUrl = hostDatabaseUrl();
    const user = containerUser(runtime.kind);
    // The URL names the host's loopback; the containers reach PostgreSQL on the base network instead.
    let postgresAddress: string | null = null;
    if ((runtime.kind === "apple" && /@(127\.0\.0\.1|localhost)/.test(rawUrl)) || stack.namespace !== undefined) {
      const postgres = await runtime.inspect(stack.postgres);
      if (
        stack.namespace !== undefined &&
        (!postgres || postgres.name !== stack.postgres || !mine(postgres, names.prefix))
      )
        throw new Error(`${stack.postgres} is not part of this installation`);
      postgresAddress = postgres?.address ?? null;
    }
    const databaseUrl = containerDatabaseUrl(rawUrl, runtime.kind, postgresAddress, stack.postgres);
    writeAll(
      appEnv({
        settings: settingsOf(dir, stack.profile),
        secrets: scale ? secrets() : null,
        databaseUrl,
        address: scale
          ? {
              nats: await storeAddress(containers.nats),
              clickhouse: await storeAddress(containers.clickhouse),
            }
          : {},
      }),
    );
    const published: Partial<Record<App, string>> = {
      gateway: `127.0.0.1:${stack.gatewayPort}:4318`,
      query: `${stack.queryHost}:${stack.queryPort}:3202`,
    };
    const entrypoints: Record<App, string> = {
      gateway: "apps/gateway/src/main.ts",
      ingester: "apps/ingester/src/main.ts",
      query: "apps/query/src/main.ts",
    };
    for (const app of apps) {
      await removeContainer(app);
      const port = published[app];
      await runtime.run({
        name: containers[app],
        image: release.image,
        network: stack.network,
        envFile: join(dir, `${app}.env`),
        ...(port === undefined ? {} : { publish: [port] }),
        // This module's own image, holding no data of its own: it runs as the user that installs, so the private files
        // the engine reads for it and anything it may read of the installation stay that user's.
        ...(user === undefined ? {} : { user }),
        labels: mark,
        command: ["bun", entrypoints[app]],
      });
    }
    await host.healthy(`http://127.0.0.1:${stack.gatewayPort}/health`);
    await host.healthy(`http://127.0.0.1:${stack.queryPort}/health`);
    // The ingester has no port: it says when every store is ready for it, and it has to stay running.
    if (apps.includes("ingester"))
      await host.wait("the ingester", async () => {
        const found = await runtime.inspect(containers.ingester);
        if (!found?.running) return false;
        return (await runtime.logs(containers.ingester, { tail: 20 })).out.includes("ingester.ready");
      });
  }

  /** The stateless services of a stack that is running now: what upgrade and rollback bring along. */
  async function appsUp(): Promise<boolean> {
    for (const app of apps) if (!(await own(containers[app]))?.running) return false;
    return true;
  }

  /** Everything the profile uses, up and fresh, from what install prepared: what the service unit runs. */
  async function ensure() {
    const release = current();
    await resources();
    await runtime.network(stack.network, { ...(stack.subnet ? { subnet: stack.subnet } : {}), labels: mark });
    if (stores.length > 0) writeAll(storeEnv(secrets()));
    for (const store of stores) await upStore(store);
    await storesReady();
    await startApps(release);
  }

  /** The new services, or else the recorded ones again: never a mix of the two. */
  async function change(next: Release, before: Release) {
    try {
      await startApps(next);
    } catch (error) {
      const why = (error as Error).message;
      host.say(`${why}; going back to ${before.image}`);
      try {
        await startApps(before);
      } catch {
        throw new Error(`${why}; the services are partly down: run start`);
      }
      throw new Error(`${why}; back on ${before.image}`);
    }
    record(next);
  }

  return {
    /**
     * Prepares what must exist before anything runs: settings, passwords, network, volumes and the image. It converges:
     * what is there is kept — a container of this installation is never refused, and nothing is rebuilt — so running it
     * again after a partial install finishes the job instead of stopping at the first thing that exists.
     */
    async install() {
      // A container of another installation is still refused, by `own`, before anything is written.
      for (const name of Object.values(containers)) await own(name);
      await resources();
      prepare(dir);
      const url = hostDatabaseUrl();
      settingsOf(dir, stack.profile);
      if (stores.length > 0 && !loadSecrets(dir)) {
        if (existsSync(releaseFile))
          throw new Error(
            `the volumes of ${stack.prefix} are there and their passwords are not in ${dir}: nothing was changed`,
          );
        newSecrets(dir);
      }
      // An installation that is already prepared keeps the image it runs — unless the engine no longer has it, in which
      // case the stack would come up on a missing image. The previous release stays the rollback target either way.
      const recorded = existsSync(releaseFile)
        ? (JSON.parse(readFileSync(releaseFile, "utf8")) as Partial<Release>)
        : null;
      if (recorded && stack.namespace !== undefined) current();
      const ours = typeof recorded?.image === "string" && imageIsOurs(recorded.image);
      const image =
        ours && recorded?.image !== undefined && (await host.imageExists(recorded.image))
          ? recorded.image
          : await build();
      if (stores.includes("nats")) {
        prepare(join(dir, "nats"));
        copyFileSync(join(stack.root, "deployment/nats.conf"), join(dir, "nats/nats.conf"));
      }
      await runtime.network(stack.network, { ...(stack.subnet ? { subnet: stack.subnet } : {}), labels: mark });
      for (const volume of stores.map((store) => volumes[store])) await runtime.volume(volume, { labels: mark });
      await syncShellToken(url);
      record({ image, previous: recorded?.previous ?? null });
      host.say(`prepared ${image}: the stack unit runs it`);
    },

    /** What the service unit runs: the stack up on the address of the unit's environment. */
    ensure,

    /** Stays with the stack: answers why it went down, once one of its services is not running. */
    async watch(intervalMs = 3000): Promise<string> {
      for (;;) {
        for (const app of apps) {
          const found = await runtime.inspect(containers[app]);
          if (!found?.running) return `${containers[app]} is ${found ? "stopped" : "gone"}`;
        }
        await Bun.sleep(intervalMs);
      }
    },

    async upgrade() {
      await resources();
      const before = current();
      const url = hostDatabaseUrl();
      const image = await build();
      const release = {
        ...before,
        image,
        previous: image === before.image ? before.previous : before.image,
      };
      if (await appsUp()) await change(release, before);
      else record(release);
      await syncShellToken(url);
      host.say(`upgraded to ${image}${(await appsUp()) ? "" : "; the stack comes up with the unit"}`);
    },

    async rollback() {
      await resources();
      const before = current();
      if (!before.previous) throw new Error("there is no previous image");
      const release = {
        ...before,
        image: before.previous,
        previous: before.image,
      };
      if (await appsUp()) await change(release, before);
      else record(release);
      host.say(`back to ${release.image}`);
    },

    async stop() {
      const ours: string[] = [];
      for (const name of Object.values(containers).reverse()) if (await own(name)) ours.push(name);
      const running: string[] = [];
      for (const name of ours) {
        await runtime.stop(name);
        if ((await runtime.inspect(name))?.running) running.push(name);
      }
      if (running.length) throw new Error(`still running: ${running.join(", ")}`);
    },

    async start() {
      await ensure();
    },

    /** One line per service of this stack: what the engine says is running now. */
    async status(): Promise<string[]> {
      const lines: string[] = [];
      for (const service of SERVICES) {
        const found = await own(containers[service]);
        lines.push(`${containers[service]} ${found === null ? "absent" : found.running ? "running" : "stopped"}`);
      }
      return lines;
    },

    /** The tail of what a service printed; following it is the caller asking again. */
    async logs(service: Service, tail?: number): Promise<Result> {
      return runtime.logs(containers[service], tail === undefined ? {} : { tail });
    },

    /** `apps/admin`, inside the gateway, which has what it needs. */
    async admin(args: string[], options: Record<string, never> = {}): Promise<Result> {
      if (!(await own(containers.gateway))) throw new Error("the gateway is not up: run start");
      return runtime.exec(containers.gateway, ["bun", "apps/admin/src/main.ts", ...args], options);
    },

    /** Containers and settings go; volumes, images and settings dir files go only on a confirmed `--volumes`. */
    async teardown({ volumes: withVolumes, confirm }: { volumes: boolean; confirm?: boolean }) {
      if (withVolumes && !confirm) throw new Error("--volumes erases the telemetry: pass --confirm together with it");
      // Everything is checked before anything is removed.
      for (const name of Object.values(containers)) await own(name);
      await resources();
      for (const service of Object.keys(containers) as Service[]) await removeContainer(service);
      if (!withVolumes) return;
      await runtime.volumeRemove(Object.values(volumes));
      const images = recordedImages();
      if (images.length > 0) await runtime.imageRemove(images);
      forget(dir, FILES());
    },

    /** The images this machine built and no installation keeps: only what the caller threw away. */
    async releaseImages(references: readonly string[]): Promise<void> {
      if (stack.namespace !== undefined && references.some((reference) => !imageIsOurs(reference)))
        throw new Error("an image is not part of this installation");
      await runtime.imageRemove(references);
    },
  };
}
