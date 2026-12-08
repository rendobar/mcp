import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { parseConfig, ConfigError, defaultCredsPath } from "../../src/config.js";

describe("parseConfig", () => {
  let tmp: string;
  let credsFile: string;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-config-"));
    credsFile = path.join(tmp, "credentials.json");
  });

  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // reset creds file each test
    try { await fs.unlink(credsFile); } catch { /* noop */ }
  });

  it("prefers --api-key flag over env and file", async () => {
    await fs.writeFile(credsFile, JSON.stringify({ apiKey: "rb_file", apiBase: "https://file" }));
    const cfg = await parseConfig({
      argv: ["--api-key=rb_flag"],
      env: { RENDOBAR_API_KEY: "rb_env" },
      credsPath: credsFile,
    });
    expect(cfg.apiKey).toBe("rb_flag");
  });

  it("env wins over file (when no flag)", async () => {
    await fs.writeFile(credsFile, JSON.stringify({ apiKey: "rb_file" }));
    const cfg = await parseConfig({
      argv: [],
      env: { RENDOBAR_API_KEY: "rb_env" },
      credsPath: credsFile,
    });
    expect(cfg.apiKey).toBe("rb_env");
  });

  it("loads from credentials file when no flag and no env", async () => {
    await fs.writeFile(credsFile, JSON.stringify({ apiKey: "rb_filekey", apiBase: "https://file.api" }));
    const cfg = await parseConfig({
      argv: [],
      env: {},
      credsPath: credsFile,
    });
    expect(cfg.apiKey).toBe("rb_filekey");
    expect(cfg.apiBase).toBe("https://file.api");
  });

  it("--api-base flag overrides file's apiBase", async () => {
    await fs.writeFile(credsFile, JSON.stringify({ apiKey: "rb_x", apiBase: "https://prod" }));
    const cfg = await parseConfig({
      argv: ["--api-base=https://staging"],
      env: {},
      credsPath: credsFile,
    });
    expect(cfg.apiBase).toBe("https://staging");
  });

  it("RENDOBAR_API_BASE sits between the flag and the file", async () => {
    await fs.writeFile(credsFile, JSON.stringify({ apiKey: "rb_x", apiBase: "https://prod" }));
    const env = { RENDOBAR_API_BASE: "https://env" };
    expect((await parseConfig({ argv: [], env, credsPath: credsFile })).apiBase).toBe("https://env");
    const flagged = await parseConfig({ argv: ["--api-base=https://flag"], env, credsPath: credsFile });
    expect(flagged.apiBase).toBe("https://flag");
  });

  it("uses default apiBase when none in any source", async () => {
    const cfg = await parseConfig({
      argv: [],
      env: { RENDOBAR_API_KEY: "rb_x" },
      credsPath: "/no/such/file",
    });
    expect(cfg.apiBase).toBe("https://api.rendobar.com");
  });

  it("rejects invalid api key prefix", async () => {
    await expect(
      parseConfig({ argv: ["--api-key=garbage"], env: {}, credsPath: "/no/such/file" }),
    ).rejects.toThrow(ConfigError);
  });

  it("returns apiKey null when no key in any source (server boots keyless for tool listing)", async () => {
    const cfg = await parseConfig({ argv: [], env: {}, credsPath: "/no/such/file" });
    expect(cfg.apiKey).toBeNull();
    expect(cfg.apiBase).toBe("https://api.rendobar.com");
  });

  it("treats an empty-string api key as no key (null), not an error", async () => {
    const cfg = await parseConfig({
      argv: [],
      env: { RENDOBAR_API_KEY: "" },
      credsPath: "/no/such/file",
    });
    expect(cfg.apiKey).toBeNull();
  });

  it("respects RENDOBAR_LOG_LEVEL env", async () => {
    const cfg = await parseConfig({
      argv: [],
      env: { RENDOBAR_API_KEY: "rb_x", RENDOBAR_LOG_LEVEL: "debug" },
      credsPath: "/no/such/file",
    });
    expect(cfg.logLevel).toBe("debug");
  });

  it("rejects invalid RENDOBAR_LOG_LEVEL", async () => {
    await expect(
      parseConfig({
        argv: [],
        env: { RENDOBAR_API_KEY: "rb_x", RENDOBAR_LOG_LEVEL: "verbose" },
        credsPath: "/no/such/file",
      }),
    ).rejects.toThrow(ConfigError);
  });

  it("supports --api-key as space-separated argv form", async () => {
    const cfg = await parseConfig({
      argv: ["--api-key", "rb_spaced"],
      env: {},
      credsPath: "/no/such/file",
    });
    expect(cfg.apiKey).toBe("rb_spaced");
  });

  // `rb login` writes this shape (cli/src/lib/auth.ts saveOAuthCredentials).
  it("reads OAuth credentials written by rb login", async () => {
    await fs.writeFile(credsFile, JSON.stringify({
      type: "oauth",
      accessToken: "at_123",
      refreshToken: "rt_456",
      expiresAt: 1_900_000_000_000,
      identity: { orgName: "Acme", plan: "pro" },
    }));
    const cfg = await parseConfig({ argv: [], env: {}, credsPath: credsFile });
    expect(cfg.apiKey).toBeNull();
    expect(cfg.oauth).toEqual({
      accessToken: "at_123",
      refreshToken: "rt_456",
      expiresAt: 1_900_000_000_000,
      credsPath: credsFile,
    });
  });

  it("reads OAuth credentials without a refresh token or expiry", async () => {
    await fs.writeFile(credsFile, JSON.stringify({ type: "oauth", accessToken: "at_123" }));
    const cfg = await parseConfig({ argv: [], env: {}, credsPath: credsFile });
    expect(cfg.oauth).toEqual({ accessToken: "at_123", refreshToken: null, expiresAt: null, credsPath: credsFile });
  });

  it("an explicit API key wins over OAuth credentials in the file", async () => {
    await fs.writeFile(credsFile, JSON.stringify({ type: "oauth", accessToken: "at_123" }));
    const cfg = await parseConfig({ argv: [], env: { RENDOBAR_API_KEY: "rb_env" }, credsPath: credsFile });
    expect(cfg.apiKey).toBe("rb_env");
    expect(cfg.oauth).toBeNull();
  });

  it("a legacy API key file has no OAuth credentials", async () => {
    await fs.writeFile(credsFile, JSON.stringify({ apiKey: "rb_filekey" }));
    const cfg = await parseConfig({ argv: [], env: {}, credsPath: credsFile });
    expect(cfg.apiKey).toBe("rb_filekey");
    expect(cfg.oauth).toBeNull();
  });
});

// Must find the same file the CLI writes (cli/src/lib/auth.ts getConfigDir).
describe("defaultCredsPath", () => {
  it("uses XDG_CONFIG_HOME on Linux and macOS when set", () => {
    expect(defaultCredsPath({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/u"))
      .toBe(path.join("/xdg", "rendobar", "credentials.json"));
  });

  it("falls back to ~/.config", () => {
    expect(defaultCredsPath({}, "darwin", "/home/u"))
      .toBe(path.join("/home/u", ".config", "rendobar", "credentials.json"));
  });

  it("uses APPDATA on Windows and ignores XDG_CONFIG_HOME", () => {
    expect(defaultCredsPath({ APPDATA: "C:/AppData", XDG_CONFIG_HOME: "/xdg" }, "win32", "C:/Users/u"))
      .toBe(path.join("C:/AppData", "rendobar", "credentials.json"));
  });
});
