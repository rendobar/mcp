import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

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

/** A failed forward, as the agent sees it. */
export interface Failure {
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
}

/** Seconds from a Retry-After header, which is either seconds or an HTTP date. */
function retryAfterSeconds(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.ceil(seconds));
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

/** The hosted server's own words for an HTTP-level failure, plus what to do about it. */
export function describeFailure(err: unknown, retryAfter?: string): Failure {
  if (err instanceof StreamableHTTPError) {
    if (err.code === 401) {
      return { message: `${err.message} Set RENDOBAR_API_KEY to a key from https://app.rendobar.com/settings/api-keys.`, retryable: false };
    }
    if (err.code === 429) {
      const seconds = retryAfterSeconds(retryAfter);
      const wait = seconds === undefined ? "a few seconds" : `${seconds} seconds`;
      return {
        message: `Rendobar is rate limiting this API key. Retry after ${wait}. ${err.message}`,
        retryable: true,
        ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }),
      };
    }
    return { message: err.message, retryable: err.code !== undefined && err.code >= 500 };
  }
  if (err instanceof Error && err.name === "TimeoutError") {
    return { message: "The hosted Rendobar server did not answer in time.", retryable: true };
  }
  if (err instanceof Error) {
    // Node's fetch says only "fetch failed"; the reason (DNS, refused, TLS) is in the cause.
    const cause = err.cause instanceof Error ? err.cause.message : err.cause === undefined ? "" : String(err.cause);
    return { message: cause === "" ? err.message : `${err.message}: ${cause}`, retryable: true };
  }
  return { message: String(err), retryable: false };
}
