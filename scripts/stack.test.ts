/// <reference types="bun-types" />
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainerRuntime, RunSpec } from "../contract/runtime/index.ts";
import { commands, type Host } from "./commands";
import { containerDatabaseUrl, loadSecrets } from "./install-env";
import { readiness, throwaway } from "./machine";
import { checkHealth, DEFAULT_SUBNET, SMOKE_SUBNET, stackOf, VERIFY_PRODUCER_SUBNET } from "./stack";

const home = mkdtempSync(join(tmpdir(), "stack-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

let stacks = 0;
const DATABASE_URL = "postgres://tracepatrol:test-db-secret@127.0.0.1:5432/tracepatrol";
/** What the containers get instead: the base network answers for the deploy's postgres (the fake derives the address from the name length). */
const CONTAINER_URL = "postgres://tracepatrol:test-db-secret@10.0.0.15:5432/tracepatrol";
const stack = (extra: object = {}) =>
  stackOf({
    prefix: `t${++stacks}`,
    home,
    root: process.cwd(),
    profile: "scale",
    databaseUrl: DATABASE_URL,
    ...extra,
  });

/** A fake engine behind the port: what exists, with its labels and state, and every command asked of it. */
type Resource = { labels: Record<string, string>; state: string };
/** `existing` are resources somebody else made: `container:x`, `volume:x`, `network:x` or `image:x`, with no mark. */
function fake(existing: string[] = [], kind: "apple" | "docker" = "apple") {
  const calls: string[][] = [];
  const synced: { databaseUrl: string; token: string }[] = [];
  const said: string[] = [];
  const present = new Map<string, Resource>(existing.map((key) => [key, { labels: {}, state: "running" }]));
  present.set("container:patrol-postgres", { labels: {}, state: "running" });
  /** What fails: given the arguments, the error text of the failure. */
  const broken: ((args: string[]) => string | null)[] = [];
  const output = { logs: '{"event":"ingester.running"}\n{"event":"ingester.ready"}' };
  /** A container that stops right after being made, to watch the readiness wait. */
  const stopOnRun: string[] = [];
  const labelArgs = (labels: Record<string, string> | undefined) =>
    Object.entries(labels ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([key, value]) => ["--label", `${key}=${value}`]);
  const ask = (args: string[]) => {
    calls.push(args);
    for (const fails of broken) {
      const err = fails(args);
      // Like the adapters: a failure names what was run and on what.
      if (err !== null) throw new Error(`${args.slice(0, 2).join(" ")} ${args.at(-1)}: ${err}`);
    }
  };
  const runtime: ContainerRuntime = {
    kind,
    cli: "fake-engine",
    async image(reference) {
      if (!present.has(`image:${reference}`)) {
        ask(["image", "pull", reference]);
        present.set(`image:${reference}`, { labels: {}, state: "ready" });
      }
    },
    async network(name, options = {}) {
      if (present.has(`network:${name}`)) return;
      ask([
        "network",
        "create",
        ...(options.subnet === undefined ? [] : ["--subnet", options.subnet]),
        ...labelArgs(options.labels),
        name,
      ]);
      present.set(`network:${name}`, { labels: options.labels ?? {}, state: "ready" });
    },
    async volume(name, options = {}) {
      if (present.has(`volume:${name}`)) return;
      ask(["volume", "create", ...labelArgs(options.labels), name]);
      present.set(`volume:${name}`, { labels: options.labels ?? {}, state: "ready" });
    },
    async inspectVolume(name) {
      const found = present.get(`volume:${name}`);
      return found ? { name, labels: found.labels } : null;
    },
    async inspectNetwork(name) {
      const found = present.get(`network:${name}`);
      return found ? { name, labels: found.labels } : null;
    },
    async run(spec: RunSpec) {
      const args = ["run", "--detach", "--name", spec.name];
      if (spec.network) args.push("--network", spec.network);
      if (spec.cpus !== undefined) args.push("--cpus", String(spec.cpus));
      if (spec.memoryMb !== undefined) args.push("--memory", `${spec.memoryMb}M`);
      if (spec.user !== undefined) args.push("--user", spec.user);
      if (spec.envFile) args.push("--env-file", spec.envFile);
      for (const publish of spec.publish ?? []) args.push("--publish", publish);
      for (const mount of spec.mounts ?? [])
        args.push("--volume", `${mount.source}:${mount.target}${mount.readOnly === true ? ":ro" : ""}`);
      args.push(...labelArgs(spec.labels), spec.image, ...(spec.command ?? []));
      ask(args);
      present.set(`container:${spec.name}`, {
        labels: spec.labels ?? {},
        state: stopOnRun.includes(spec.name) ? "stopped" : "running",
      });
    },
    async exec(name, argv) {
      ask(["exec", name, ...argv]);
      return { code: 0, out: "", err: "" };
    },
    async imageRemove(references) {
      if (references.length > 0) ask(["image", "rm", ...references]);
      for (const reference of references) present.delete(`image:${reference}`);
    },
    async volumeRemove(names) {
      if (names.length > 0) {
        ask(["volume", "rm", ...names]);
        for (const name of names) present.delete(`volume:${name}`);
      }
    },
    async build(tag, context, options = {}) {
      ask([
        "build",
        "-t",
        tag,
        ...(options.dockerfile === undefined ? [] : ["-f", options.dockerfile]),
        ...labelArgs(options.labels),
        context,
      ]);
      present.set(`image:${tag}`, { labels: options.labels ?? {}, state: "built" });
    },
    async logs(name) {
      ask(["logs", name]);
      return { code: present.has(`container:${name}`) ? 0 : 1, out: output.logs, err: "" };
    },
    async start(name) {
      ask(["start", name]);
      const found = present.get(`container:${name}`);
      if (found) found.state = "running";
    },
    async stop(name) {
      ask(["stop", name]);
      const found = present.get(`container:${name}`);
      if (found) found.state = "stopped";
    },
    async inspect(name) {
      ask(["inspect", name]);
      const found = present.get(`container:${name}`);
      if (!found) return null;
      return { name, running: found.state === "running", labels: found.labels, address: `10.0.0.${name.length}` };
    },
    async remove(name) {
      ask(["rm", name]);
      present.delete(`container:${name}`);
    },
  };
  const host: Host = {
    imageExists: async () => true,
    healthy: async () => {},
    wait: async (what, check) => {
      if (!(await check())) throw new Error(`timed out waiting for ${what}`);
    },
    release: async () => "abc123def456",
    say: (line) => {
      said.push(line);
    },
    syncShellToken: async (databaseUrl, token) => {
      synced.push({ databaseUrl, token });
    },
  };
  return { calls, synced, said, present, broken, host, logs: output, stopOnRun, runtime };
}
const machineOf = (existing: string[] = [], kind: "apple" | "docker" = "apple") => fake(existing, kind);
const runs = (calls: string[][]) => calls.filter((c) => c[0] === "run");
const named = (calls: string[][], name: string) => runs(calls).filter((c) => c.includes(name));

describe("stack names", () => {
  test("every prefix runs on the base network, where the deploy's PostgreSQL lives", () => {
    expect(stackOf({ home, root: "/r", env: {} }).network).toBe("patrol");
    expect(stackOf({ home, root: "/r", prefix: "tracepatrol-smoke", env: {} }).network).toBe("patrol");
  });

  test("containers and volumes follow the prefix; the default prefix is the product's name", () => {
    const d = stackOf({ home, root: "/r", env: {} });
    expect(d.prefix).toBe("tracepatrol");
    expect(d.subnet).toBe(DEFAULT_SUBNET);
    expect(d.containers.gateway).toBe("tracepatrol-gateway");
    expect(d.volumes).toEqual({
      nats: "tracepatrol_nats",
      clickhouse: "tracepatrol_clickhouse",
    });
    expect(d.profile).toBe("standard");
    expect([d.gatewayPort, d.queryPort, d.queryHost]).toEqual([4318, 3202, "127.0.0.1"]);
    expect(() => stackOf({ prefix: "Bad;rm", home, root: "/r", env: {} })).toThrow();
  });

  test("the unit's environment names the query address when no option does", () => {
    const d = stackOf({
      home,
      root: "/r",
      env: { PATROL_TRACEPATROL_HOST: "127.0.0.1", PATROL_TRACEPATROL_PORT: "3111" },
    });
    expect([d.queryPort, d.queryHost]).toEqual([3111, "127.0.0.1"]);
    const forced = stackOf({ home, root: "/r", queryPort: 3300, env: { PATROL_TRACEPATROL_PORT: "3111" } });
    expect(forced.queryPort).toBe(3300);
  });
});

describe("install and run", () => {
  test("install prepares network, volumes and the image without starting anything", async () => {
    const s = stack();
    const m = machineOf();
    await commands(s, m.runtime, m.host).install();
    expect(runs(m.calls)).toEqual([]);
    const secrets = loadSecrets(s.dir);
    const all = JSON.stringify(m.calls);
    for (const secret of [...Object.values(secrets ?? {}), DATABASE_URL]) expect(all).not.toContain(secret);
    const created = m.calls.filter((c) => c[1] === "create");
    expect(created.map((c) => c.at(-1))).toEqual([s.network, s.volumes.nats, s.volumes.clickhouse]);
    for (const call of created) expect(call.join(" ")).toContain(`--label patrol.prefix=${s.prefix}`);
    expect(m.calls.some((c) => c[0] === "build" && c.includes("patrol-tracepatrol:abc123def456"))).toBe(true);
    expect(readFileSync(join(s.dir, "release.json"), "utf8")).toContain("patrol-tracepatrol:abc123def456");
  });

  test("run brings the five containers up, with no secret or DB URL in any argument", async () => {
    const s = stack();
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    m.calls.length = 0;
    await c.ensure();
    expect(runs(m.calls).map((c) => c[c.indexOf("--name") + 1])).toEqual(
      ["nats", "clickhouse", "gateway", "ingester", "query"].map((name) => `${s.prefix}-${name}`),
    );
    const secrets = loadSecrets(s.dir);
    const all = JSON.stringify(m.calls);
    for (const secret of [...Object.values(secrets ?? {}), DATABASE_URL]) expect(all).not.toContain(secret);
    const published = m.calls.flat().filter((a) => /^\d+\.\d+\.\d+\.\d+:/.test(a));
    expect(published).toEqual(["127.0.0.1:4318:4318", "127.0.0.1:3202:3202"]);
    const [clickhouse] = named(m.calls, `${s.prefix}-clickhouse`);
    expect(clickhouse?.join(" ")).toContain("--memory 3072M");
    const [nats] = named(m.calls, `${s.prefix}-nats`);
    expect(nats?.join(" ")).toContain(`--volume ${join(s.dir, "nats")}:/etc/nats:ro`);
    for (const file of ["tracepatrol.yaml", "tracepatrol-secrets.env", "gateway.env", "ingester.env", "query.env"])
      expect(statSync(join(s.dir, file)).mode & 0o777).toBe(0o600);
    const ingester = readFileSync(join(s.dir, "ingester.env"), "utf8");
    expect(ingester).toContain(`nats://10.0.0.${`${s.prefix}-nats`.length}:`);
    expect(ingester).toContain(`PATROL_TRACEPATROL_DATABASE_URL=${CONTAINER_URL}`);
    // Each service gets only what it uses.
    expect(readFileSync(join(s.dir, "gateway.env"), "utf8")).not.toContain("CLICKHOUSE");
    expect(readFileSync(join(s.dir, "nats.env"), "utf8")).not.toContain("POSTGRES");
  });

  test("the settings live in tracepatrol.yaml and the passwords in tracepatrol-secrets.env", async () => {
    const s = stack();
    const m = machineOf();
    await commands(s, m.runtime, m.host).install();
    const document = readFileSync(join(s.dir, "tracepatrol.yaml"), "utf8");
    expect(document).toContain("profile: scale");
    expect(document).toContain("retention_days: 90");
    expect(document).toContain("port: 4318");
    // The query API address is not a file setting: the unit environment carries it.
    expect(document).toContain("PATROL_TRACEPATROL_HOST");
    expect(document).not.toContain("port: 3202");
    const secrets = readFileSync(join(s.dir, "tracepatrol-secrets.env"), "utf8");
    for (const name of [
      "PATROL_TRACEPATROL_DATABASE_URL",
      "PATROL_TRACEPATROL_NATS_PASSWORD",
      "PATROL_TRACEPATROL_CLICKHOUSE_PASSWORD",
    ])
      expect(secrets).toContain(`${name}=`);
    expect(document).not.toContain("PASSWORD");
    expect(secrets).not.toContain("retention_days");
  });

  test("standard profile runs gateway and query only using PATROL_TRACEPATROL_DATABASE_URL", async () => {
    const s = stack({ profile: "standard" });
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await c.ensure();
    expect(runs(m.calls).map((c) => c[c.indexOf("--name") + 1])).toEqual(
      ["gateway", "query"].map((name) => `${s.prefix}-${name}`),
    );
    expect(m.present.has(`volume:${s.volumes.nats}`)).toBe(false);
    expect(m.present.has(`volume:${s.volumes.clickhouse}`)).toBe(false);
    const gateway = readFileSync(join(s.dir, "gateway.env"), "utf8");
    expect(gateway).toContain("TRACEPATROL_PROFILE=standard");
    expect(gateway).toContain(`PATROL_TRACEPATROL_DATABASE_URL=${CONTAINER_URL}`);
    expect(gateway).not.toContain("NATS");
    expect(readFileSync(join(s.dir, "query.env"), "utf8")).toContain(
      `PATROL_TRACEPATROL_DATABASE_URL=${CONTAINER_URL}`,
    );
    expect(readFileSync(join(s.dir, "query.env"), "utf8")).toContain("PATROL_TRACEPATROL_PORT=3202");
    expect(readFileSync(join(s.dir, "query.env"), "utf8")).toContain("PATROL_TRACEPATROL_HOST=0.0.0.0");
    expect(readFileSync(join(s.dir, "gateway.env"), "utf8")).toContain("HOST=0.0.0.0");
    expect(readFileSync(join(s.dir, "query.env"), "utf8")).not.toContain("CLICKHOUSE");
    expect(existsSync(join(s.dir, "ingester.env"))).toBe(false);
  });

  test("missing PATROL_TRACEPATROL_DATABASE_URL fails cleanly without touching containers or volumes", async () => {
    const prev = process.env.PATROL_TRACEPATROL_DATABASE_URL;
    delete process.env.PATROL_TRACEPATROL_DATABASE_URL;
    try {
      const s = stack({ profile: "standard", databaseUrl: undefined });
      const m = machineOf();
      await expect(commands(s, m.runtime, m.host).install()).rejects.toThrow("PATROL_TRACEPATROL_DATABASE_URL");
      expect(runs(m.calls)).toEqual([]);
    } finally {
      if (prev !== undefined) process.env.PATROL_TRACEPATROL_DATABASE_URL = prev;
    }
  });

  test("scale profile runs nats, clickhouse and the ingester as well", async () => {
    const s = stack({ profile: "scale" });
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await c.ensure();
    expect(runs(m.calls).map((c) => c[c.indexOf("--name") + 1])).toEqual(
      ["nats", "clickhouse", "gateway", "ingester", "query"].map((name) => `${s.prefix}-${name}`),
    );
    expect(readFileSync(join(s.dir, "ingester.env"), "utf8")).toContain("TRACEPATROL_PROFILE=scale");
    expect(m.present.has(`volume:${s.volumes.nats}`)).toBe(true);
  });

  test("the unit's environment names the address the stack publishes", async () => {
    const s = stack({
      profile: "standard",
      env: { PATROL_TRACEPATROL_HOST: "127.0.0.1", PATROL_TRACEPATROL_PORT: "3111" },
    });
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await c.ensure();
    const [query] = named(m.calls, s.containers.query);
    expect(query?.join(" ")).toContain("--publish 127.0.0.1:3111:3202");
  });

  test("a port that is not a port is refused before anything is asked", () => {
    expect(() => stack({ env: { PATROL_TRACEPATROL_PORT: "3111; rm" } })).toThrow("PATROL_TRACEPATROL_PORT");
    expect(() => stack({ env: { PATROL_TRACEPATROL_HOST: "bad host" } })).toThrow("PATROL_TRACEPATROL_HOST");
  });

  test("watch answers with the service that stopped running", async () => {
    const s = stack({ profile: "standard" });
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await c.ensure();
    const query = m.present.get(`container:${s.containers.query}`);
    if (!query) throw new Error("the stack is not up");
    query.state = "exited";
    expect(await c.watch(1)).toContain(s.containers.query);
  });

  test("upgrade on a stack that is down only prepares; the unit comes up with the new image", async () => {
    const s = stack();
    const m = machineOf();
    let release = "aaaaaaaaaaaa";
    const host = { ...m.host, release: async () => release };
    const c = commands(s, m.runtime, host);
    await c.install();
    release = "bbbbbbbbbbbb";
    m.calls.length = 0;
    await c.upgrade();
    expect(runs(m.calls)).toEqual([]);
    expect(readFileSync(join(s.dir, "release.json"), "utf8")).toContain("patrol-tracepatrol:bbbbbbbbbbbb");
    await c.ensure();
    const [query] = named(m.calls, s.containers.query);
    expect(query?.join(" ")).toContain("patrol-tracepatrol:bbbbbbbbbbbb");
  });

  test("never over an existing stack", async () => {
    const s = stack();
    const m = machineOf([`container:${s.prefix}-gateway`]);
    await expect(commands(s, m.runtime, m.host).install()).rejects.toThrow("not part of this installation");
    expect(runs(m.calls)).toEqual([]);
  });

  test("install converges: a second one builds nothing and keeps the record, including the previous image", async () => {
    const s = stack();
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    const file = join(s.dir, "release.json");
    const first = JSON.parse(readFileSync(file, "utf8")) as { image: string; previous: string | null };
    writeFileSync(file, JSON.stringify({ image: first.image, previous: "patrol-tracepatrol:010101010101" }));
    const before = m.calls.length;
    await c.install();
    const second = m.calls.slice(before);
    expect(second.filter((call) => call[0] === "build")).toEqual([]);
    // The rollback target of an installation that is already there is not erased by installing again.
    expect(readFileSync(file, "utf8")).toBe(
      JSON.stringify({ image: first.image, previous: "patrol-tracepatrol:010101010101" }),
    );
    expect(second.filter((call) => call[0] === "run")).toEqual([]);
  });

  test("install builds again when the engine no longer has the image the record names", async () => {
    const s = stack();
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    const file = join(s.dir, "release.json");
    const first = JSON.parse(readFileSync(file, "utf8")) as { image: string };
    // The image of a prepared installation disappeared from the engine: the stack would come up on nothing.
    m.host.imageExists = async () => false;
    const before = m.calls.length;
    await c.install();
    expect(m.calls.slice(before).filter((call) => call[0] === "build")).toHaveLength(1);
    expect((JSON.parse(readFileSync(file, "utf8")) as { image: string }).image).toBe(first.image);
  });

  test("a volume of the same name is kept, not re-created", async () => {
    const s = stack();
    const m = machineOf();
    m.present.set(`volume:${s.volumes.clickhouse}`, { labels: { "patrol.prefix": s.prefix }, state: "ready" });
    await commands(s, m.runtime, m.host).install();
    expect(m.calls.some((c) => c[0] === "volume" && c[1] === "create" && c.includes(s.volumes.clickhouse))).toBe(false);
  });

  test("passwords are kept, so the volumes of a removed stack open again", async () => {
    const s = stack();
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    const before = loadSecrets(s.dir);
    await c.teardown({ volumes: false });
    await c.install();
    expect(loadSecrets(s.dir)).toEqual(before as NonNullable<typeof before>);
  });

  test("a secrets file others can read is refused", async () => {
    const s = stack();
    const m = machineOf();
    await commands(s, m.runtime, m.host).install();
    chmodSync(join(s.dir, "tracepatrol-secrets.env"), 0o644);
    expect(() => loadSecrets(s.dir)).toThrow("chmod 600");
  });
});

describe("running stack", () => {
  const installed = async () => {
    const s = stack();
    const m = machineOf();
    let release = "aaaaaaaaaaaa";
    const host = { ...m.host, release: async () => release };
    const c = commands(s, m.runtime, host);
    await c.install();
    await c.ensure();
    return {
      s,
      m,
      c,
      next: (to: string) => {
        release = to;
      },
    };
  };
  const images = (calls: string[][]) =>
    runs(calls)
      .flat()
      .filter((a) => a.startsWith("patrol-tracepatrol:"));

  test("start recreates the stateless services with the addresses of now", async () => {
    const { s, m, c } = await installed();
    for (const store of ["nats", "clickhouse"] as const) {
      const found = m.present.get(`container:${s.containers[store]}`);
      if (found) found.state = "stopped";
    }
    m.calls.length = 0;
    await c.start();
    expect(m.calls.filter((a) => a[0] === "start").map((a) => a[1])).toEqual([
      s.containers.nats,
      s.containers.clickhouse,
    ]);
    expect(runs(m.calls).map((a) => a[a.indexOf("--name") + 1])).toEqual([
      s.containers.gateway,
      s.containers.ingester,
      s.containers.query,
    ]);
  });

  test("upgrade replaces only the services, and rollback brings the previous image back", async () => {
    const { m, c, next } = await installed();
    next("bbbbbbbbbbbb");
    m.calls.length = 0;
    await c.upgrade();
    expect(images(m.calls)).toEqual(Array(3).fill("patrol-tracepatrol:bbbbbbbbbbbb"));
    m.calls.length = 0;
    await c.rollback();
    expect(images(m.calls)).toEqual(Array(3).fill("patrol-tracepatrol:aaaaaaaaaaaa"));
    expect(m.calls.some((a) => a[0] === "volume")).toBe(false);
    expect(m.calls.some((a) => a[0] === "build")).toBe(false);
  });

  test("a network that went away is made again on the next up", async () => {
    const { s, m, c, next } = await installed();
    m.present.delete(`network:${s.network}`);
    next("cccccccccccc");
    m.calls.length = 0;
    await c.start();
    expect(m.calls.some((a) => a[0] === "network" && a[1] === "create" && a.includes(s.subnet ?? ""))).toBe(true);
    expect(runs(m.calls).map((a) => a[a.indexOf("--name") + 1])).toContain(s.containers.query);
  });

  test("teardown keeps volumes and passwords unless told otherwise", async () => {
    const { s, m, c } = await installed();
    m.calls.length = 0;
    await c.teardown({ volumes: false });
    expect(m.calls.some((a) => a[0] === "volume")).toBe(false);
    expect(loadSecrets(s.dir)).not.toBeNull();
    await expect(c.teardown({ volumes: true })).rejects.toThrow("--confirm");
    expect(loadSecrets(s.dir)).not.toBeNull();
  });

  test("teardown erases volumes only with a separate --confirm", async () => {
    const { s, m, c } = await installed();
    await expect(c.teardown({ volumes: true })).rejects.toThrow("--confirm");
    expect(m.present.has(`container:${s.containers.query}`)).toBe(true);
    m.calls.length = 0;
    await c.teardown({ volumes: true, confirm: true });
    expect(m.calls.some((a) => a[0] === "volume" && a[1] === "rm" && a.includes(s.volumes.nats))).toBe(true);
    expect(loadSecrets(s.dir)).toBeNull();
  });
});

describe("readiness on the machine", () => {
  test("a store is asked from inside its container: the machine may not reach its network", () => {
    expect(readiness("nats")).toEqual(["sh", "-c", "nc -z -w 2 127.0.0.1 4222"]);
    expect(readiness("clickhouse").join(" ")).toContain("127.0.0.1:8123/ping");
  });

  test("teardown asks to remove only what is there", async () => {
    const s = stack();
    const m = machineOf();
    await commands(s, m.runtime, m.host).teardown({ volumes: true, confirm: true });
    expect(m.calls.filter((a) => ["rm", "delete"].includes(a[0] ?? ""))).toEqual([]);
  });
});

describe("only what this installation made is touched", () => {
  const removals = (calls: string[][]) =>
    calls.filter((c) => ["stop", "rm", "delete"].includes(c[0] ?? "") || c[1] === "rm");

  test("everything created is marked with the prefix", async () => {
    const s = stack();
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await c.ensure();
    const created = m.calls.filter((c) => c[0] === "run" || c[1] === "create" || c[0] === "build");
    expect(created.length).toBe(9);
    for (const call of created) expect(call.join(" ")).toContain(`--label patrol.prefix=${s.prefix}`);
  });

  test("teardown and stop refuse somebody else's container of the same name, touching nothing", async () => {
    const s = stack();
    const m = machineOf([`container:${s.containers.nats}`]);
    const c = commands(s, m.runtime, m.host);
    await expect(c.teardown({ volumes: true, confirm: true })).rejects.toThrow("not part of this installation");
    await expect(c.stop()).rejects.toThrow("not part of this installation");
    expect(removals(m.calls)).toEqual([]);
  });

  test("an answer that is not 'not found' is a failure, never an absence", async () => {
    const m = machineOf();
    m.broken.push((args) => (args.includes("inspect") ? "Error: connection refused" : null));
    await expect(commands(stack(), m.runtime, m.host).teardown({ volumes: true, confirm: true })).rejects.toThrow(
      "connection refused",
    );
  });

  test("never over data of its own whose passwords are lost", async () => {
    const s = stack();
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await c.teardown({ volumes: false });
    rmSync(join(s.dir, "tracepatrol-secrets.env"));
    await expect(c.install()).rejects.toThrow("passwords");
  });

  test("a volume that cannot be removed keeps the passwords and is an error", async () => {
    const s = stack();
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await c.ensure();
    m.broken.push((args) =>
      args[0] === "volume" && args[1] === "rm" && args.includes(s.volumes.clickhouse) ? "Error: volume in use" : null,
    );
    await expect(c.teardown({ volumes: true, confirm: true })).rejects.toThrow(s.volumes.clickhouse);
    expect(loadSecrets(s.dir)).not.toBeNull();
  });
});

describe("a change of version that fails half way", () => {
  const setup = async () => {
    const s = stack();
    const m = machineOf();
    let release = "aaaaaaaaaaaa";
    const host = { ...m.host, release: async () => release };
    const c = commands(s, m.runtime, host);
    await c.install();
    await c.ensure();
    release = "bbbbbbbbbbbb";
    const ingester = (image: string) => (args: string[]) =>
      args[0] === "run" && args.includes(s.containers.ingester) && args.includes(image) ? "Error: no space left" : null;
    const running = () =>
      new Map(
        runs(m.calls).map((a) => [a[a.indexOf("--name") + 1], a.find((x) => x.startsWith("patrol-tracepatrol:"))]),
      );
    return { s, m, c, ingester, running };
  };

  test("every service goes back to the recorded version", async () => {
    const { s, m, c, ingester, running } = await setup();
    m.broken.push(ingester("patrol-tracepatrol:bbbbbbbbbbbb"));
    await expect(c.upgrade()).rejects.toThrow("back on patrol-tracepatrol:aaaaaaaaaaaa");
    for (const name of [s.containers.gateway, s.containers.ingester, s.containers.query]) {
      expect(running().get(name)).toBe("patrol-tracepatrol:aaaaaaaaaaaa");
      expect(m.present.has(`container:${name}`)).toBe(true);
    }
    expect(readFileSync(join(s.dir, "release.json"), "utf8")).toContain("aaaaaaaaaaaa");
  });

  test("failure on query during upgrade reverts all three services", async () => {
    const { s, m, c, running } = await setup();
    m.broken.push((args) =>
      args[0] === "run" && args.includes(s.containers.query) && args.includes("patrol-tracepatrol:bbbbbbbbbbbb")
        ? "Error: query failed"
        : null,
    );
    await expect(c.upgrade()).rejects.toThrow("back on patrol-tracepatrol:aaaaaaaaaaaa");
    for (const name of [s.containers.gateway, s.containers.ingester, s.containers.query]) {
      expect(running().get(name)).toBe("patrol-tracepatrol:aaaaaaaaaaaa");
    }
  });

  test("when going back fails too, it says what to run", async () => {
    const { m, c, ingester } = await setup();
    m.broken.push(ingester("patrol-tracepatrol:bbbbbbbbbbbb"), ingester("patrol-tracepatrol:aaaaaaaaaaaa"));
    await expect(c.upgrade()).rejects.toThrow("run start");
  });
});

describe("saying what is really running", () => {
  test("run fails when the ingester is not up", async () => {
    const s = stack();
    const m = machineOf();
    m.stopOnRun.push(s.containers.ingester);
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await expect(c.ensure()).rejects.toThrow("ingester");
  });

  test("run waits for the ingester's stores, not only for the process", async () => {
    const s = stack();
    const m = machineOf();
    m.logs.logs = '{"event":"ingester.running"}';
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await expect(c.ensure()).rejects.toThrow("ingester");
  });

  test("stop fails while something keeps running", async () => {
    const s = stack();
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await c.ensure();
    m.broken.push((args) => (args[0] === "stop" && args[1] === s.containers.query ? "Error: timeout" : null));
    await expect(c.stop()).rejects.toThrow(s.containers.query);
  });

  test("status names each service as the engine sees it", async () => {
    const s = stack({ profile: "standard" });
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    expect(await c.status()).toEqual([
      `${s.containers.nats} absent`,
      `${s.containers.clickhouse} absent`,
      `${s.containers.gateway} absent`,
      `${s.containers.ingester} absent`,
      `${s.containers.query} absent`,
    ]);
    await c.install();
    await c.ensure();
    expect((await c.status()).filter((line) => line.endsWith("running"))).toHaveLength(2);
  });

  test("backup and restore belong to patrol deploy, not the module stack", async () => {
    const s = stack();
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    expect("backup" in c).toBe(false);
    expect("restore" in c).toBe(false);
  });

  test("a throwaway run builds under tags of its own and knows only those", async () => {
    const m = machineOf();
    const one = throwaway(m.host, m.runtime);
    const two = throwaway(m.host, m.runtime);
    expect(await one.host.release()).not.toBe(await two.host.release());
    expect(await one.host.release()).toStartWith("abc123def456-");
    expect(one.built).toEqual([]);
    await one.runtime.build("patrol-tracepatrol:mine", ".");
    expect(one.built).toEqual(["patrol-tracepatrol:mine"]);
    expect(two.built).toEqual([]);
    await one.runtime.imageRemove(one.built);
    expect(m.calls.some((a) => a[0] === "image" && a[1] === "rm" && a.includes("patrol-tracepatrol:mine"))).toBe(true);
  });
});

test("the stack has no postgres container, index engine, or launchd bridge", async () => {
  const s = stack();
  const m = machineOf();
  await commands(s, m.runtime, m.host).install();
  expect(Object.keys(s.containers)).toEqual(["nats", "clickhouse", "gateway", "ingester", "query"]);
  expect(JSON.stringify(m.calls)).not.toContain("launchctl");
});

test("the loopback database URL becomes the container's view of the base network", () => {
  // docker answers for the container by name on the shared network.
  expect(containerDatabaseUrl(DATABASE_URL, "docker", null)).toBe(
    "postgres://tracepatrol:test-db-secret@patrol-postgres:5432/tracepatrol",
  );
  // apple only routes by the address the engine reports.
  expect(containerDatabaseUrl(DATABASE_URL, "apple", "10.0.0.15")).toBe(CONTAINER_URL);
  // no address and no name to lean on: the base is simply not there.
  expect(() => containerDatabaseUrl(DATABASE_URL, "apple", null)).toThrow("start the base");
  // the published host port is not the port inside the container: it always becomes 5432.
  expect(containerDatabaseUrl("postgres://tracepatrol:s3cr3t@127.0.0.1:5433/tracepatrol", "docker", null)).toBe(
    "postgres://tracepatrol:s3cr3t@patrol-postgres:5432/tracepatrol",
  );
  expect(containerDatabaseUrl("postgres://tracepatrol:s3cr3t@localhost:5433/tracepatrol", "apple", "10.0.0.15")).toBe(
    "postgres://tracepatrol:s3cr3t@10.0.0.15:5432/tracepatrol",
  );
  // a development URL that already names a host passes through untouched, port included.
  expect(containerDatabaseUrl("postgres://u:p@example.com:5433/x", "apple", null)).toBe(
    "postgres://u:p@example.com:5433/x",
  );
});

test("the three networks are distinct and cannot collide", () => {
  const subnets = [DEFAULT_SUBNET, VERIFY_PRODUCER_SUBNET, SMOKE_SUBNET];
  expect(new Set(subnets).size).toBe(3);
  // Two /24 ranges only meet when their address is the same.
  const addresses = subnets.map((cidr) => cidr.replace(/\.0\/24$/, ""));
  expect(new Set(addresses).size).toBe(3);
});

describe("shell credential pairing and purge", () => {
  const withoutEnv = async (work: () => Promise<void>) => {
    const prevDb = process.env.PATROL_TRACEPATROL_DATABASE_URL;
    const prevShell = process.env.PATROL_TRACEPATROL_SHELL_TOKEN;
    delete process.env.PATROL_TRACEPATROL_DATABASE_URL;
    delete process.env.PATROL_TRACEPATROL_SHELL_TOKEN;
    try {
      await work();
    } finally {
      if (prevDb !== undefined) process.env.PATROL_TRACEPATROL_DATABASE_URL = prevDb;
      else delete process.env.PATROL_TRACEPATROL_DATABASE_URL;
      if (prevShell !== undefined) process.env.PATROL_TRACEPATROL_SHELL_TOKEN = prevShell;
      else delete process.env.PATROL_TRACEPATROL_SHELL_TOKEN;
    }
  };

  for (const kind of ["apple", "docker"] as const) {
    test(`install and upgrade read secrets from deploy layout cleanly without leaking under ${kind} runtime`, async () => {
      await withoutEnv(async () => {
        const deployHome = mkdtempSync(join(tmpdir(), "stack-deploy-"));
        try {
          const configDir = join(deployHome, ".config/patrol");
          mkdirSync(configDir, { recursive: true, mode: 0o700 });
          const token1 = randomBytes(32).toString("hex");
          const token2 = randomBytes(32).toString("hex");
          const secretsPath = join(configDir, "tracepatrol-secrets.env");
          writeFileSync(
            secretsPath,
            `PATROL_TRACEPATROL_DATABASE_URL=${DATABASE_URL}\nPATROL_TRACEPATROL_SHELL_TOKEN=${token1}\n`,
            { mode: 0o600 },
          );
          chmodSync(secretsPath, 0o600);

          const s = stackOf({
            home: deployHome,
            root: process.cwd(),
            profile: "standard",
            env: {},
          });
          const m = machineOf([], kind);
          let sha = "111111111111";
          const host: Host = { ...m.host, release: async () => sha };
          const c = commands(s, m.runtime, host);

          await c.install();
          expect(m.synced).toEqual([{ databaseUrl: DATABASE_URL, token: token1 }]);
          await c.ensure();

          // Rotate token in deploy secrets and run upgrade.
          writeFileSync(
            secretsPath,
            `PATROL_TRACEPATROL_DATABASE_URL=${DATABASE_URL}\nPATROL_TRACEPATROL_SHELL_TOKEN=${token2}\n`,
            { mode: 0o600 },
          );
          chmodSync(secretsPath, 0o600);
          sha = "222222222222";
          await c.upgrade();

          expect(m.synced).toEqual([
            { databaseUrl: DATABASE_URL, token: token1 },
            { databaseUrl: DATABASE_URL, token: token2 },
          ]);

          const leaked = JSON.stringify({
            calls: m.calls,
            said: m.said,
            gateway: readFileSync(join(s.dir, "gateway.env"), "utf8"),
            query: readFileSync(join(s.dir, "query.env"), "utf8"),
            release: readFileSync(join(s.dir, "release.json"), "utf8"),
          });
          expect(leaked).not.toContain(token1);
          expect(leaked).not.toContain(token2);
        } finally {
          rmSync(deployHome, { recursive: true, force: true });
        }
      });
    });
  }

  test("purge removes stack containers, volumes and recorded images while leaving other installations untouched", async () => {
    const s = stack({ profile: "scale" });
    const m = machineOf([
      "container:other-query",
      "container:other-nats",
      "volume:other_nats",
      "image:other-app:latest",
      "image:patrol-tracepatrol:otherstack",
    ]);
    let release = "aaaaaaaaaaaa";
    const host: Host = { ...m.host, release: async () => release };
    const c = commands(s, m.runtime, host);
    await c.install();
    await c.ensure();
    release = "bbbbbbbbbbbb";
    await c.upgrade();

    // Missing --confirm refuses without touching anything.
    m.calls.length = 0;
    await expect(c.teardown({ volumes: true })).rejects.toThrow("--confirm");
    expect(m.calls).toEqual([]);
    expect(m.present.has("image:patrol-tracepatrol:aaaaaaaaaaaa")).toBe(true);
    expect(m.present.has("image:patrol-tracepatrol:bbbbbbbbbbbb")).toBe(true);

    // Confirmed purge removes this stack's containers, volumes, recorded images, and config dir files.
    await c.teardown({ volumes: true, confirm: true });
    expect(m.present.has("image:patrol-tracepatrol:aaaaaaaaaaaa")).toBe(false);
    expect(m.present.has("image:patrol-tracepatrol:bbbbbbbbbbbb")).toBe(false);
    for (const container of Object.values(s.containers)) expect(m.present.has(`container:${container}`)).toBe(false);
    for (const volume of Object.values(s.volumes)) expect(m.present.has(`volume:${volume}`)).toBe(false);
    expect(existsSync(join(s.dir, "release.json"))).toBe(false);
    expect(loadSecrets(s.dir)).toBeNull();

    // Unrelated resources and base containers are never removed or mentioned in any removal call.
    expect(m.present.has("container:patrol-postgres")).toBe(true);
    expect(m.present.has("container:other-query")).toBe(true);
    expect(m.present.has("container:other-nats")).toBe(true);
    expect(m.present.has("volume:other_nats")).toBe(true);
    expect(m.present.has("image:other-app:latest")).toBe(true);
    expect(m.present.has("image:patrol-tracepatrol:otherstack")).toBe(true);
    const removalText = JSON.stringify(
      m.calls.filter((call) => ["rm", "delete", "stop"].includes(call[0] ?? "") || call[1] === "rm"),
    );
    for (const untouched of [
      "patrol-postgres",
      "other-query",
      "other-nats",
      "other_nats",
      "other-app:latest",
      "patrol-tracepatrol:otherstack",
    ])
      expect(removalText).not.toContain(untouched);
  });

  test("purge keeps release record if image removal fails", async () => {
    const s = stack({ profile: "standard" });
    const m = machineOf();
    const c = commands(s, m.runtime, m.host);
    await c.install();
    await c.ensure();
    m.broken.push((args) => (args[0] === "image" && args[1] === "rm" ? "Error: image in use" : null));
    await expect(c.teardown({ volumes: true, confirm: true })).rejects.toThrow("image in use");
    expect(existsSync(join(s.dir, "release.json"))).toBe(true);
  });
});

test("verify waits for a health that comes up after the first try", async () => {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => (++calls < 3 ? new Response("starting", { status: 503 }) : new Response("ok")),
  });
  try {
    const env = { PATROL_TRACEPATROL_PORT: String(server.port) };
    expect(await checkHealth(env, { attempts: 5, pauseMs: 10 })).toContain("healthy");
    expect(calls).toBe(3);
    calls = -100;
    await expect(checkHealth(env, { attempts: 2, pauseMs: 10 })).rejects.toThrow("health did not answer");
  } finally {
    server.stop(true);
  }
});

