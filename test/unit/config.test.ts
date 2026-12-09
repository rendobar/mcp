import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { parseConfig, ConfigError } from "../../src/config.js";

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

  it("forwards to <api-base>/mcp by default", async () => {
    const cfg = await parseConfig({ argv: ["--api-base=https://staging/"], env: {}, credsPath: "/no/such/file" });
    expect(cfg.mcpUrl.origin + cfg.mcpUrl.pathname).toBe("https://staging/mcp");
  });

  it("takes the remote URL and toolsets from env, flags winning", async () => {
    const fromEnv = await parseConfig({
      argv: [],
      env: { RENDOBAR_MCP_URL: "https://env.test/mcp", RENDOBAR_TOOLSETS: "media,storage" },
      credsPath: "/no/such/file",
    });
    expect(fromEnv.mcpUrl.href).toBe("https://env.test/mcp?toolsets=media%2Cstorage");

    const fromFlags = await parseConfig({
      argv: ["--mcp-url=https://flag.test/mcp", "--toolsets=all"],
      env: { RENDOBAR_MCP_URL: "https://env.test/mcp", RENDOBAR_TOOLSETS: "media" },
      credsPath: "/no/such/file",
    });
    expect(fromFlags.mcpUrl.href).toBe("https://flag.test/mcp?toolsets=all");
  });

  it("rejects a remote URL that does not parse", async () => {
    await expect(
      parseConfig({ argv: [], env: { RENDOBAR_MCP_URL: "not a url" }, credsPath: "/no/such/file" }),
    ).rejects.toThrow(ConfigError);
  });

  it("refuses a remote URL or API base that is not https, except on this machine", async () => {
    const base = { argv: [], credsPath: "/no/such/file" };
    await expect(parseConfig({ ...base, env: { RENDOBAR_MCP_URL: "http://api.rendobar.test/mcp" } })).rejects.toThrow(ConfigError);
    await expect(parseConfig({ ...base, argv: ["--api-base=http://api.rendobar.test"], env: {} })).rejects.toThrow(ConfigError);
    const local = await parseConfig({ ...base, env: { RENDOBAR_MCP_URL: "http://127.0.0.1:8787/mcp" } });
    expect(local.mcpUrl.origin + local.mcpUrl.pathname).toBe("http://127.0.0.1:8787/mcp");
  });

  it("points uploads at the remote MCP URL's host when only that URL is given", async () => {
    const base = { argv: [], credsPath: "/no/such/file" };
    const onlyMcp = await parseConfig({ ...base, env: { RENDOBAR_MCP_URL: "https://api-staging.rendobar.test/mcp" } });
    expect(onlyMcp.apiBase).toBe("https://api-staging.rendobar.test");

    const both = await parseConfig({
      ...base,
      argv: ["--api-base=https://api.other.test", "--mcp-url=https://api-staging.rendobar.test/mcp"],
      env: {},
    });
    expect(both.apiBase).toBe("https://api.other.test");
  });

  it("selects the hosted default toolsets plus storage when none are given", async () => {
    const cfg = await parseConfig({ argv: [], env: {}, credsPath: "/no/such/file" });
    expect(cfg.mcpUrl.searchParams.get("toolsets")).toBe("core,media,jobs,assets,storage");
  });
});
