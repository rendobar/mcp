import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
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
  await fs.rm(tmp, { recursive: true, force: true });
});

async function contextWith(session: Omit<OAuthSession, "credsPath">): Promise<RendobarContext> {
  const full = { ...session, credsPath };
  await fs.writeFile(credsPath, JSON.stringify({
    type: "oauth",
    accessToken: full.accessToken,
    ...(full.refreshToken === null ? {} : { refreshToken: full.refreshToken }),
    expiresAt: full.expiresAt,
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
});
