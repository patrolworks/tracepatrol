#!/usr/bin/env bun
/**
 * The real producer against a throwaway stack: its own prefix, network and ports, no memory index, all removed at the
 * end. Runs `scripts/telemetry-sample.ts` of the producer given and compares what the query service answers with what
 * the sample says it sent. The token stays in memory and is never printed.
 *
 *   bun scripts/verify-producer.ts <producer directory>
 */
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { commands } from "./commands";
import { engine, machine, throwaway } from "./machine";
import { stackOf, VERIFY_PRODUCER_SUBNET } from "./stack";

const given = process.argv[2];
if (!given) {
  console.error("usage: bun scripts/verify-producer.ts <producer directory>");
  process.exit(2);
}
const producer = resolve(given);

const root = join(import.meta.dir, "..");
const stack = stackOf({
  home: homedir(),
  root,
  prefix: "tracepatrol-verify",
  subnet: VERIFY_PRODUCER_SUBNET,
  gatewayPort: 14418,
  queryPort: 13302,
});
const real = machine(root);
const { host, runtime, built } = throwaway(real, engine());
const c = commands(stack, runtime, host);
const gateway = `http://127.0.0.1:${stack.gatewayPort}`;
const query = `http://127.0.0.1:${stack.queryPort}/mcp`;
let token = "";

type Expected = {
  scope: string;
  sessionId: string;
  harnesses: {
    harness: string;
    executions: number;
    failures: number;
    inputTokens: number | null;
    outputTokens: number | null;
    toolCalls: number;
    priced: boolean;
    scores: Record<string, number>;
  }[];
  agents: number;
  notes: number;
  events: string[];
  lesson: string;
};
type Row = Record<string, unknown>;

let failed = 0;
const expect = (what: string, got: unknown, wanted: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(wanted);
  if (!ok) failed += 1;
  console.log(ok ? `ok    ${what}` : `FAIL  ${what}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`);
};

async function admin(...args: string[]): Promise<string> {
  const result = await c.admin(args, {});
  if (result.code !== 0) throw new Error(`admin ${args[0]} ${args[1]} failed`);
  return result.out.trim();
}

async function tool(name: string, args: object): Promise<Row> {
  const response = await fetch(query, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await response.json()) as {
    result?: { structuredContent?: Row; content?: { text: string }[] };
  };
  const result = body.result;
  return result?.structuredContent ?? (JSON.parse(result?.content?.[0]?.text ?? "{}") as Row);
}

/** The ingester writes after the gateway answers: ask until the answer is complete, or give up and compare. */
async function until(name: string, args: object, complete: (r: Row) => boolean): Promise<Row> {
  const deadline = Date.now() + 60_000;
  let last: Row = {};
  while (Date.now() < deadline) {
    last = await tool(name, args).catch(() => ({}));
    if (complete(last)) return last;
    await Bun.sleep(1000);
  }
  return last;
}

const list = (value: unknown) => (Array.isArray(value) ? (value as Row[]) : []);

async function sample(): Promise<Expected> {
  const child = Bun.spawn(["bun", "scripts/telemetry-sample.ts"], {
    cwd: producer,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homedir(),
      PATROL_SAMPLE_ENDPOINT: gateway,
      PATROL_SAMPLE_QUERY: query,
      PATROL_SAMPLE_TOKEN: token,
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error("the producer's sample failed");
  return JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as Expected;
}

async function compare(expected: Expected) {
  const { scope } = expected;
  const totals = await until(
    "compare_agents",
    {
      scopes: [scope],
      since: new Date(Date.now() - 86_400_000).toISOString(),
      groupBy: ["patrol.harness"],
    },
    (r) =>
      list(r.groups).reduce((n, g) => n + Number(g.executions), 0) === expected.agents &&
      list(r.groups).reduce((n, g) => n + list(g.scores).reduce((m, s) => m + Number(s.count), 0), 0) ===
        expected.notes,
  );
  for (const wanted of expected.harnesses) {
    const group = list(totals.groups).find((g) => (g.key as Row)["patrol.harness"] === wanted.harness) ?? {};
    for (const field of ["executions", "failures", "inputTokens", "outputTokens", "toolCalls"] as const)
      expect(`${wanted.harness}: ${field}`, group[field], wanted[field]);
    expect(
      `${wanted.harness}: cost where the model has a price`,
      [typeof group.costUsd === "number", group.unpriced],
      [wanted.priced, 0],
    );
    expect(
      `${wanted.harness}: notes`,
      Object.fromEntries(
        list(group.scores)
          .map((s) => [s.name as string, s.count as number] as const)
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
      wanted.scores,
    );
  }

  const session = await until(
    "get_session",
    { scope, sessionId: expected.sessionId, limit: 200 },
    // The notes and the events travel apart: both have to be there.
    (r) => {
      const events = new Set(list(r.logs).map((log) => log.eventName));
      return list(r.evaluations).length === expected.notes && [...expected.events].every((event) => events.has(event));
    },
  );
  const operations = list(session.spans).map((span) => span.operation);
  expect("session: the phase", operations.filter((o) => o === "invoke_workflow").length, 1);
  expect("session: the executions", operations.filter((o) => o === "invoke_agent").length, expected.agents);
  expect(
    "session: logs by event name",
    [...new Set(list(session.logs).map((log) => log.eventName))].sort(),
    [...expected.events].sort(),
  );
  expect("session: the notes", list(session.evaluations).length, expected.notes);

  const recalled = await until(
    "recall_memories",
    { scopes: [scope], query: expected.lesson },
    (r) => list(r.memories).length > 0,
  );
  expect(
    "the lesson is recalled",
    list(recalled.memories).map((m) => m.text),
    [expected.lesson],
  );
}

let code = 0;
try {
  await c.teardown({ volumes: true, confirm: true });
  await c.install();
  await admin("scope", "save", "patrol-acme_calc");
  token = await admin("token", "create", "--principal", "verify", "--grant", "patrol-acme_calc:read,write");
  const expected = await sample();
  console.log("ok    every send accepted, nothing partial");
  await compare(expected);
  if (failed > 0) code = 1;
} catch (error) {
  code = 1;
  console.error((error as Error).message);
} finally {
  console.log("removing the throwaway stack");
  await c.teardown({ volumes: true, confirm: true });
  rmSync(stack.dir, { recursive: true, force: true });
  await runtime.imageRemove(built);
}
process.exit(code);
