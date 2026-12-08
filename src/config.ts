import { promises as fs } from "node:fs";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface ResolvedConfig {
  /**
   * `null` when no key was supplied via any source. The server still starts, but
   * the hosted server refuses every request without a key, tool listing
   * included, and that refusal names RENDOBAR_API_KEY.
   */
  apiKey: string | null;
  apiBase: string;
  /** The remote MCP endpoint every message is forwarded to, with `?toolsets=` when one was chosen. */
  mcpUrl: URL;
  logLevel: "debug" | "info" | "warn" | "error";
}

export interface ParseConfigOptions {
  argv: string[];
  env: Record<string, string | undefined>;
  credsPath: string;
}

interface CredsFile {
  apiKey?: string;
  apiBase?: string;
}

const DEFAULT_API_BASE = "https://api.rendobar.com";
// shortcut: copies the hosted MCP_DEFAULT_TOOLSETS (core, media, jobs, assets); update both if those change.
const DEFAULT_TOOLSETS = "core,media,jobs,assets,storage";
const VALID_LEVELS = new Set(["debug", "info", "warn", "error"]);

export async function parseConfig(opts: ParseConfigOptions): Promise<ResolvedConfig> {
  const flagKey = parseFlag(opts.argv, "--api-key");
  const flagBase = parseFlag(opts.argv, "--api-base");

  let fileCreds: CredsFile = {};
  try {
    const raw = await fs.readFile(opts.credsPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object") {
      fileCreds = parsed as CredsFile;
    }
  } catch {
    // file missing or unparseable — silent fallback
  }

  const rawKey = flagKey ?? opts.env.RENDOBAR_API_KEY ?? fileCreds.apiKey;
  const mcpOverride = parseFlag(opts.argv, "--mcp-url") ?? opts.env.RENDOBAR_MCP_URL;
  // A remote MCP URL given alone (staging, local dev) also points uploads at that host.
  const apiBase = flagBase ?? fileCreds.apiBase ?? originOf(mcpOverride) ?? DEFAULT_API_BASE;

  // A missing key is NOT an error: the server boots keyless so tools can be
  // listed (tool execution then fails with a clear message — see getSdk). But a
  // key that IS present and malformed is a real misconfiguration we surface now.
  const apiKey = rawKey === undefined || rawKey === "" ? null : rawKey;
  if (apiKey !== null && !apiKey.startsWith("rb_")) {
    throw new ConfigError(
      `Invalid Rendobar API key: must start with 'rb_' (got '${apiKey.slice(0, 4)}...').`,
    );
  }

  const toolsets = parseFlag(opts.argv, "--toolsets") ?? opts.env.RENDOBAR_TOOLSETS;
  let mcpUrl: URL;
  try {
    mcpUrl = new URL(mcpOverride ?? `${apiBase.replace(/\/+$/, "")}/mcp`);
  } catch {
    throw new ConfigError("Invalid RENDOBAR_MCP_URL: it must be an absolute URL such as https://api.rendobar.com/mcp.");
  }
  // The key travels in a header on every request, so only TLS, or this machine for local development.
  if (!isSecureUrl(apiBase)) throw new ConfigError("The API base must be an https URL (http only for localhost).");
  if (!isSecureUrl(mcpUrl.href)) throw new ConfigError("RENDOBAR_MCP_URL must be an https URL (http only for localhost).");
  // The hosted defaults plus storage: local users had bucket browsing (list_storage_files) before the proxy.
  mcpUrl.searchParams.set("toolsets", toolsets === undefined || toolsets === "" ? DEFAULT_TOOLSETS : toolsets);

  const logLevelRaw = opts.env.RENDOBAR_LOG_LEVEL ?? "info";
  if (!VALID_LEVELS.has(logLevelRaw)) {
    throw new ConfigError(
      `Invalid RENDOBAR_LOG_LEVEL='${logLevelRaw}'. Use one of: debug, info, warn, error.`,
    );
  }

  return {
    apiKey,
    apiBase,
    mcpUrl,
    logLevel: logLevelRaw as ResolvedConfig["logLevel"],
  };
}

function parseFlag(argv: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === name) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) return next;
    }
  }
  return undefined;
}

/** The origin of a URL, or undefined when there is none or it does not parse (reported later). */
function originOf(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

/** https anywhere, http only to this machine (local development and tests). */
export function isSecureUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}
