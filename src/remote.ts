import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  McpError,
  type CallToolRequest,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { bearerToken, type RendobarContext } from "./context.js";
import { ConfigError } from "./config.js";
import { ensureFreshOAuth } from "./oauth.js";
import { VERSION } from "./version.js";

const CONNECT_TIMEOUT_MS = 15_000;
// get_job with wait:true holds the request up to ~50 s on the server.
const CALL_TIMEOUT_MS = 120_000;

/**
 * The hosted Rendobar MCP server (`<apiBase>/mcp`), reached lazily: nothing
 * connects until a client lists or calls a tool, so startup stays offline.
 * A failed connect is never cached, and a transport failure drops the
 * connection so the next request opens a new one.
 */
export interface Remote {
  listTools(): Promise<Tool[]>;
  callTool(params: CallToolRequest["params"], signal: AbortSignal): Promise<CallToolResult>;
  close(): Promise<void>;
}

export function createRemote(ctx: RendobarContext): Remote {
  let client: Promise<Client> | null = null;
  let tools: Tool[] | null = null;

  // Read per request, so a refreshed OAuth token is used without reconnecting.
  const authedFetch = (url: string | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${bearerToken(ctx.config)}`);
    headers.set("X-Rendobar-Client", `mcp/${VERSION}`);
    return fetch(url, { ...init, headers });
  };

  const connect = async (): Promise<Client> => {
    bearerToken(ctx.config); // fail before any network when there is no credential
    await ensureFreshOAuth(ctx);
    client ??= (async () => {
      const c = new Client({ name: "rendobar-mcp", version: VERSION });
      const transport = new StreamableHTTPClientTransport(new URL(`${ctx.config.apiBase}/mcp`), {
        fetch: authedFetch,
      });
      await c.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      return c;
    })().catch((e: unknown) => {
      client = null;
      throw e;
    });
    return client;
  };

  const reset = (): void => {
    const old = client;
    client = null;
    void old?.then((c) => c.close()).catch(() => {});
  };

  return {
    async listTools() {
      if (tools !== null) return tools;
      const c = await connect();
      const all: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await c.listTools(cursor === undefined ? {} : { cursor });
        all.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      tools = all;
      return tools;
    },

    async callTool(params, signal) {
      try {
        const c = await connect();
        // client.request, not client.callTool: callTool validates structuredContent
        // against the cached outputSchema and throws. The remote is the authority;
        // its result goes back to the host unchanged.
        return await c.request({ method: "tools/call", params }, CallToolResultSchema, {
          signal,
          timeout: CALL_TIMEOUT_MS,
        });
      } catch (e) {
        if (!(e instanceof McpError)) reset();
        return errorResult(e);
      }
    },

    async close() {
      const c = await client?.catch(() => null);
      client = null;
      await c?.close();
    },
  };
}

/** A tool result the agent can read, in the same error shape the remote uses. */
function errorResult(e: unknown): CallToolResult {
  const auth = e instanceof StreamableHTTPError && (e.code === 401 || e.code === 403);
  const message =
    e instanceof ConfigError
      ? e.message
      : auth
        ? "Rendobar rejected the credentials. Check the API key, or run 'rb login' again."
        : `Could not reach the Rendobar MCP server: ${e instanceof Error ? e.message : String(e)}`;
  const code = e instanceof ConfigError || auth ? "UNAUTHORIZED" : "REMOTE_UNAVAILABLE";
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: { code, message, retryable: code === "REMOTE_UNAVAILABLE" } }) }],
  };
}
