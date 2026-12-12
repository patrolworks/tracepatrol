/**
 * Safe parameterized attribute resolution for ClickHouse span queries.
 * Attribute names always travel as query parameters, never interpolated into SQL.
 */

export const SPAN_COLUMNS: Record<string, string> = {
  scope: "scope",
  "gen_ai.operation.name": "operation",
  "gen_ai.agent.name": "agent_name",
  "gen_ai.provider.name": "provider_name",
  "gen_ai.request.model": "request_model",
  "gen_ai.response.model": "response_model",
  "gen_ai.conversation.id": "session_id",
  "error.type": "error_type",
  "deployment.environment.name": "environment",
  "service.name": "service_name",
};

const TOOL_OWN_COLUMNS: Record<string, string> = {
  scope: "scope",
  "error.type": "error_type",
  "service.name": "service_name",
  "deployment.environment.name": "environment",
  "gen_ai.operation.name": "operation",
  "gen_ai.conversation.id": "session_id",
};

/** Resolves a span column or dynamic map attribute, with an optional table alias. */
export function attrExpr(name: string, param: string, params: Record<string, unknown>, alias = ""): string {
  const prefix = alias ? `${alias}.` : "";
  if (Object.hasOwn(SPAN_COLUMNS, name)) {
    return `toNullable(toString(${prefix}${SPAN_COLUMNS[name]}))`;
  }
  params[param] = name;
  const p = `{${param}:String}`;
  return `multiIf(mapContains(${prefix}attributes, ${p}), toNullable(${prefix}attributes[${p}]),
    mapContains(${prefix}resource_attributes, ${p}), toNullable(${prefix}resource_attributes[${p}]), NULL)`;
}

/**
 * Resolves an attribute for `execute_tool` spans joined with their parent `invoke_agent` span.
 * Tool-local attributes take precedence; harness/model/stage inherit from the parent when absent on the tool.
 */
export function toolAttrExpr(name: string, param: string, params: Record<string, unknown>): string {
  if (Object.hasOwn(TOOL_OWN_COLUMNS, name)) {
    return `toNullable(toString(t.${TOOL_OWN_COLUMNS[name]}))`;
  }
  if (Object.hasOwn(SPAN_COLUMNS, name)) {
    const col = SPAN_COLUMNS[name];
    return `coalesce(toNullable(toString(t.${col})), toNullable(toString(p.${col})))`;
  }
  params[param] = name;
  const p = `{${param}:String}`;
  return `multiIf(
    mapContains(t.attributes, ${p}), toNullable(t.attributes[${p}]),
    mapContains(p.attributes, ${p}), toNullable(p.attributes[${p}]),
    mapContains(t.resource_attributes, ${p}), toNullable(t.resource_attributes[${p}]),
    mapContains(p.resource_attributes, ${p}), toNullable(p.resource_attributes[${p}]),
    NULL
  )`;
}

export const finiteOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
