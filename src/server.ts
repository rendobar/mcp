import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { createContext } from "./context.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { createRemote, isTransient } from "./remote.js";
import { LOCAL_TOOLS } from "./tools/index.js";
import { callLocalTool, toolListing } from "./tools/util.js";
import { setupMcpAnalytics } from "./telemetry.js";
import type { Logger } from "./logger.js";
import type { ResolvedConfig } from "./config.js";
import { VERSION } from "./version.js";


const RETRY_MS = 30_000;

export interface CreateServerOptions {
  config: ResolvedConfig;
  logger: Logger;
}

export interface CreatedServer {
  server: Server;
  cleanup: () => Promise<void>;
}

/**
 * A stdio proxy of the hosted Rendobar MCP server plus the two tools that need
 * this machine's disk (upload_file, save_output). Low-level handlers rather than
 * registerTool: the remote tools arrive as JSON Schema and are passed through.
 */
export async function createRendobarMcpServer(opts: CreateServerOptions): Promise<CreatedServer> {
  const ctx = createContext(opts.config, opts.logger);
  const remote = createRemote(ctx);
  const localNames = new Set(LOCAL_TOOLS.map((t) => t.name));
  const localListings = LOCAL_TOOLS.map(toolListing);

  const server = new Server(
    { name: "rendobar", version: VERSION },
    {
      capabilities: { tools: { listChanged: true }, logging: {} },
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  // Asked per call: the client can change its roots during a session. A failed
  // roots/list throws, so the local tools fail closed instead of going unrestricted.
  ctx.listRoots = async () => {
    if (!server.getClientCapabilities()?.roots) return null;
    const { roots } = await server.listRoots();
    // A root that is not a usable local path (another scheme, a remote host,
    // an encoded slash) is skipped. It cannot contain a local file anyway.
    return roots.flatMap((r) => {
      try {
        return [fileURLToPath(r.uri)];
      } catch {
        return [];
      }
    });
  };

  // After a list without the hosted tools (offline at launch), keep trying in the
  // background and tell the host once they are back, since hosts cache the list.
  let retry: NodeJS.Timeout | null = null;
  const retryLater = (): void => {
    retry ??= setTimeout(() => {
      retry = null;
      remote.listTools().then(
        () => server.sendToolListChanged().catch(() => {}),
        (e: unknown) => { if (isTransient(e)) retryLater(); },
      );
    }, RETRY_MS);
    retry.unref();
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    let remoteTools: Tool[] = [];
    try {
      remoteTools = await remote.listTools();
    } catch (e) {
      // Without a credential or a network the local tools still work; calling a
      // remote tool then returns the reason as a tool error.
      opts.logger.warn({ msg: "remote_tools_unavailable", err: e instanceof Error ? e.message : String(e) });
      if (isTransient(e)) retryLater();
    }
    return { tools: [...remoteTools.filter((t) => !localNames.has(t.name)), ...localListings] };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const local = LOCAL_TOOLS.find((t) => t.name === req.params.name);
    if (local !== undefined) return callLocalTool(local, req.params.arguments, ctx, extra);
    return remote.callTool(req.params, extra.signal);
  });

  // PostHog MCP Analytics: anonymous, opt-out, tool payloads redacted. It patches
  // the handlers present now, so it runs after they are set. See telemetry.ts.
  const shutdownAnalytics = setupMcpAnalytics(server, opts.logger);

  return {
    server,
    cleanup: async () => {
      if (retry !== null) clearTimeout(retry);
      await remote.close();
      if (shutdownAnalytics) await shutdownAnalytics();
    },
  };
}
