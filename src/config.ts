import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface ResolvedConfig {
  /**
   * `null` when no key was supplied via any source. The server still boots and
   * advertises its tools, so hosts can introspect via `tools/list` before the
   * user configures auth — e.g. directory crawlers like Glama that launch the
   * server with no credentials, or an IDE that lists tools before prompting for
   * secrets. The key is required only when a tool is executed; see `getSdk` in
   * context.ts.
   */
  apiKey: string | null;
  /**
   * OAuth credentials from `rb login`, used only when no API key is set.
   * Optional so callers that build a config by hand can leave it out.
   */
  oauth?: OAuthSession | null;
  apiBase: string;
  logLevel: "debug" | "info" | "warn" | "error";
}

export interface ParseConfigOptions {
  argv: string[];
  env: Record<string, string | undefined>;
  credsPath: string;
}

/** An `rb login` session, plus the file it came from so a refresh can be saved back. */
export interface OAuthSession {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms. Null when the file has none: used as-is, like the CLI does. */
  expiresAt: number | null;
  credsPath: string;
}

// Written by the CLI: { apiKey } from `rb login --api-key`, or
// { type: "oauth", accessToken, refreshToken?, expiresAt } from browser login
// (cli/src/lib/auth.ts). Unknown keys such as `identity` are ignored.
const credsFileSchema = z.object({
  apiKey: z.string().optional(),
  apiBase: z.string().optional(),
  type: z.string().optional(),
  accessToken: z.string().optional(),
  refreshToken: z.string().optional(),
  expiresAt: z.number().optional(),
});
type CredsFile = z.infer<typeof credsFileSchema>;

/** Reads the CLI credentials file. Missing or unparseable reads as empty. */
export async function readCredsFile(credsPath: string): Promise<CredsFile> {
  try {
    const parsed = credsFileSchema.safeParse(JSON.parse(await fs.readFile(credsPath, "utf8")));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export function oauthFromCreds(creds: CredsFile, credsPath: string): OAuthSession | null {
  if (creds.type !== "oauth" || creds.accessToken === undefined) return null;
  return {
    accessToken: creds.accessToken,
    refreshToken: creds.refreshToken ?? null,
    expiresAt: creds.expiresAt ?? null,
    credsPath,
  };
}

/** Same location the CLI writes to (cli/src/lib/auth.ts getConfigDir). */
export function defaultCredsPath(
  env: Record<string, string | undefined>,
  platformName: NodeJS.Platform,
  home: string,
): string {
  const dir =
    platformName === "win32"
      ? (env.APPDATA ?? path.join(home, "AppData", "Roaming"))
      : (env.XDG_CONFIG_HOME ?? path.join(home, ".config"));
  return path.join(dir, "rendobar", "credentials.json");
}

const DEFAULT_API_BASE = "https://api.rendobar.com";
const VALID_LEVELS = new Set(["debug", "info", "warn", "error"]);

export async function parseConfig(opts: ParseConfigOptions): Promise<ResolvedConfig> {
  const flagKey = parseFlag(opts.argv, "--api-key");
  const flagBase = parseFlag(opts.argv, "--api-base");

  const fileCreds = await readCredsFile(opts.credsPath);

  const rawKey = flagKey ?? opts.env.RENDOBAR_API_KEY ?? fileCreds.apiKey;
  const apiBase = flagBase ?? opts.env.RENDOBAR_API_BASE ?? fileCreds.apiBase ?? DEFAULT_API_BASE;

  // A missing key is NOT an error: the server boots keyless so tools can be
  // listed (tool execution then fails with a clear message — see getSdk). But a
  // key that IS present and malformed is a real misconfiguration we surface now.
  const apiKey = rawKey === undefined || rawKey === "" ? null : rawKey;
  if (apiKey !== null && !apiKey.startsWith("rb_")) {
    throw new ConfigError(
      `Invalid Rendobar API key: must start with 'rb_' (got '${apiKey.slice(0, 4)}...').`,
    );
  }

  const logLevelRaw = opts.env.RENDOBAR_LOG_LEVEL ?? "info";
  if (!VALID_LEVELS.has(logLevelRaw)) {
    throw new ConfigError(
      `Invalid RENDOBAR_LOG_LEVEL='${logLevelRaw}'. Use one of: debug, info, warn, error.`,
    );
  }

  return {
    apiKey,
    oauth: apiKey === null ? oauthFromCreds(fileCreds, opts.credsPath) : null,
    apiBase,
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
