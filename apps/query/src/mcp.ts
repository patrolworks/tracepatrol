/** MCP over Streamable HTTP, without sessions: a server per request, with the operations as read-only tools. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Caller } from "@tracepatrol/store-postgres";
import { call, type Refusal, refusalOf } from "./call";
import type { Operation } from "./operations";

export async function mcp(
  request: Request,
  options: {
    operations: readonly Operation[];
    caller: Caller;
    deadline: AbortSignal;
  },
): Promise<Response> {
  const server = new McpServer({ name: "tracepatrol", version: "1.0.0" });
  /** A storage failure has to reach the client as one, not as an answer. */
  let down: Refusal | null = null;
  for (const operation of options.operations)
    server.registerTool(
      operation.name,
      {
        description: operation.description,
        inputSchema: operation.input,
        outputSchema: operation.output,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (args: unknown) => {
        try {
          const result = (await call(operation, args, options.caller, options.deadline)) as Record<string, unknown>;
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            structuredContent: result,
          };
        } catch (error) {
          const refusal = refusalOf(error);
          if (refusal.status === 503) down = refusal;
          return {
            content: [
              {
                type: "text" as const,
                text: `${refusal.code}: ${refusal.message}`,
              },
            ],
            isError: true,
          };
        }
      },
    );

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(request);
    if (down) throw down;
    return response;
  } finally {
    await server.close();
  }
}
