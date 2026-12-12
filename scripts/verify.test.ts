/// <reference types="bun-types" />
/** `bun run verify`: the environment of the unit is the main path; the installed record is the fallback. */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

const ask = async (env: Record<string, string | undefined>): Promise<number> => {
  const child = Bun.spawn([process.execPath, join(ROOT, "scripts/stack.ts"), "verify"], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "ignore",
  });
  return child.exited;
};

test("verify passes on the health route of the environment address", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => (new URL(request.url).pathname === "/health" ? new Response("ok") : new Response("no")),
  });
  try {
    expect(await ask({ PATROL_TRACEPATROL_HOST: "127.0.0.1", PATROL_TRACEPATROL_PORT: String(server.port) })).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("verify fails when health does not answer", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("down", { status: 503 }) });
  try {
    expect(
      await ask({
        PATROL_TRACEPATROL_HOST: "127.0.0.1",
        PATROL_TRACEPATROL_PORT: String(server.port),
        PATROL_TRACEPATROL_VERIFY_ATTEMPTS: "1",
      }),
    ).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("without the environment, the installed record answers for the address", async () => {
  const box = mkdtempSync(join(tmpdir(), "stack-verify-"));
  const installed = join(box, ".patrol", "installed");
  mkdirSync(installed, { recursive: true });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  writeFileSync(join(installed, "tracepatrol.json"), JSON.stringify({ url: `http://127.0.0.1:${server.port}` }));
  try {
    const env: Record<string, string | undefined> = { ...process.env, HOME: box };
    delete env.PATROL_TRACEPATROL_PORT;
    delete env.PATROL_TRACEPATROL_HOST;
    expect(await ask(env)).toBe(0);
  } finally {
    server.stop(true);
    rmSync(box, { recursive: true, force: true });
  }
});
