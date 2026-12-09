import { describe, it, expect, afterEach, vi } from "vitest";
import { checkApiKey, createSdk } from "../../src/sdk.js";
import type { Logger } from "../../src/logger.js";

const API = "https://api.rendobar.test";

/** A logger that keeps what it is told, so a test can read the startup message. */
function recordingLogger() {
  const entries: { level: string; msg: unknown }[] = [];
  const at = (level: string) => (obj: Record<string, unknown>) => {
    entries.push({ level, msg: obj.msg });
  };
  const logger: Logger = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error"), restoreConsole: () => undefined };
  return { logger, entries };
}

/** Answers GET /account/capabilities with this status. */
function stubAccount(status: number) {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return status === 200
      ? Response.json({ data: { plan: "pro" } })
      : Response.json({ error: { code: "UNAUTHORIZED", message: "Invalid API key." } }, { status });
  });
  return urls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("checkApiKey", () => {
  it("logs a clear error naming the fix when the API refuses the key", async () => {
    const urls = stubAccount(401);
    const { logger, entries } = recordingLogger();
    await checkApiKey(createSdk({ apiKey: "rb_bad", apiBase: API, client: "mcp/test" }), logger, new AbortController().signal);
    expect(urls).toEqual([`${API}/account/capabilities`]);
    expect(entries).toEqual([{ level: "error", msg: "invalid_api_key" }]);
  });

  it("stays quiet about a key the API accepts", async () => {
    stubAccount(200);
    const { logger, entries } = recordingLogger();
    await checkApiKey(createSdk({ apiKey: "rb_good", apiBase: API, client: "mcp/test" }), logger, new AbortController().signal);
    expect(entries.filter((e) => e.level !== "debug")).toEqual([]);
  });

  it("only warns when the check itself fails, since a network blip says nothing about the key", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    const { logger, entries } = recordingLogger();
    await checkApiKey(createSdk({ apiKey: "rb_x", apiBase: API, client: "mcp/test" }), logger, new AbortController().signal);
    expect(entries.map((e) => e.level)).toEqual(["warn"]);
  }, 10_000);

  it("says nothing when shutdown cancels the check", async () => {
    stubAccount(401);
    const { logger, entries } = recordingLogger();
    const shutdown = new AbortController();
    shutdown.abort();
    await checkApiKey(createSdk({ apiKey: "rb_x", apiBase: API, client: "mcp/test" }), logger, shutdown.signal);
    expect(entries).toEqual([]);
  });
});
