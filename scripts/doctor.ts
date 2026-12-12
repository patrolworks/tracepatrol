#!/usr/bin/env bun
/**
 * `lifecycle.doctor`: proves the running stack takes telemetry in and answers it back. One span is written in the
 * `patrol-smoke` scope with a session of its own, and read back through the query API; the scope is left alone by the
 * retention, so nothing is deleted. The credential comes from the stack's own admin and lives in this process only.
 */
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { maskKnown } from "../contract/redact/redact.ts";
import type { Result } from "../contract/runtime/index.ts";
import { commands } from "./commands";
import { engine, machine } from "./machine";
import { stackOf } from "./stack";

/** The scope of the smoke: one the telemetry keeps apart from any repository. */
export const SMOKE_SCOPE = "patrol-smoke";
/** How long the query is given to show the span: ingestion is asynchronous. */
export const WAIT_MS = 60_000;
const PAUSE_MS = 1000;

export type DoctorDeps = {
  /** `runtime.instance`, part of the principal: `doctor@<instance>`. */
  instance: string;
  /** The OTLP base of the gateway and the MCP address of the query, both on the host's loopback. */
  gateway: string;
  query: string;
  /** Runs `apps/admin` inside the stack, where the credential is created. */
  admin(args: string[]): Promise<Result>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  waitMs?: number;
};

/** A stack that is not up is the one thing a person has to be told in a sentence, not as an error of the runtime. */
export const NO_STACK = "the TracePatrol stack is not running: run deploy.sh install tracepatrol";

const unavailable = (cause: unknown): Error =>
  new Error(`${NO_STACK} (${cause instanceof Error ? cause.message : String(cause)})`);

/** The credential of the smoke, from the stack's admin: the previous one of this principal is revoked there. */
async function smokeToken(deps: DoctorDeps): Promise<string> {
  let result: Result;
  try {
    result = await deps.admin([
      "grant",
      "--principal",
      `doctor@${deps.instance}`,
      "--grant",
      `${SMOKE_SCOPE}:read,write`,
    ]);
  } catch (error) {
    // The admin runs inside the gateway: no gateway, no admin. Anything else the admin says keeps its own sentence.
    throw unavailable(error);
  }
  if (result.code !== 0) throw new Error(result.err.trim() || "the stack did not grant the doctor a credential");
  const token = result.out.trim();
  if (token === "") throw new Error("the stack answered with no credential");
  return token;
}

const hex = (bytes: number) => randomBytes(bytes).toString("hex");

/** One OTLP trace in the smoke scope, with a session id nobody else uses. */
function span(session: string, at: number): unknown {
  const nanos = String(at * 1_000_000);
  const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            attribute("service.name", "patrol"),
            attribute("service.namespace", SMOKE_SCOPE),
            attribute("deployment.environment.name", "local"),
          ],
        },
        scopeSpans: [
          {
            scope: { name: "patrol", version: "1" },
            spans: [
              {
                traceId: hex(16),
                spanId: hex(8),
                name: "doctor smoke",
                kind: 1,
                startTimeUnixNano: nanos,
                endTimeUnixNano: nanos,
                status: { code: 1 },
                attributes: [
                  attribute("gen_ai.conversation.id", session),
                  attribute("gen_ai.operation.name", "invoke_agent"),
                  attribute("gen_ai.agent.name", "doctor"),
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

/** The query API's answer, without its body or any network error message. */
async function spansOf(deps: DoctorDeps, session: string, token: string): Promise<{ spans: number; why: string }> {
  try {
    const response = await (deps.fetchImpl ?? fetch)(deps.query, {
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
        params: { name: "get_session", arguments: { scope: SMOKE_SCOPE, sessionId: session } },
      }),
    });
    if (!response.ok) return { spans: 0, why: `HTTP ${response.status}` };
    const body: unknown = await response.json();
    if (body === null || typeof body !== "object") return { spans: 0, why: "the answer had no result" };
    const value = body as { result?: { structuredContent?: { spans?: unknown } } };
    const spans = value.result?.structuredContent?.spans;
    if (!Array.isArray(spans)) return { spans: 0, why: "the answer had no result" };
    return { spans: spans.length, why: spans.length === 0 ? "answered, 0 spans" : "answered" };
  } catch (error) {
    const name = error instanceof Error ? error.constructor.name : "Error";
    return { spans: 0, why: `error ${/^[A-Za-z][A-Za-z0-9]{0,60}$/.test(name) ? name : "Error"}` };
  }
}

/** Writes the smoke span and waits for it to be readable. Returns the session id, for the log line of the caller. */
export async function doctor(deps: DoctorDeps): Promise<string> {
  const wait = deps.waitMs ?? WAIT_MS;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? (() => Date.now());
  const token = await smokeToken(deps);
  const session = `doctor-${now().toString(36)}-${hex(4)}`;
  const send = deps.fetchImpl ?? fetch;
  let written: Response;
  try {
    written = await send(`${deps.gateway}/v1/traces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(span(session, now())),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw unavailable(new Error(maskKnown(detail, [token])));
  }
  if (!written.ok) throw new Error(`the gateway refused the smoke span (${written.status})`);
  let why = "the answer had no result";
  for (let spent = 0; ; spent += PAUSE_MS) {
    const answer = await spansOf(deps, session, token);
    if (answer.spans > 0) return session;
    why = answer.why;
    if (spent >= wait) break;
    await sleep(Math.min(PAUSE_MS, Math.max(0, wait - spent)));
  }
  const hint = why === "HTTP 401" || why === "HTTP 403" ? `; the query API wants a token for scope ${SMOKE_SCOPE}` : "";
  throw new Error(
    `the span of ${session} was not readable in ${Math.round(wait / 1000)}s (the query API's last answer: ${why})${hint}`,
  );
}

export async function main(): Promise<number> {
  try {
    const root = join(import.meta.dir, "..");
    const runtime = engine("auto");
    const stack = stackOf({ home: homedir(), root });
    const c = commands(stack, runtime, machine(root, runtime));
    const session = await doctor({
      instance: process.env.PATROL_TRACEPATROL_INSTANCE ?? "local",
      gateway: `http://127.0.0.1:${stack.gatewayPort}`,
      query: `http://127.0.0.1:${stack.queryPort}/mcp`,
      admin: (args) => c.admin(args),
    });
    console.log(`ok: the telemetry answers (${SMOKE_SCOPE}, session ${session})`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) process.exit(await main());