describe("the user a container runs as", () => {
  test("on docker the apps are the user that installs, and the stores keep the user of their own image", async () => {
    const s = stack();
    const m = machineOf([], "docker");
    const c = commands(s, m.runtime, m.host);
    await c.install();
    m.calls.length = 0;
    await c.ensure();
    const uid = `${process.getuid?.()}:${process.getgid?.()}`;
    // The apps are this module's own image: nothing inside them belongs to anybody else.
    for (const app of ["gateway", "ingester", "query"]) {
      const [run] = named(m.calls, `${s.prefix}-${app}`);
      expect([app, run?.join(" ")]).toEqual([app, expect.stringContaining(`--user ${uid}`)]);
    }
    // The stores are images of their own, over volumes the engine fills from the image: their user is theirs.
    for (const store of ["nats", "clickhouse"]) {
      const [run] = named(m.calls, `${s.prefix}-${store}`);
      expect([store, run?.join(" ")]).toEqual([store, expect.not.stringContaining("--user")]);
    }
  });

  test("on the Apple runtime nothing is asked: it maps the host's users into the container itself", async () => {
    const s = stack();
    const m = machineOf([], "apple");
    const c = commands(s, m.runtime, m.host);
    await c.install();
    m.calls.length = 0;
    await c.ensure();
    expect(runs(m.calls).length).toBe(5);
    expect(JSON.stringify(m.calls)).not.toContain("--user");
  });
});

