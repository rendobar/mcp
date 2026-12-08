import { createClient, isApiError, type RendobarClient } from "@rendobar/sdk";
import { isSecureUrl } from "./config.js";
import type { Logger } from "./logger.js";

/** A failure the agent should see as-is, with whether trying again can help. */
export class CallError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "CallError";
  }
}

export interface SdkOptions {
  apiKey: string;
  apiBase: string;
  /** X-Rendobar-Client value, so this traffic is not counted as the bare SDK's. */
  client: string;
}

/**
 * The one SDK client this process uses. Its fetch lets the SDK's own API calls
 * through unchanged and holds every other request, which is a presigned storage
 * PUT, to https with redirects refused. The SDK sends no key with those PUTs:
 * the presigned URL is the credential, so it must not travel in clear or be
 * followed to a host that did not sign it.
 */
export function createSdk({ apiKey, apiBase, client }: SdkOptions): RendobarClient {
  const api = new URL(apiBase).origin;
  const guarded: typeof globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).origin === api) return fetch(input, init);
    if (!isSecureUrl(url)) return Promise.reject(new CallError("Rendobar returned an upload URL that is not https.", false));
    return fetch(input, { ...init, redirect: "error" });
  };
  return createClient({ apiKey, baseUrl: apiBase, client, fetch: guarded });
}

/**
 * Checks the key once at startup with the cheapest authenticated call, so a
 * revoked or mistyped key shows up in the client's server log at once rather
 * than as a refusal on the first tool call. Never blocks startup and never
 * exits: a network blip at boot must not take the server down.
 */
export async function checkApiKey(sdk: RendobarClient, logger: Logger): Promise<void> {
  try {
    await sdk.account.capabilities();
    logger.debug({ msg: "api_key_ok" });
  } catch (e) {
    if (isApiError(e) && e.statusCode === 401) {
      logger.error({
        msg: "invalid_api_key",
        detail:
          "Rendobar refused this API key (HTTP 401). Create a key at https://app.rendobar.com/settings/api-keys " +
          "and set RENDOBAR_API_KEY, pass --api-key, or run `rb login`.",
      });
      return;
    }
    logger.warn({ msg: "api_key_check_failed", err: e instanceof Error ? e.message : String(e) });
  }
}
