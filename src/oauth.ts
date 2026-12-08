import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ConfigError, oauthFromCreds, readCredsFile, type OAuthSession } from "./config.js";
import { createSdk, type RendobarContext } from "./context.js";

// Mirrors the CLI's refreshTokenIfNeeded (cli/src/lib/auth.ts): same client id,
// same endpoint, same 60 s early refresh, same file. The server runs for hours
// and access tokens last about one, so this runs before every tool call.
const CLI_CLIENT_ID = "rendobar-cli";
const REFRESH_BUFFER_MS = 60_000;
// A lock older than this was left by a crashed process. A refresh takes well
// under it, so a live holder is never broken.
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 15_000;
// Every tool call waits on a refresh in progress, so it must not hang.
const REFRESH_TIMEOUT_MS = 10_000;
const SESSION_EXPIRED =
  "Your Rendobar login has expired. Run 'rb login' to sign in again, then retry.";

const tokenResponseSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.number(),
});

const inflight = new WeakMap<RendobarContext, Promise<void>>();

const isFresh = (s: OAuthSession): boolean =>
  s.expiresAt === null || s.expiresAt > Date.now() + REFRESH_BUFFER_MS;

/** Refresh the `rb login` access token when it is about to expire. No-op for API keys. */
export async function ensureFreshOAuth(ctx: RendobarContext): Promise<void> {
  const session = ctx.config.oauth;
  if (!session || isFresh(session)) return;
  // One refresh for concurrent tool calls: a rotated refresh token works once.
  let pending = inflight.get(ctx);
  if (pending === undefined) {
    pending = refresh(ctx, session).finally(() => inflight.delete(ctx));
    inflight.set(ctx, pending);
  }
  await pending;
}

async function refresh(ctx: RendobarContext, session: OAuthSession): Promise<void> {
  const unlock = await lock(session.credsPath);
  try {
    await refreshLocked(ctx, session);
  } finally {
    await unlock();
  }
}

async function refreshLocked(ctx: RendobarContext, session: OAuthSession): Promise<void> {
  // The file is the source of truth. The CLI may have refreshed since this
  // server started, and its token wins over our older one. If the file is gone
  // or holds an API key now (rb logout, rb login --api-key), the user ended
  // this session: stop, and never write OAuth back over their choice.
  const current = oauthFromCreds(await readCredsFile(session.credsPath), session.credsPath);
  if (current === null) throw new ConfigError(SESSION_EXPIRED);
  if (isFresh(current)) return use(ctx, current);
  if (current.refreshToken === null) throw new ConfigError(SESSION_EXPIRED);

  let res: Response;
  try {
    res = await fetch(`${ctx.config.apiBase}/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: current.refreshToken,
        client_id: CLI_CLIENT_ID,
      }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
  } catch (e) {
    throw new ConfigError(`Could not reach Rendobar to refresh your login (${String(e)}). Retry in a moment.`);
  }
  if (!res.ok) {
    // The CLI takes no lock, so it may have used the same refresh token first.
    // Its result is in the file. Unlike the CLI, never delete the file.
    const latest = oauthFromCreds(await readCredsFile(session.credsPath), session.credsPath);
    if (latest !== null && isFresh(latest)) return use(ctx, latest);
    // 400 invalid_grant and 401 mean the refresh token is dead. Anything else
    // (429, 5xx) is the server's problem and a retry can succeed.
    if (res.status === 400 || res.status === 401) throw new ConfigError(SESSION_EXPIRED);
    throw new ConfigError(`Could not refresh your Rendobar login: the server answered HTTP ${res.status}. Retry in a moment.`);
  }
  const token = tokenResponseSchema.safeParse(await res.json());
  if (!token.success) throw new ConfigError(SESSION_EXPIRED);

  const next: OAuthSession = {
    accessToken: token.data.access_token,
    refreshToken: token.data.refresh_token ?? current.refreshToken,
    expiresAt: Date.now() + token.data.expires_in * 1000,
    credsPath: session.credsPath,
  };
  // Use the new tokens first: the refresh token may have rotated, so losing
  // them to a failed write would end the session.
  use(ctx, next);
  try {
    await save(next);
  } catch (e) {
    ctx.logger.warn({ msg: "oauth_save_failed", detail: "Refreshed login kept in memory only; rb may ask you to sign in again.", err: String(e) });
  }
}

function use(ctx: RendobarContext, session: OAuthSession): void {
  ctx.config.oauth = session;
  ctx.sdk = createSdk(ctx.config);
}

/** Write the new tokens back so `rb` keeps working, keeping any other fields (identity). */
async function save(session: OAuthSession): Promise<void> {
  let existing: Record<string, unknown> = {};
  try {
    const parsed = z.record(z.string(), z.unknown()).safeParse(
      JSON.parse(await fs.readFile(session.credsPath, "utf8")),
    );
    if (parsed.success) existing = parsed.data;
  } catch {
    // Missing or unreadable: write a fresh file.
  }
  const { refreshToken, accessToken, expiresAt } = session;
  const json = JSON.stringify(
    { ...existing, type: "oauth", accessToken, ...(refreshToken === null ? {} : { refreshToken }), expiresAt },
    null,
    2,
  );
  // Own temp name (the CLI uses `<file>.tmp`), created fresh, then 0600 even
  // where the umask or an existing file would leave it wider.
  const tmp = `${session.credsPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, json, { flag: "wx", mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, session.credsPath);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

/**
 * Cross-process lock beside the credentials file, so two servers sharing one
 * login do not both spend the same rotating refresh token. Best effort: where
 * the lock cannot be created at all (read-only directory) the refresh runs
 * without it, and the re-read on rejection covers the race.
 */
async function lock(credsPath: string): Promise<() => Promise<void>> {
  const lockPath = `${credsPath}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await (await fs.open(lockPath, "wx")).close();
      return () => fs.rm(lockPath, { force: true });
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) return async () => {};
    }
    const age = await fs.stat(lockPath).then((st) => Date.now() - st.mtimeMs, () => 0);
    if (age > LOCK_STALE_MS) {
      await fs.rm(lockPath, { force: true });
    } else if (Date.now() > deadline) {
      throw new ConfigError("Another process is refreshing your Rendobar login. Retry in a moment.");
    } else {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
