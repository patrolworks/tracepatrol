/** The real machine: the runtime port over one CLI, git and the files of this installation. */
import { randomBytes } from "node:crypto";
import { $ } from "bun";
import { type ContainerRuntime, type Result, type RuntimeChoice, runtimeOf } from "../contract/runtime/index.ts";
import { connectPostgres } from "../packages/store-postgres/src/index";
import type { Store } from "./stack";

const TIMEOUT_MS = 180_000;

async function until(what: string, check: () => Promise<boolean>) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!(await check().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(1000);
  }
}

/**
 * One engine command, with nothing of this process's environment beyond the path and the home: the port passes
 * secrets as files, so no password can ride in an argument.
 */
async function execute(argv: readonly string[], options: { stdin?: string; timeoutMs?: number } = {}): Promise<Result> {
  const child = Bun.spawn([...argv], {
    stdin: options.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
      ...(process.env.DOCKER_HOST === undefined ? {} : { DOCKER_HOST: process.env.DOCKER_HOST }),
    },
  });
  const input = child.stdin;
  if (options.stdin !== undefined && input) {
    input.write(options.stdin);
    void input.end();
  }
  const timer = setTimeout(() => child.kill(), options.timeoutMs ?? TIMEOUT_MS);
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  clearTimeout(timer);
  return { code, out, err };
}

/** The engine this installation runs on: `auto` by platform, `apple` or `docker` when the caller says. */
export function engine(choice: RuntimeChoice = "auto"): ContainerRuntime {
  return runtimeOf(choice, execute);
}

/** What a store answers from inside its own container: the machine may not be allowed to reach its network. */
export function readiness(store: Store): string[] {
  const inside = {
    nats: ["sh", "-c", "nc -z -w 2 127.0.0.1 4222"],
    clickhouse: ["wget", "-q", "-O", "-", "http://127.0.0.1:8123/ping"],
  };
  return inside[store];
}

export type Host = {
  healthy(url: string): Promise<void>;
  /** Asks until the check says yes, and throws naming `what` when it never does. */
  wait(what: string, check: () => Promise<boolean>): Promise<void>;
  /** The commit being installed; throws if the tree has changes. */
  release(): Promise<string>;
  say(line: string): void;
  /** Registers or rotates the read-only shell token in PostgreSQL without writing it to disk or logs. */
  syncShellToken(databaseUrl: string, token: string): Promise<void>;
  /**
   * Whether the engine still has this image. The runtime port describes containers, so the check asks the CLI the port
   * named, through the same executor: a prepared installation whose image was removed has to be built again.
   */
  imageExists(reference: string): Promise<boolean>;
};

const answers = async (url: string) => (await fetch(url, { signal: AbortSignal.timeout(5000) })).ok;

export function machine(root: string, runtime: ContainerRuntime = engine()): Host {
  return {
    healthy: (url) => until(url, () => answers(url)),
    async imageExists(reference) {
      return (await execute([runtime.cli, "image", "inspect", reference])).code === 0;
    },
    wait: (what, check) => until(what, check),
    async release() {
      const changes = await $`git -C ${root} status --porcelain`.text();
      if (changes.trim()) throw new Error("the tree has uncommitted changes: an installation runs a commit");
      return (await $`git -C ${root} rev-parse --short=12 HEAD`.text()).trim();
    },
    say: (line) => console.error(line),
    async syncShellToken(databaseUrl: string, token: string) {
      const store = connectPostgres(databaseUrl);
      try {
        await store.migrate();
        await store.syncShellCredential(token, "deploy");
      } finally {
        await store.close();
      }
    },
  };
}

/**
 * A machine for a stack that is thrown away: images under tags no installation has, and the list of those it built,
 * which are the only ones it may remove.
 */
export function throwaway(real: Host, runtime: ContainerRuntime) {
  const mine = `-t${randomBytes(4).toString("hex")}`;
  let step = "";
  const built: string[] = [];
  const host: Host = { ...real, release: async () => `${await real.release()}${mine}${step}` };
  return {
    host,
    built,
    runtime: {
      ...runtime,
      async build(tag: string, context: string, options?: { dockerfile?: string; labels?: Record<string, string> }) {
        await runtime.build(tag, context, options);
        built.push(tag);
      },
    } as ContainerRuntime,
    /** A second image of the same commit, for upgrade and rollback. */
    next: (suffix: string) => {
      step = suffix;
    },
  };
}
