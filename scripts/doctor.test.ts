/// <reference types="bun-types" />
import { expect, test } from "bun:test";
import { doctor, NO_STACK, SMOKE_SCOPE } from "./doctor";

/** A stack that takes the span and answers it back, and records what it was asked. */
function fakeStack(options: { spans?: (session: string) => number; gatewayDown?: boolean } = {}) {
  const asked: { url: string; body: unknown; authorization: string }[] = [];
  const sessions: string[] = [];
  // The shape `typeof fetch` is checked against: no `RequestInfo` here, which the scripts project does not carry.
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    asked.push({
      url,
      body,
      authorization: new Headers(init?.headers).get("authorization") ?? "",
    });
    if (url.endsWith("/v1/traces")) {
      if (options.gatewayDown === true) throw new TypeError("Unable to connect");
      // The session the span carries: the fake remembers it, so the query can answer for the same one.
      const session = /"stringValue":"(doctor-[^"]+)"/.exec(JSON.stringify(body))?.[1];
      if (session !== undefined) sessions.push(session);
      return new Response("{}", { status: 200 });
    }
    // The query: the last session written, with as many spans as the test asks for.
    if (new Headers(init?.headers).get("authorization") !== "Bearer cred_1.the-doctor-token") {
      return new Response("unauthorized", { status: 401 });
    }
    const session = sessions.at(-1) ?? "";
    const count = options.spans ? options.spans(session) : 1;
    return Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { structuredContent: { sessionId: session, spans: Array.from({ length: count }, () => ({})) } },
    });
  }) as unknown as typeof fetch;
  const admin = async (args: string[]) => {
    asked.push({ url: `admin ${args.join(" ")}`, body: {}, authorization: "" });
    return { code: 0, out: "cred_1.the-doctor-token\n", err: "" };
  };
  return { asked, admin, fetchImpl };
}

const deps = (stack: ReturnType<typeof fakeStack>, extra: Record<string, unknown> = {}) => ({
  instance: "example-host",
  gateway: "http://127.0.0.1:4318",
  query: "http://127.0.0.1:3202/mcp",
  admin: stack.admin,
  fetchImpl: stack.fetchImpl,
  sleep: async () => {},
  now: () => 1_700_000_000_000,
  ...extra,
});

test("the doctor asks the stack for a credential, writes one span and reads it back", async () => {
  const stack = fakeStack();
  const session = await doctor(deps(stack));
  expect(session).toStartWith("doctor-");
  // The credential comes from the stack's admin, for the smoke scope with both roles.
  expect(stack.asked[0]?.url).toBe("admin grant --principal doctor@example-host --grant patrol-smoke:read,write");
  // The span carries the session and the scope, and the token only in the authorization header.
  const write = stack.asked.find((entry) => entry.url.endsWith("/v1/traces"));
  expect(write?.authorization).toBe("Bearer cred_1.the-doctor-token");
  expect(JSON.stringify(write?.body)).toContain(SMOKE_SCOPE);
  expect(JSON.stringify(write?.body)).toContain(session);
  const read = stack.asked.find((entry) => entry.url.endsWith("/mcp"));
  expect(read?.authorization).toBe("Bearer cred_1.the-doctor-token");
  expect(JSON.stringify(read?.body)).toContain(session);
  expect(JSON.stringify(read?.body)).not.toContain("the-doctor-token");
  // Nothing printed, and the token never part of a command line.
  for (const entry of stack.asked) expect(entry.url).not.toContain("the-doctor-token");
});

test("a span that never arrives is a failure with the session id and the wait", async () => {
  const stack = fakeStack({ spans: () => 0 });
  await expect(doctor(deps(stack, { waitMs: 2000 }))).rejects.toThrow("was not readable in 2s");
});

test("a stack that is not up is one sentence, not the error of the runtime", async () => {
  const stack = fakeStack({ gatewayDown: true });
  await expect(doctor(deps(stack))).rejects.toThrow(NO_STACK);
  // The same sentence when it is the admin that cannot be reached, which is what a stack that is down answers first.
  const down = {
    ...deps(stack),
    admin: async () => {
      throw new Error('Executable not found in $PATH: "container"');
    },
  };
  await expect(doctor(down)).rejects.toThrow(NO_STACK);
  await expect(doctor(down)).rejects.not.toThrow(/^Executable not found/);
});

