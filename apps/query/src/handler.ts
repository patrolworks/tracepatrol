/** Authentication, health and the two adapters over the operations. */
import { received, within } from "@tracepatrol/kernel";
import type { PostgresStore } from "@tracepatrol/store-postgres";
import { call, Refusal, refusalOf } from "./call";
import { mcp } from "./mcp";
import { operations, type ReadDeps } from "./operations";
import { route } from "./rest";

export type QueryDeps = ReadDeps & {
  authenticate: PostgresStore["authenticate"];
  ping(): Promise<{ postgres: boolean; telemetry: boolean }>;
  /** How long a whole request may take, from its body to the answer. */
  deadlineMs: number;
};

/** The largest request any of the reads needs. */
const MAX_BODY = 1024 * 1024;

export function createQuery(deps: QueryDeps): (request: Request) => Promise<Response> {
  const all = operations(deps);

  async function health(): Promise<Response> {
    const up = await within(AbortSignal.timeout(deps.deadlineMs), deps.ping).catch(() => ({
      postgres: false,
      telemetry: false,
    }));
    const ok = up.postgres && up.telemetry;
    const status = (is: boolean) => ({ status: is ? "up" : "down" });
    return Response.json(
      {
        status: ok ? "ok" : "degraded",
        postgres: status(up.postgres),
        telemetry: status(up.telemetry),
      },
      { status: ok ? 200 : 503 },
    );
  }

  async function serve(request: Request, deadline: AbortSignal): Promise<Response> {
    const url = new URL(request.url);
    const isMcp = url.pathname === "/mcp";
    const found = isMcp ? null : route(request, url);
    if (!isMcp && !found) throw new Refusal(404, "NOT_FOUND", "no such route");

    const caller = await within(deadline, () => deps.authenticate(request.headers.get("authorization")));
    if (!caller) throw new Refusal(401, "UNAUTHORIZED", "authentication is required");
    const body = await received(request, MAX_BODY, deadline);

    if (!found)
      return mcp(
        new Request(request.url, {
          method: request.method,
          headers: request.headers,
          ...(body.byteLength ? { body } : {}),
        }),
        { operations: all, caller, deadline },
      );
    const operation = all.find((o) => o.name === found.operation);
    if (!operation) throw new Refusal(404, "NOT_FOUND", "no such route");
    return Response.json(await call(operation, found.input(body), caller, deadline));
  }

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health/live") return Response.json({ status: "live" });
    if (request.method === "GET" && pathname === "/health") return health();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), deps.deadlineMs);
    try {
      return await serve(request, deadline.signal);
    } catch (error) {
      const refusal = refusalOf(error);
      return Response.json(
        { error: { code: refusal.code, message: refusal.message } },
        {
          status: refusal.status,
          headers: refusal.status === 503 ? { "retry-after": "5" } : {},
        },
      );
    } finally {
      clearTimeout(timer);
    }
  };
}
