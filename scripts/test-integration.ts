#!/usr/bin/env bun
/**
 * Runs the `*.integration.test.ts` files against throwaway NATS and ClickHouse containers plus `PATROL_TEST_POSTGRES_URL`:
 * new names, free ports on 127.0.0.1 and passwords made for this run. Never touches an installation. Extra arguments
 * go to `bun test` as file filters.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { engine } from "./machine";

const postgresUrl = process.env.PATROL_TEST_POSTGRES_URL;
if (!postgresUrl) {
  console.error(
    "Start a disposable PostgreSQL 17 container as described in README.md, then set PATROL_TEST_POSTGRES_URL to its administrative URL.",
  );
  process.exit(1);
}

const root = join(import.meta.dir, "..");
const run = `tracepatrol-test-${randomBytes(4).toString("hex")}`;
const secret = () => `p${randomBytes(18).toString("hex")}`;
const user = "tracepatrol";

function freePort(): number {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const { port } = server;
  server.stop(true);
  return port;
}

const nats = { name: `${run}-nats`, port: freePort(), password: secret() };
const clickhouse = {
  name: `${run}-clickhouse`,
  port: freePort(),
  password: secret(),
};
const names = [nats.name, clickhouse.name];

const runtime = engine("docker");
const box = mkdtempSync(join(tmpdir(), "tracepatrol-test-"));
/** The port gives a container its environment through a private file: no password is ever an argument. */
const envFile = (name: string, values: Record<string, string>): string => {
  const path = join(box, `${name}.env`);
  writeFileSync(
    path,
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
    { mode: 0o600 },
  );
  return path;
};

async function ready(what: string, check: () => Promise<boolean>) {
  for (let i = 0; i < 240; i++) {
    if (await check().catch(() => false)) return;
    await Bun.sleep(250);
  }
  throw new Error(`${what} did not become ready`);
}

const remove = async () => {
  for (const name of names) await runtime.remove(name).catch(() => undefined);
  rmSync(box, { recursive: true, force: true });
};
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => void remove().then(() => process.exit(130)));

let code = 1;
try {
  await runtime.image("nats:2-alpine");
  await runtime.run({
    name: nats.name,
    image: "nats:2-alpine",
    envFile: envFile("nats", { NATS_USER: user, NATS_PASSWORD: nats.password }),
    publish: [`127.0.0.1:${nats.port}:4222`],
    mounts: [{ source: join(root, "deployment/nats.conf"), target: "/etc/nats/nats.conf", readOnly: true }],
    command: ["-c", "/etc/nats/nats.conf"],
  });
  await runtime.image("clickhouse/clickhouse-server:25.8-alpine");
  await runtime.run({
    name: clickhouse.name,
    image: "clickhouse/clickhouse-server:25.8-alpine",
    envFile: envFile("clickhouse", {
      CLICKHOUSE_USER: user,
      CLICKHOUSE_PASSWORD: clickhouse.password,
      CLICKHOUSE_DB: "tracepatrol",
    }),
    publish: [`127.0.0.1:${clickhouse.port}:8123`],
  });
  await ready("nats", async () => {
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: nats.port,
      socket: { data() {} },
    });
    socket.end();
    return true;
  });
  await ready("clickhouse", async () => (await fetch(`http://127.0.0.1:${clickhouse.port}/ping`)).ok);

  const filters = process.argv.slice(2);
  const result = await $`bun test --timeout 60000 ${filters.length ? filters : ["integration.test"]}`
    .cwd(root)
    .env({
      ...process.env,
      PATROL_TEST_POSTGRES_URL: postgresUrl,
      TRACEPATROL_TEST_NATS_URL: `nats://127.0.0.1:${nats.port}`,
      TRACEPATROL_TEST_NATS_USER: user,
      TRACEPATROL_TEST_NATS_PASSWORD: nats.password,
      TRACEPATROL_TEST_NATS_CONTAINER: nats.name,
      TRACEPATROL_TEST_CLICKHOUSE_URL: `http://127.0.0.1:${clickhouse.port}`,
      TRACEPATROL_TEST_CLICKHOUSE_USER: user,
      TRACEPATROL_TEST_CLICKHOUSE_PASSWORD: clickhouse.password,
      TRACEPATROL_TEST_CLICKHOUSE_CONTAINER: clickhouse.name,
    })
    .nothrow();
  code = result.exitCode;
} finally {
  await remove();
}
process.exit(code);
