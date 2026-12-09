import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { homedir, platform } from "node:os";
import path from "node:path";
import { createLogger } from "./logger.js";
import { parseConfig, ConfigError, type ResolvedConfig } from "./config.js";
import { startProxy } from "./proxy.js";
import { checkApiKey, createSdk } from "./sdk.js";

/** How long pending requests may finish after the client closes stdin. */
const STDIN_END_DRAIN_MS = 60_000;
import { VERSION } from "./version.js";


const HELP_TEXT = `@rendobar/mcp v${VERSION}
Local stdio Model Context Protocol server for Rendobar. Forwards every
message to the hosted server (https://api.rendobar.com/mcp) and adds one
local tool, upload_file, for files on this machine.

Usage:
  rendobar-mcp [options]

Options:
  --api-key=<key>     API key (overrides env and credentials file)
  --api-base=<url>    API base URL (default: https://api.rendobar.com)
  --mcp-url=<url>     Remote MCP URL (default: <api-base>/mcp; env RENDOBAR_MCP_URL)
  --toolsets=<list>   Toolsets to load, e.g. media,jobs,storage or all
                      (default: the server's defaults; env RENDOBAR_TOOLSETS)
  --help              Show this help and exit
  --version           Print version and exit

Auth resolution (first match wins):
  1. --api-key=<key>
  2. RENDOBAR_API_KEY environment variable
  3. credentials file (~/.config/rendobar/credentials.json on Unix,
                      %APPDATA%\\rendobar\\credentials.json on Windows)

Get an API key: https://app.rendobar.com/settings/api-keys
Docs: https://rendobar.com/docs/mcp/
Issues: https://github.com/rendobar/mcp/issues
`;

function getCredsPath(): string {
  if (platform() === "win32") {
    const appData = process.env.APPDATA ?? path.join(homedir(), "AppData", "Roaming");
    return path.join(appData, "rendobar", "credentials.json");
  }
  return path.join(homedir(), ".config", "rendobar", "credentials.json");
}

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

  // Node version check BEFORE importing the SDK fully.
  const majorStr = process.versions.node.split(".")[0];
  const major = majorStr !== undefined ? parseInt(majorStr, 10) : 0;
  if (major < 20) {
    process.stderr.write(`@rendobar/mcp requires Node.js 20 or later. Found: ${process.versions.node}\n`);
    process.exit(1);
  }

  // Parse config FIRST (before logger init — logger needs logLevel from config).
  let config: ResolvedConfig;
  try {
    config = await parseConfig({
      argv,
      env: process.env,
      credsPath: getCredsPath(),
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

  if (config.apiKey === null) {
    logger.warn({
      msg: "no_api_key",
      detail: "Started without an API key, so the hosted server will refuse every request. Set RENDOBAR_API_KEY.",
    });
  }

  const headers: Record<string, string> = {
    ...(config.apiKey === null ? {} : { Authorization: `Bearer ${config.apiKey}` }),
    // Attributes this traffic to the local package in Rendobar's usage data.
    "X-Rendobar-Client": `mcp/${VERSION}`,
  };
  const sdk =
    config.apiKey === null ? null : createSdk({ apiKey: config.apiKey, apiBase: config.apiBase, client: `mcp/${VERSION}` });
  // Listeners go on before the proxy starts reading stdin, so an early EOF is not missed.
  const started = startProxy({ local: new StdioServerTransport(), url: config.mcpUrl, headers, sdk, logger });

  // Ends the startup key check when the server shuts down first.
  const keyCheck = new AbortController();
  let shuttingDown = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ msg: "shutdown", reason });
    keyCheck.abort();
    const proxy = await started;
    // A client that writes its last request and closes stdin still gets the answer.
    if (reason === "stdin_end") await proxy.drain(STDIN_END_DRAIN_MS);
    await proxy.close();
    // Flush stdout before exiting: on some platforms pipe writes are asynchronous.
    await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
    // Let the event loop empty instead of process.exit(): exiting while fetch's sockets are still
    // closing trips a libuv assertion on Windows. The unref'd timer is the backstop.
    process.exitCode = 0;
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
  process.stdin.once("end", () => { void shutdown("stdin_end"); });
  await started;
  if (sdk !== null) void checkApiKey(sdk, logger, keyCheck.signal);

  logger.info({ msg: "ready", version: VERSION, url: config.mcpUrl.origin + config.mcpUrl.pathname });
}

main().catch((e) => {
  process.stderr.write(`Fatal: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