test("a gateway exception cannot expose the credential", async () => {
  const stack = fakeStack();
  const fetchImpl: typeof fetch = (async () => {
    throw new Error("connection failed with cred_1.the-doctor-token");
  }) as unknown as typeof fetch;
  const failure: unknown = await doctor(deps(stack, { fetchImpl })).catch((error: unknown) => error);
  if (!(failure instanceof Error)) throw new Error("expected an error");
  expect(failure.message).toContain(NO_STACK);
  expect(failure.message).not.toContain("cred_1.the-doctor-token");
});

test("the wait is bounded and asks the query again meanwhile", async () => {
  let asked = 0;
  const stack = fakeStack({ spans: () => (asked++ === 0 ? 0 : 1) });
  await expect(doctor(deps(stack, { waitMs: 5000 }))).resolves.toStartWith("doctor-");
  expect(stack.asked.filter((entry) => entry.url.endsWith("/mcp")).length).toBe(2);
});

test("the last query answer explains HTTP, network and empty results without disclosing details", async () => {
  const cases: { name: string; answer: () => Response; why: string; hint?: boolean }[] = [
    { name: "unauthorized", answer: () => new Response("private body", { status: 401 }), why: "HTTP 401", hint: true },
    { name: "forbidden", answer: () => new Response("private body", { status: 403 }), why: "HTTP 403", hint: true },
    { name: "missing", answer: () => new Response("private body", { status: 404 }), why: "HTTP 404" },
    {
      name: "network",
      answer: () => {
        throw new TypeError("private network detail");
      },
      why: "error TypeError",
    },
    {
      name: "empty",
      answer: () => Response.json({ result: { structuredContent: { spans: [] } } }),
      why: "answered, 0 spans",
    },
    { name: "no result", answer: () => Response.json({ jsonrpc: "2.0" }), why: "the answer had no result" },
  ];
  for (const item of cases) {
    const stack = fakeStack();
    const fetchImpl: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith("/v1/traces") ? stack.fetchImpl(input, init) : item.answer()) as typeof fetch;
    const failure: unknown = await doctor(deps(stack, { fetchImpl, waitMs: 0 })).catch((error: unknown) => error);
    expect([item.name, failure instanceof Error]).toEqual([item.name, true]);
    if (!(failure instanceof Error)) throw new Error("expected an error");
    expect(failure.message).toContain(`was not readable in 0s (the query API's last answer: ${item.why})`);
    expect(failure.message.includes(`the query API wants a token for scope ${SMOKE_SCOPE}`)).toBe(item.hint ?? false);
    expect(failure.message).not.toContain("private body");
    expect(failure.message).not.toContain("private network detail");
    expect(failure.message).not.toContain("127.0.0.1");
    expect(failure.message).not.toContain("the-doctor-token");
  }
});

test("a later successful query ends the wait", async () => {
  const stack = fakeStack();
  let reads = 0;
  const fetchImpl: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/v1/traces")) return stack.fetchImpl(input, init);
    reads++;
    return reads === 1
      ? new Response("private body", { status: 404 })
      : Response.json({ result: { structuredContent: { spans: [{}] } } });
  }) as typeof fetch;
  await expect(doctor(deps(stack, { fetchImpl, waitMs: 2000 }))).resolves.toStartWith("doctor-");
  expect(reads).toBe(2);
});

test("the failure reports the final query answer, not an earlier authorization error", async () => {
  const stack = fakeStack();
  let reads = 0;
  const fetchImpl: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/v1/traces")) return stack.fetchImpl(input, init);
    reads++;
    return new Response("private body", { status: reads === 1 ? 401 : 404 });
  }) as typeof fetch;
  const failure: unknown = await doctor(deps(stack, { fetchImpl, waitMs: 1000 })).catch((error: unknown) => error);
  if (!(failure instanceof Error)) throw new Error("expected an error");
  expect(failure.message).toContain("the query API's last answer: HTTP 404");
  expect(failure.message).not.toContain("wants a token");
  expect(reads).toBe(2);
});
