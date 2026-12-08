import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  ErrorCode,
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

/** A failure a later retry can fix: the network or the server, not the credentials. */
export function isTransient(e: unknown): boolean {
  if (e instanceof ConfigError) return false;
  if (e instanceof StreamableHTTPError) return e.code !== 401 && e.code !== 403;
  return true;
}

// A JSON-RPC error answered by the remote (unknown tool, invalid params) is the
// call's fault; the connection is fine. Timeouts and closed connections are not.
const answeredByRemote = (e: unknown): e is McpError =>
  e instanceof McpError && e.code !== ErrorCode.RequestTimeout && e.code !== ErrorCode.ConnectionClosed;

// Only a dead connection is dropped. A cancel or timeout is McpError(RequestTimeout)
// and leaves the connection, and every other call on it, alone.
const connectionLost = (e: unknown): boolean =>
  e instanceof McpError ? e.code === ErrorCode.ConnectionClosed : !(e instanceof ConfigError);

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

  // A promise of the client, not the client, so a failure can drop exactly the
  // connection it came from.
  const connect = async (): Promise<{ conn: Promise<Client> }> => {
    bearerToken(ctx.config); // fail before any network when there is no credential
    await ensureFreshOAuth(ctx);
    const conn = (client ??= (async () => {
      const c = new Client({ name: "rendobar-mcp", version: VERSION });
      const transport = new StreamableHTTPClientTransport(new URL(`${ctx.config.apiBase}/mcp`), {
        fetch: authedFetch,
      });
      await c.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      return c;
    })());
    conn.catch(() => drop(conn));
    return { conn };
  };

  // Drops only the connection that failed: a concurrent call may already have
  // opened a new one.
  const drop = (failed: Promise<Client>): void => {
    if (client !== failed) return;
    client = null;
    tools = null;
    void failed.then((c) => c.close()).catch(() => {});
  };

  const fetchTools = async (c: Client): Promise<Tool[]> => {
    const all: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await c.listTools(cursor === undefined ? {} : { cursor });
      all.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return all;
  };

  const forward = async (conn: Promise<Client>, params: CallToolRequest["params"], signal: AbortSignal) =>
    // client.request, not client.callTool: callTool validates structuredContent
    // against the cached outputSchema and throws. The remote is the authority;
    // its result goes back to the host unchanged.
    (await conn).request({ method: "tools/call", params }, CallToolResultSchema, {
      signal,
      timeout: CALL_TIMEOUT_MS,
    });

  return {
    async listTools() {
      if (tools !== null) return tools;
      const { conn } = await connect();
      try {
        tools = await fetchTools(await conn);
        return tools;
      } catch (e) {
        if (connectionLost(e)) drop(conn);
        throw e;
      }
    },

    async callTool(params, signal) {
      let conn: Promise<Client> | null = null;
      try {
        ({ conn } = await connect());
        try {
          return await forward(conn, params, signal);
        } catch (e) {
          // An expired remote session: nothing ran, so reconnect and send it once more.
          if (!(e instanceof StreamableHTTPError && e.code === 404)) throw e;
          drop(conn);
          ({ conn } = await connect());
          return await forward(conn, params, signal);
        }
      } catch (e) {
        if (conn !== null && connectionLost(e)) drop(conn);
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
  const text = (code: string, message: string, retryable: boolean): CallToolResult => ({
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: { code, message, retryable } }) }],
  });
  if (answeredByRemote(e)) {
    return e.code === ErrorCode.InternalError
      ? text("REMOTE_ERROR", e.message, true)
      : text("INVALID_REQUEST", e.message, false);
  }
  if (e instanceof ConfigError) return text("UNAUTHORIZED", e.message, false);
  if (!isTransient(e)) {
    return text("UNAUTHORIZED", "Rendobar rejected the credentials. Check the API key, or run 'rb login' again.", false);
  }
  const reason = e instanceof Error ? e.message : String(e);
  return text("REMOTE_UNAVAILABLE", `Could not reach the Rendobar MCP server: ${reason}`, true);
}