test("namespace resolves isolated resources and explicit public ports without changing the default", () => {
  const plain = stackOf({ home, root: "/r", env: {} });
  expect([plain.prefix, plain.network, plain.subnet, plain.gatewayPort, plain.queryPort]).toEqual([
    "tracepatrol",
    "patrol",
    DEFAULT_SUBNET,
    4318,
    3202,
  ]);
  const isolated = stackOf({
    home,
    root: "/r",
    env: { PATROL_NAMESPACE: "ci-a", PATROL_ENDPOINT_OTLP: "55601", PATROL_LISTEN_PORT: "55602" },
  });
  expect([isolated.prefix, isolated.network, isolated.subnet, isolated.gatewayPort, isolated.queryPort]).toEqual([
    "ci-a-tracepatrol",
    "ci-a",
    undefined,
    55601,
    55602,
  ]);
  expect(isolated.containers.gateway).toBe("ci-a-tracepatrol-gateway");
  expect(isolated.volumes.nats).toBe("ci-a-tracepatrol_nats");
  expect(isolated.config).toBe(join(home, ".config/patrol/tracepatrol.yaml"));
  for (const [key, value] of [
    ["PATROL_ENDPOINT_OTLP", "0"],
    ["PATROL_LISTEN_PORT", "65536"],
    ["PATROL_ENDPOINT_OTLP", "1x"],
  ])
    expect(() => stackOf({ home, root: "/r", env: { [key]: value } })).toThrow(key);
});

