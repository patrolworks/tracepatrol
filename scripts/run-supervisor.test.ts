/// <reference types="bun-types" />
/**
 * The unit's supervisor, as the platform runs it: `bun run stack run` with a fake engine binary on the
 * PATH and the address in the environment. It publishes from the env, stays in the foreground, and on a signal
 * it stops the stack's containers and leaves 0.
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PREFIX = "tsup";

test("run publishes the unit's address, stays, and stops the stack on a signal", async () => {
  const box = mkdtempSync(join(tmpdir(), "stack-run-"));
  const bin = join(box, "bin");
  const home = join(box, "home");
  const dir = join(home, ".config/tracepatrol", PREFIX);
  const log = join(box, "container.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(bin, "container"),
    [
      "#!/bin/sh",
      `echo "$*" >> "${log}"`,
      'if [ "$1" = "inspect" ] || [ "$2" = "inspect" ]; then',
      `  printf '[{"configuration":{"labels":{"patrol.prefix":"${PREFIX}"}},"status":{"state":"running","networks":[{"ipv4Address":"10.0.0.9/24"}]}}]'`,
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "container"), 0o755);
  writeFileSync(join(dir, "tracepatrol.yaml"), "tracepatrol:\n  profile: standard\n");
  writeFileSync(join(dir, "release.json"), JSON.stringify({ image: "patrol-tracepatrol:testsha", previous: null }));
  writeFileSync(join(dir, "tracepatrol-secrets.env"), "PATROL_TRACEPATROL_DATABASE_URL=postgres://x@127.0.0.1/y\n", {
    mode: 0o600,
  });
  const health = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => (new URL(request.url).pathname === "/health" ? new Response("ok") : new Response("no")),
  });
  const child = Bun.spawn(
    [
      process.execPath,
      join(ROOT, "scripts/stack.ts"),
      // The fake binary is `container`: `auto` would pick docker on the Linux runner of CI.
      "--runtime",
      "apple",
      "--prefix",
      PREFIX,
      "--gateway-port",
      String(health.port),
      "run",
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        HOME: home,
        // CI sets this one, and the configuration folder follows it; the test needs the one under its own home.
        XDG_CONFIG_HOME: join(home, ".config"),
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        PATROL_TRACEPATROL_HOST: "127.0.0.1",
        PATROL_TRACEPATROL_PORT: String(health.port),
      },
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  try {
    const asked = async (text: string): Promise<boolean> => {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const file = Bun.file(log);
        if ((await file.exists()) && (await file.text()).includes(text)) return true;
        await Bun.sleep(100);
      }
      return false;
    };
    expect(await asked(`--publish 127.0.0.1:${health.port}:3202`)).toBe(true);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    const lines = readFileSync(log, "utf8");
    for (const name of ["gateway", "query"]) expect(lines.includes(`stop ${PREFIX}-${name}`)).toBe(true);
  } finally {
    health.stop(true);
    child.kill("SIGKILL");
    rmSync(box, { recursive: true, force: true });
  }
}, 30_000);
