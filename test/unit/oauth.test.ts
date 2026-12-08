import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import * as nodeFs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { ConfigError, type OAuthSession } from "../../src/config.js";
import { createContext, type RendobarContext } from "../../src/context.js";
import { ensureFreshOAuth } from "../../src/oauth.js";
import { fakeLogger } from "./tools/helpers.js";

const API_BASE = "https://api.rendobar.test";
const HOUR = 3_600_000;

let tmp: string;
let credsPath: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-oauth-"));
  credsPath = path.join(tmp, "credentials.json");
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function contextWith(session: Omit<OAuthSession, "credsPath">): Promise<RendobarContext> {
  const full = { ...session, credsPath };
  await fs.writeFile(credsPath, JSON.stringify({
    type: "oauth",
    accessToken: full.accessToken,
    ...(full.refreshToken === null ? {} : { refreshToken: full.refreshToken }),
    ...(full.expiresAt === null ? {} : { expiresAt: full.expiresAt }),
    identity: { orgName: "Acme", plan: "pro" },
  }));
  return createContext(
    { apiKey: null, oauth: full, apiBase: API_BASE, logLevel: "error" },
    fakeLogger(),
  );
}

function stubTokenEndpoint(response: Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("ensureFreshOAuth", () => {
  it("does nothing while the access token is still valid", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() + HOUR });
    const sdkBefore = ctx.sdk;
    const fetchMock = stubTokenEndpoint(new Response("{}"));
    await ensureFreshOAuth(ctx);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(ctx.sdk).toBe(sdkBefore);
  });

  it("refreshes an expired token the way the CLI does and saves the result", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    const sdkBefore = ctx.sdk;
    const fetchMock = stubTokenEndpoint(Response.json({
      access_token: "at_new",
      refresh_token: "rt_new",
      expires_in: 3600,
    }));

    await ensureFreshOAuth(ctx);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`${API_BASE}/auth/oauth2/token`);
    expect(init?.method).toBe("POST");
    const form = new URLSearchParams(String(init?.body));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt_old",
      client_id: "rendobar-cli",
    });

    expect(ctx.config.oauth?.accessToken).toBe("at_new");
    expect(ctx.config.oauth?.refreshToken).toBe("rt_new");
    expect(ctx.config.oauth?.expiresAt).toBeGreaterThan(Date.now() + HOUR - 10_000);
    expect(ctx.sdk).not.toBe(sdkBefore);

    // Saved for the CLI too: a rotated refresh token must not be lost. Identity kept.
    const saved: unknown = JSON.parse(await fs.readFile(credsPath, "utf8"));
    expect(saved).toMatchObject({
      type: "oauth",
      accessToken: "at_new",
      refreshToken: "rt_new",
      identity: { orgName: "Acme", plan: "pro" },
    });
  });

  it("uses a token the CLI already refreshed instead of refreshing again", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    const fresh = Date.now() + HOUR;
    await fs.writeFile(credsPath, JSON.stringify({ type: "oauth", accessToken: "at_cli", refreshToken: "rt_cli", expiresAt: fresh }));
    const fetchMock = stubTokenEndpoint(new Response("{}"));

    await ensureFreshOAuth(ctx);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(ctx.config.oauth).toEqual({ accessToken: "at_cli", refreshToken: "rt_cli", expiresAt: fresh, credsPath });
  });

  it("makes one refresh request for concurrent tool calls", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    const fetchMock = stubTokenEndpoint(Response.json({ access_token: "at_new", expires_in: 3600 }));
    await Promise.all([ensureFreshOAuth(ctx), ensureFreshOAuth(ctx), ensureFreshOAuth(ctx)]);
    expect(fetchMock).toHaveBeenCalledOnce();
    // No new refresh token in the response: keep the old one.
    expect(ctx.config.oauth?.refreshToken).toBe("rt_old");
  });

  it("tells the user to run rb login when the token expired and cannot be refreshed", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: null, expiresAt: Date.now() - 1 });
    stubTokenEndpoint(new Response("{}"));
    await expect(ensureFreshOAuth(ctx)).rejects.toThrow(ConfigError);
    await expect(ensureFreshOAuth(ctx)).rejects.toThrow(/rb login/);
  });

  it("tells the user to run rb login when the refresh is rejected, and leaves the file alone", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_revoked", expiresAt: Date.now() - 1 });
    const before = await fs.readFile(credsPath, "utf8");
    stubTokenEndpoint(Response.json({ error: "invalid_grant" }, { status: 400 }));
    await expect(ensureFreshOAuth(ctx)).rejects.toThrow(/rb login/);
    expect(await fs.readFile(credsPath, "utf8")).toBe(before);
  });

  it("does nothing for API key auth", async () => {
    const ctx = createContext({ apiKey: "rb_x", apiBase: API_BASE, logLevel: "error" }, fakeLogger());
    const fetchMock = stubTokenEndpoint(new Response("{}"));
    await ensureFreshOAuth(ctx);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the refreshed tokens in memory when saving them fails, and warns", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    stubTokenEndpoint(Response.json({ access_token: "at_new", refresh_token: "rt_new", expires_in: 3600 }));
    vi.spyOn(nodeFs.promises, "rename").mockRejectedValueOnce(
      Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }),
    );
    await ensureFreshOAuth(ctx);
    expect(ctx.config.oauth?.accessToken).toBe("at_new");
    expect(ctx.config.oauth?.refreshToken).toBe("rt_new");
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ msg: "oauth_save_failed" }));
    // No temp file left next to the credentials.
    expect(await fs.readdir(tmp)).toEqual(["credentials.json"]);
  });

  it("saves through a private temp file and leaves no temp file behind", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    // The CLI's own temp name must never be touched.
    await fs.writeFile(`${credsPath}.tmp`, "cli in progress");
    stubTokenEndpoint(Response.json({ access_token: "at_new", expires_in: 3600 }));
    await ensureFreshOAuth(ctx);
    expect(await fs.readFile(`${credsPath}.tmp`, "utf8")).toBe("cli in progress");
    expect((await fs.readdir(tmp)).sort()).toEqual(["credentials.json", "credentials.json.tmp"]);
  });

  it.skipIf(process.platform === "win32")("saves the credentials file with mode 0600", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    await fs.chmod(credsPath, 0o644);
    stubTokenEndpoint(Response.json({ access_token: "at_new", expires_in: 3600 }));
    await ensureFreshOAuth(ctx);
    expect((await fs.stat(credsPath)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["rb login --api-key replaced it", JSON.stringify({ apiKey: "rb_new" })],
    ["rb logout deleted it", null],
  ])("stops and writes nothing when %s", async (_case, content) => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    if (content === null) await fs.rm(credsPath);
    else await fs.writeFile(credsPath, content);
    const fetchMock = stubTokenEndpoint(Response.json({ access_token: "at_new", expires_in: 3600 }));
    await expect(ensureFreshOAuth(ctx)).rejects.toThrow(/rb login/);
    expect(fetchMock).not.toHaveBeenCalled();
    if (content === null) expect(await fs.readdir(tmp)).toEqual([]);
    else expect(await fs.readFile(credsPath, "utf8")).toBe(content);
  });

  // Two servers (or a server and the CLI) sharing one rotated refresh token:
  // only the first refresh succeeds, the second must pick up its result.
  it("makes one refresh across processes sharing the credentials file", async () => {
    const a = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    const b = createContext({ ...a.config, oauth: a.config.oauth }, fakeLogger());
    let used = false;
    const fetchMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 50));
      if (used) return Response.json({ error: "invalid_grant" }, { status: 400 });
      used = true;
      return Response.json({ access_token: "at_new", refresh_token: "rt_new", expires_in: 3600 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await Promise.all([ensureFreshOAuth(a), ensureFreshOAuth(b)]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(a.config.oauth?.accessToken).toBe("at_new");
    expect(b.config.oauth?.accessToken).toBe("at_new");
    expect(await fs.readdir(tmp)).toEqual(["credentials.json"]);
  });

  it("uses the file's token when a refresh is rejected because the CLI refreshed first", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    const fresh = Date.now() + HOUR;
    vi.stubGlobal("fetch", vi.fn(async () => {
      await fs.writeFile(credsPath, JSON.stringify({ type: "oauth", accessToken: "at_cli", refreshToken: "rt_cli", expiresAt: fresh }));
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }));
    await ensureFreshOAuth(ctx);
    expect(ctx.config.oauth?.accessToken).toBe("at_cli");
  });

  it("takes over a stale lock left by a crashed process", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    const lock = `${credsPath}.lock`;
    await fs.writeFile(lock, "");
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(lock, old, old);
    stubTokenEndpoint(Response.json({ access_token: "at_new", expires_in: 3600 }));
    await ensureFreshOAuth(ctx);
    expect(ctx.config.oauth?.accessToken).toBe("at_new");
    expect(await fs.readdir(tmp)).toEqual(["credentials.json"]);
  });

  it("bounds the refresh request with a timeout", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    const fetchMock = stubTokenEndpoint(Response.json({ access_token: "at_new", expires_in: 3600 }));
    await ensureFreshOAuth(ctx);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("reports an unreachable server as a connection problem, not an expired login", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }));
    const err = await ensureFreshOAuth(ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toMatch(/could not reach/i);
    expect(String(err)).not.toMatch(/expired/);
  });

  it.each([429, 500, 503])("reports HTTP %i as a temporary failure, not an expired login", async (status) => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    stubTokenEndpoint(new Response("busy", { status }));
    const err = await ensureFreshOAuth(ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain(String(status));
    expect(String(err)).not.toMatch(/expired/);
  });

  it.each([400, 401])("reports HTTP %i as an expired login", async (status) => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: Date.now() - 1 });
    stubTokenEndpoint(Response.json({ error: "invalid_grant" }, { status }));
    await expect(ensureFreshOAuth(ctx)).rejects.toThrow(/expired.*rb login/);
  });

  // Matches the CLI: a session saved without an expiry is used until the API rejects it.
  it("uses a session with no expiry as-is", async () => {
    const ctx = await contextWith({ accessToken: "at_old", refreshToken: "rt_old", expiresAt: null });
    const fetchMock = stubTokenEndpoint(new Response("{}"));
    await ensureFreshOAuth(ctx);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(ctx.config.oauth?.accessToken).toBe("at_old");
  });
});