for (const kind of ["apple", "docker"] as const) {
  test(`${kind}: namespaces keep containers, volumes, networks and images separate on purge`, async () => {
    const idA = `ci-a-${kind}`;
    const idB = `ci-b-${kind}`;
    const a = stack({ prefix: undefined, env: { PATROL_NAMESPACE: idA } });
    const b = stack({ prefix: undefined, env: { PATROL_NAMESPACE: idB } });
    const m = machineOf([], kind);
    for (const id of [idA, idB])
      m.present.set(`container:${id}-postgres`, { labels: { "patrol.prefix": id }, state: "running" });
    const first = commands(a, m.runtime, m.host);
    const second = commands(b, m.runtime, m.host);
    await first.install();
    await first.ensure();
    const startOfSecond = m.calls.length;
    await second.install();
    await second.ensure();
    const before = m.calls.length;
    await second.teardown({ volumes: true, confirm: true });
    expect(m.present.has(`container:${a.containers.gateway}`)).toBe(true);
    expect(m.present.has(`volume:${a.volumes.nats}`)).toBe(true);
    expect(m.present.has(`network:${a.network}`)).toBe(true);
    expect(m.present.has(`image:${idA}-tracepatrol:abc123def456`)).toBe(true);
    const removed = m.calls
      .slice(before)
      .filter((call) => call[0] === "image" && call[1] === "rm")
      .flat();
    expect(removed).toContain(`${idB}-tracepatrol:abc123def456`);
    expect(removed.some((value) => value.startsWith(`${idA}-tracepatrol:`))).toBe(false);
    const touched = m.calls.slice(startOfSecond).flat().join("\n");
    for (const name of [
      a.network,
      ...Object.values(a.containers),
      ...Object.values(a.volumes),
      `${idA}-tracepatrol:abc123def456`,
    ])
      expect(touched).not.toContain(name);
  });
}

