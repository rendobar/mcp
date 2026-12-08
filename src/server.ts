import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createContext } from "./context.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { registerTools } from "./tools/index.js";
import { setupMcpAnalytics } from "./telemetry.js";
import type { Logger } from "./logger.js";
import type { ResolvedConfig } from "./config.js";
import { VERSION } from "./version.js";


export interface CreateServerOptions {
  config: ResolvedConfig;
  logger: Logger;
}

export interface CreatedServer {
  server: McpServer;
  cleanup: () => Promise<void>;
}

export async function createRendobarMcpServer(opts: CreateServerOptions): Promise<CreatedServer> {
  const ctx = createContext(opts.config, opts.logger);

  const server = new McpServer(
    { name: "rendobar", version: VERSION },
    {
      capabilities: { tools: {}, logging: {} },
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  // Asked per call: the client can change its roots during a session. A failed
  // roots/list throws, so upload_file fails closed instead of going unrestricted.
  ctx.listRoots = async () => {
    if (!server.server.getClientCapabilities()?.roots) return null;
    const { roots } = await server.server.listRoots();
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

  registerTools(server, ctx);

  // PostHog MCP Analytics — anonymous, opt-out, tool payloads redacted. Returns a
  // flush/shutdown cleanup, or null when disabled. See telemetry.ts.
  const shutdownAnalytics = setupMcpAnalytics(server, opts.logger);

  return {
    server,
    cleanup: async () => {
      if (shutdownAnalytics) await shutdownAnalytics();
    },
  };
}
