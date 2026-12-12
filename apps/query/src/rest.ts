/** REST: a route names the operation, and the path, query or body are its input. */
import { invalid } from "./call";

type Input = Record<string, unknown>;
type Route = { operation: string; input(body: Uint8Array): Input };

/** A query string holds only text: these are the fields that are not. */
const TYPED: Record<string, (raw: string) => unknown> = {
  limit: Number,
  interval: Number,
  hasError: (raw) => (raw === "true" ? true : raw === "false" ? false : raw),
  groupBy: (raw) => raw.split(",").filter(Boolean),
};

function fromQuery(url: URL, path: Input): Input {
  const query = Object.fromEntries(
    [...url.searchParams].map(([key, raw]) => [key, Object.hasOwn(TYPED, key) ? TYPED[key]?.(raw) : raw]),
  );
  // What the path says wins.
  return { ...query, ...path };
}

function segment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw invalid("the path is not encoded as a URL");
  }
}

function json(body: Uint8Array): Input {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body));
    if (parsed && typeof parsed === "object") return parsed as Input;
  } catch {}
  throw invalid("the body is not a JSON object");
}

const SCOPED = /^\/v1\/scopes\/([^/]+)\/(sessions|metrics)(?:\/([^/]+))?$/;

const POST_ROUTES: Record<string, string> = {
  "/v1/compare": "compare_agents",
  "/v1/trends": "execution_trends",
  "/v1/tools": "analyze_tools",
  "/v1/facets": "list_facets",
  "/v1/sessions/search": "search_sessions",
  "/v1/memories/list": "list_memories",
  "/v1/memories/recall": "recall_memories",
};

export function route(request: Request, url: URL): Route | null {
  const { pathname } = url;
  if (request.method === "POST") {
    const operation = Object.hasOwn(POST_ROUTES, pathname) ? POST_ROUTES[pathname] : null;
    return operation ? { operation, input: json } : null;
  }
  if (request.method !== "GET") return null;
  if (pathname === "/v1/scopes")
    return {
      operation: "list_scopes",
      input: () => fromQuery(url, {}),
    };
  const [, scope, what, id] = SCOPED.exec(pathname) ?? [];
  if (!scope || (what === "metrics" && id)) return null;
  return {
    operation: what === "metrics" ? "query_metrics" : id ? "get_session" : "list_sessions",
    input: () =>
      fromQuery(url, {
        scope: segment(scope),
        ...(id ? { sessionId: segment(id) } : {}),
      }),
  };
}