test("a stack with no namespace refuses a homonym with no label of its own, and nothing is changed", async () => {
  for (const resource of ["network", "volume"] as const) {
    const s = stack();
    const m = machineOf();
    const name = resource === "network" ? s.network : s.volumes.nats;
    m.present.set(`${resource}:${name}`, { labels: {}, state: "ready" });
    await expect(commands(s, m.runtime, m.host).install()).rejects.toThrow("not part of this installation");
    expect(m.calls.some((call) => call[0] === "build" || call[1] === "create")).toBe(false);
  }
});

test("an isolated stack refuses foreign or unlabelled volumes and networks before changing them", async () => {
  const labelsToTry: Record<string, string>[] = [{ "patrol.prefix": "ci-b" }, {}];
  for (const resource of ["network", "volume"] as const) {
    for (const labels of labelsToTry) {
      const s = stack({ prefix: undefined, env: { PATROL_NAMESPACE: "ci-a" } });
      const m = machineOf();
      const name = resource === "network" ? s.network : s.volumes.nats;
      m.present.set(`${resource}:${name}`, { labels, state: "ready" });
      await expect(commands(s, m.runtime, m.host).install()).rejects.toThrow("not part of this installation");
      expect(m.calls.some((call) => call[0] === "build" || call[1] === "create")).toBe(false);
    }
  }
});

