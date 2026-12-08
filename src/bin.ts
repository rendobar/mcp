import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { homedir, platform } from "node:os";
import { createLogger } from "./logger.js";
import { parseConfig, ConfigError, defaultCredsPath, type ResolvedConfig } from "./config.js";
import { createRendobarMcpServer } from "./server.js";
import { VERSION } from "./version.js";
import { isSupportedNode, NODE_RANGE } from "./node-version.js";


const HELP_TEXT = `@rendobar/mcp v${VERSION}
Local stdio Model Context Protocol server for Rendobar.

Usage:
  rendobar-mcp [options]

Options:
  --api-key=<key>     API key (overrides env and credentials file)
  --api-base=<url>    API base URL, also RENDOBAR_API_BASE (default: https://api.rendobar.com).
                      Tools other than upload_file and save_output come from <url>/mcp
  --help              Show this help and exit
  --version           Print version and exit

Auth resolution (first match wins):
  1. --api-key=<key>
  2. RENDOBAR_API_KEY environment variable
  3. credentials file written by 'rb login' (API key or OAuth session):
     $XDG_CONFIG_HOME/rendobar/credentials.json on Unix (default ~/.config),
     %APPDATA%\\rendobar\\credentials.json on Windows

Get an API key: https://app.rendobar.com/settings/api-keys
Docs: https://rendobar.com/docs/mcp/
Issues: https://github.com/rendobar/mcp/issues
`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  // --help / --version short-circuit BEFORE any MCP transport init.
  // These are the ONLY commands that write to stdout.
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }
  if (argv.includes("--version") || argv.includes("-V")) {
    process.stdout.write(VERSION + "\n");
    process.exit(0);
  }

  // Node version check BEFORE wiring the transport. Below 20 nothing works, so
  // exit. Inside 20+ but outside the dependencies' declared range (20.10 to
  // 20.19, 21, 22.0 to 22.21) the server has run fine so far, so warn only:
  // refusing to start there would break existing installs in a patch release.
  const nodeVersion = process.versions.node;
  if (parseInt(nodeVersion, 10) < 20) {
    process.stderr.write(`@rendobar/mcp requires Node.js ${NODE_RANGE}. Found: ${nodeVersion}\n`);
    process.exit(1);
  }
  if (!isSupportedNode(nodeVersion)) {
    process.stderr.write(
      `Warning: @rendobar/mcp supports Node.js ${NODE_RANGE}. Found: ${nodeVersion}. ` +
        `Continuing, but upgrade Node if something fails.\n`,
    );
  }

  // Parse config FIRST (before logger init — logger needs logLevel from config).
  let config: ResolvedConfig;
  try {
    config = await parseConfig({
      argv,
      env: process.env,
      credsPath: defaultCredsPath(process.env, platform(), homedir()),
    });
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(e.message + "\n");
      process.exit(1);
    }
    throw e;
  }

  // Logger from config.
  const logger = createLogger({
    level: config.logLevel,
    name: "rendobar-mcp",
    patchConsole: true,
  });

  // Build server.
  const { server, cleanup } = await createRendobarMcpServer({ config, logger });

  // Wire signals.
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ msg: "shutdown", signal });
    try { await cleanup(); } catch { /* swallow */ }
    process.exit(0);
  };
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
  // The host closing stdin ends the session. Without this an open connection to
  // the hosted server could keep the process alive after the host is gone.
  process.stdin.on("end", () => { void shutdown("stdin_end"); });

  // Booting without a key is allowed (so hosts can list tools before auth is
  // configured); warn on stderr so an interactive user notices the misconfig.
  if (config.apiKey === null && !config.oauth) {
    logger.warn({
      msg: "no_api_key",
      detail:
        "Started without an API key. Only upload_file and save_output are listed, and " +
        "upload_file fails when called. Set RENDOBAR_API_KEY or run 'rb login'.",
    });
  }

  // Connect transport.
  const transport = new StdioServerTransport();
  await server.connect(transport);

  logger.info({ msg: "ready", version: VERSION });
}

main().catch((e) => {
  process.stderr.write(`Fatal: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
