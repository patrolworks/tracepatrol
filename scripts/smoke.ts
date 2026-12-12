#!/usr/bin/env bun
import { rmSync } from "node:fs";
/**
 * The whole life of an installation, on a throwaway stack: its own prefix, network and ports, no memory index, all
 * removed at the end. The token stays in memory and is never printed. Never touches another stack.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { commands } from "./commands";
import { engine, machine, throwaway } from "./machine";
import { SMOKE_SUBNET, stackOf } from "./stack";

const root = join(import.meta.dir, "..");
const stack = stackOf({
  home: homedir(),
  root,
  prefix: "tracepatrol-smoke",
  profile: "scale",
  subnet: SMOKE_SUBNET,
  databaseUrl: process.env.PATROL_TRACEPATROL_DATABASE_URL,
  gatewayPort: 14318,
  queryPort: 13202,
});
const real = machine(root);
const { host, runtime, built, next } = throwaway(real, engine());
const c = commands(stack, runtime, host);
const SCOPE = "smoke-repo";
const gateway = `http://127.0.0.1:${stack.gatewayPort}`;
const query = `http://127.0.0.1:${stack.queryPort}`;

const started = Date.now();
const step = (line: string) =>
  console.log(`${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s  ${line}`);
const expect = (what: string, ok: boolean) => {
  if (!ok) throw new Error(`smoke failed: ${what}`);
  step(`ok  ${what}`);
};

async function admin(...args: string[]): Promise<string> {
  const result = await c.admin(args, {});
  if (result.code !== 0) throw new Error(`admin ${args[0]} ${args[1]} failed`);
  return result.out.trim();
}

let token = "";
const headers = () => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
});

async function sendFixtures() {
  const fixtures = join(root, "contract/fixtures");
  const now = `${Date.now()}000000`;
  let accepted = 0;
  for (const file of [...new Bun.Glob("*.json").scanSync(fixtures)].sort()) {
    let text = (await Bun.file(join(fixtures, file)).text()).replaceAll("patrol-acme_calc", SCOPE);
    if (file === "metrics.json") text = text.replaceAll('"1795836042000000000"', `"${now}"`);
    const { signal, body } = JSON.parse(text);
    const response = await fetch(`${gateway}/v1/${signal}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(body),
    });
    if (response.status === 200 && (await response.text()) === "{}") accepted += 1;
  }
  expect(`all ten fixtures accepted (${accepted})`, accepted === 10);
}

async function tool(name: string, args: object): Promise<Record<string, unknown>> {
  const response = await fetch(`${query}/mcp`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await response.json()) as {
    result?: { structuredContent?: Record<string, unknown> };
  };
  return body.result?.structuredContent ?? {};
}

const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);

async function readAll(label: string) {
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const asks: [string, object, (r: Record<string, unknown>) => boolean][] = [
    ["list_scopes", {}, (r) => count(r.scopes) === 1],
    ["list_sessions", { scope: SCOPE }, (r) => count(r.sessions) === 1],
    ["get_session", { scope: SCOPE, sessionId: "example-host-t5x2k1/P-7" }, (r) => count(r.spans) >= 4],
    ["compare_agents", { scopes: [SCOPE], since: "2026-01-01T00:00:00Z" }, (r) => count(r.groups) === 1],
    [
      "query_metrics",
      {
        scope: SCOPE,
        name: "gen_ai.client.inference.usage.input_tokens",
        stat: "sum",
        since,
      },
      (r) => count(r.series) > 0,
    ],
    [
      "recall_memories",
      { scope: SCOPE, query: "tests check result type", tags: ["phase:plan"] },
      (r) => count(r.memories) > 0,
    ],
  ];
  const deadline = Date.now() + 60_000;
  for (const [name, args, complete] of asks) {
    let ok = false;
    while (!ok && Date.now() < deadline) {
      ok = complete(await tool(name, args).catch(() => ({})));
      if (!ok) await Bun.sleep(1000);
    }
    expect(`${label}: ${name}`, ok);
  }
}

async function smoke() {
  step("install");
  await c.install();
  step("scope and token");
  await admin("scope", "save", SCOPE);
  token = await admin("token", "create", "--principal", "smoke", "--grant", `${SCOPE}:read,write`);
  expect("a token was created", /^cred_[0-9a-f]+\.\S+$/.test(token));
  await sendFixtures();
  await readAll("after install");
  step("stop and start (addresses may change)");
  await c.stop();
  await c.start();
  await readAll("after restart");

  step("upgrade and rollback");
  next("-r2");
  await c.upgrade();
  await sendFixtures();
  await c.rollback();
  next("");
  await readAll("after rollback");

  const status = await admin("streams", "status");
  expect("queue status lists the consumers", status.includes('"telemetry"'));
  expect("nothing is dead", (await admin("streams", "dead")) === "");
}

let code = 0;
try {
  await c.teardown({ volumes: true, confirm: true });
  await smoke();
  step("done");
} catch (error) {
  code = 1;
  console.error((error as Error).message);
  for (const service of ["gateway", "ingester", "query"] as const) {
    console.error(`--- ${service}`);
    const { out } = await runtime.logs(stack.containers[service]);
    console.error(out.split("\n").slice(-12).join("\n"));
  }
} finally {
  step("remove the smoke stack");
  await c.teardown({ volumes: true, confirm: true });
  rmSync(stack.dir, { recursive: true, force: true });
  await runtime.imageRemove(built);
}
process.exit(code);