test("a namespaced stack never runs or removes an image belonging to another namespace", async () => {
  const id = `ci-image-${crypto.randomUUID().slice(0, 6)}`;
  const s = stack({ prefix: undefined, env: { PATROL_NAMESPACE: id } });
  const m = machineOf();
  const c = commands(s, m.runtime, m.host);
  await c.install();
  const release = join(s.dir, "release.json");
  writeFileSync(release, JSON.stringify({ image: "ci-other-tracepatrol:deadbeef", previous: null }));
  await expect(c.ensure()).rejects.toThrow("image is not part of this installation");
  await expect(c.releaseImages(["ci-other-tracepatrol:deadbeef"])).rejects.toThrow(
    "image is not part of this installation",
  );
  expect(m.calls.some((call) => call[0] === "run" || (call[0] === "image" && call[1] === "rm"))).toBe(false);
});

test("the namespaced services publish the selected host ports and reach their own database", async () => {
  const namespace = `ci-port-${crypto.randomUUID().slice(0, 6)}`;
  const s = stack({
    prefix: undefined,
    env: { PATROL_NAMESPACE: namespace, PATROL_ENDPOINT_OTLP: "55601", PATROL_LISTEN_PORT: "55602" },
  });
  const m = machineOf([], "docker");
  m.present.set(`container:${namespace}-postgres`, { labels: { "patrol.prefix": namespace }, state: "running" });
  const c = commands(s, m.runtime, m.host);
  await c.install();
  await c.ensure();
  expect(named(m.calls, s.containers.gateway).some((call) => call.includes("127.0.0.1:55601:4318"))).toBe(true);
  expect(named(m.calls, s.containers.query).some((call) => call.includes("127.0.0.1:55602:3202"))).toBe(true);
  expect(readFileSync(join(s.dir, "query.env"), "utf8")).toContain(`@${namespace}-postgres:5432/tracepatrol`);
});

test("verify refuses an invalid explicit listen port before connecting", async () => {
  await expect(checkHealth({ PATROL_LISTEN_PORT: "bad" }, { attempts: 1, pauseMs: 0 })).rejects.toThrow(
    "PATROL_LISTEN_PORT",
  );
});
