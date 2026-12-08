import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  ErrorCode,
  JSONRPCRequestSchema,
  ListRootsResultSchema,
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type JSONRPCRequest,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "./logger.js";
import { CallError, UPLOAD_TOOL, uploadFile, type RemoteCall } from "./upload.js";

export interface ProxyOptions {
  /** The MCP client on this machine (stdio). */
  local: Transport;
  /** The hosted server's Streamable HTTP endpoint. */
  url: URL;
  /** Sent with every request to the hosted server (the API key, client attribution). */
  headers: Record<string, string>;
  logger: Logger;
}

export interface Proxy {
  /** Resolves once no request is waiting on an answer, or after `timeoutMs`. */
  drain(timeoutMs: number): Promise<void>;
  /** Ends the hosted session (bounded) and closes both sides. */
  close(): Promise<void>;
}

const Retryable = z.object({ retryable: z.boolean() });

/** How long a forwarded request may take. Calls that ask the server to wait get longer. */
const REQUEST_TIMEOUT_MS = 120_000;
const WAIT_REQUEST_TIMEOUT_MS = 300_000;
const ROOTS_TIMEOUT_MS = 10_000;

type Settle = (msg: JSONRPCMessage) => void;

/** A failed forward, as the agent sees it. */
interface Failure {
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
}

/**
 * Pipes every message between the local client and the hosted server unchanged,
 * with two exceptions: tools/list gains upload_file, and a call to upload_file
 * runs here, because only this process can read the user's disk.
 */
export async function startProxy({ local, url, headers, logger }: ProxyOptions): Promise<Proxy> {
  // Requests sent to the hosted server and not yet answered, for drain().
  const waiting = new Set<RequestId>();
  // Each request in flight to the hosted server, by JSON-RPC id, so a cancel can abort its HTTP call.
  const inflight = new Map<RequestId, AbortController>();
  // Retry-After from a 429, by id, read when the failed request is answered.
  const retryAfter = new Map<RequestId, string>();
  // Requests the client cancelled: they get no answer (MCP cancellation rules).
  const cancelled = new Set<RequestId>();
  // Requests whose answers the proxy reads on the way back.
  const watched = new Map<RequestId, string>();
  // The proxy's own calls to the hosted server (the upload flow): answered here, never sent to stdio.
  const own = new Map<RequestId, Settle>();
  // The proxy's own requests to the local client (roots/list).
  const asked = new Map<RequestId, Settle>();
  // upload_file calls running here, so a notifications/cancelled can stop them.
  const uploads = new Map<RequestId, AbortController>();
  let ownIds = 0;
  let clientHasRoots = false;

  const remoteFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const request = parseRequest(init?.body);
    // Notifications, answers to the server and the GET stream are not timed: the stream lives for the session.
    if (request === undefined) return fetch(input, init);
    const abort = new AbortController();
    inflight.set(request.id, abort);
    const ended = AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutFor(request))]);
    // Once an SSE reply has started, send() has already resolved, so nothing else would see this
    // abort: end the request here. The identity check skips a request that was answered meanwhile.
    ended.addEventListener("abort", () => {
      if (inflight.get(request.id) === abort) fail(request.id, ended.reason);
    }, { once: true });
    const res = await fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([ended, init.signal]) : ended });
    if (res.status === 429) retryAfter.set(request.id, res.headers.get("retry-after") ?? "");
    return res;
  };

  const remote = new StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: remoteFetch });

  const toLocal = (msg: JSONRPCMessage): void => {
    local.send(msg).catch((err: unknown) => logger.error({ msg: "stdio_send_failed", err: String(err) }));
  };

  /** Clears a finished request's bookkeeping and returns its Retry-After, if a 429 left one. */
  const finish = (id: RequestId): string | undefined => {
    waiting.delete(id);
    inflight.delete(id);
    watched.delete(id);
    const after = retryAfter.get(id);
    retryAfter.delete(id);
    return after;
  };

  /**
   * Ends a request the hosted server will not answer: a failed or aborted HTTP call, or a timeout.
   * Runs once, whichever path sees it first. A cancelled request gets no answer (MCP cancellation
   * rules); any other gets a JSON-RPC error, sent to the client or to the proxy's own caller.
   */
  const fail = (id: RequestId, err: unknown): void => {
    if (!waiting.has(id)) return;
    const { message, ...data } = describeFailure(err, finish(id));
    if (cancelled.delete(id)) return;
    const answer: JSONRPCMessage = { jsonrpc: "2.0", id, error: { code: ErrorCode.InternalError, message, data } };
    const settle = own.get(id);
    if (settle) {
      own.delete(id);
      settle(answer);
      return;
    }
    toLocal(answer);
  };

  const forward = (msg: JSONRPCMessage): void => {
    if (isJSONRPCRequest(msg)) waiting.add(msg.id);
    remote.send(msg).catch((err: unknown) => {
      if (isJSONRPCRequest(msg)) fail(msg.id, err);
      else logger.warn({ msg: "forward_failed", method: "method" in msg ? msg.method : null, err: String(err) });
    });
  };

  const callRemote: RemoteCall = (name, args, signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new CallError("Upload cancelled.", false));
        return;
      }
      const id = `rendobar-mcp-${++ownIds}`;
      waiting.add(id);
      own.set(id, (msg) => {
        if (isJSONRPCErrorResponse(msg)) {
          reject(new CallError(msg.error.message, Retryable.safeParse(msg.error.data).data?.retryable ?? false));
          return;
        }
        if (!isJSONRPCResultResponse(msg)) return;
        const parsed = CallToolResultSchema.safeParse(msg.result);
        if (parsed.success) resolve(parsed.data);
        else reject(new CallError(`The hosted server's ${name} answer is not a tool result.`, false));
      });
      signal.addEventListener(
        "abort",
        () => {
          if (!own.delete(id)) return;
          cancelled.add(id);
          inflight.get(id)?.abort();
          remote.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }).catch(() => undefined);
          reject(new CallError("Upload cancelled.", false));
        },
        { once: true },
      );
      remote.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }).catch((err: unknown) => fail(id, err));
    });

  /** The client's roots as paths, or undefined when it has none to enforce. */
  const listRoots = async (signal: AbortSignal): Promise<string[] | undefined> => {
    if (!clientHasRoots) return undefined;
    // An aborted signal never fires "abort" again, so the wait below would hang until the client answered.
    if (signal.aborted) throw new CallError("Upload cancelled.", false);
    const id = `rendobar-mcp-${++ownIds}`;
    const answer = await new Promise<JSONRPCMessage>((resolve, reject) => {
      asked.set(id, resolve);
      AbortSignal.any([signal, AbortSignal.timeout(ROOTS_TIMEOUT_MS)]).addEventListener(
        "abort",
        () => {
          if (asked.delete(id)) reject(new CallError("The client did not answer roots/list.", true));
        },
        { once: true },
      );
      toLocal({ jsonrpc: "2.0", id, method: "roots/list" });
    });
    const parsed = isJSONRPCResultResponse(answer) ? ListRootsResultSchema.safeParse(answer.result) : undefined;
    // Fail closed: a client that declares roots and cannot list them gets no upload.
    if (!parsed?.success) throw new CallError("The client could not list its roots.", false);
    // A declared list with no file: roots allows no path, so an empty result is returned as is and enforced.
    return parsed.data.roots.flatMap((root) => (root.uri.startsWith("file:") ? [fileURLToPath(root.uri)] : []));
  };

  const runUpload = (id: RequestId, args: unknown): void => {
    const abort = new AbortController();
    uploads.set(id, abort);
    void uploadFile(args, { call: callRemote, roots: listRoots }, abort.signal).then((result) => {
      uploads.delete(id);
      if (!abort.signal.aborted) toLocal({ jsonrpc: "2.0", id, result });
    });
  };

  local.onmessage = (msg) => {
    if ((isJSONRPCResultResponse(msg) || isJSONRPCErrorResponse(msg)) && msg.id !== undefined) {
      const settle = asked.get(msg.id);
      if (settle) {
        asked.delete(msg.id);
        settle(msg);
        return;
      }
    }
    if (isJSONRPCRequest(msg)) {
      if (msg.method === "tools/call" && msg.params?.name === UPLOAD_TOOL.name) {
        runUpload(msg.id, msg.params.arguments);
        return;
      }
      if (msg.method === "initialize") {
        const caps = msg.params?.capabilities;
        clientHasRoots = typeof caps === "object" && caps !== null && "roots" in caps;
      }
      if (msg.method === "initialize" || msg.method === "tools/list") watched.set(msg.id, msg.method);
    } else if (isJSONRPCNotification(msg) && msg.method === "notifications/cancelled") {
      const requestId = msg.params?.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        const upload = uploads.get(requestId);
        if (upload) {
          upload.abort();
          return;
        }
        if (waiting.has(requestId)) {
          cancelled.add(requestId);
          // Not yet in flight when the HTTP call has not started: its answer is dropped instead.
          inflight.get(requestId)?.abort();
        }
      }
    }
    // A cancel is forwarded too, so the hosted server stops the work as well.
    forward(msg);
  };

  remote.onmessage = (msg) => {
    if (isJSONRPCResultResponse(msg) || isJSONRPCErrorResponse(msg)) {
      const id = msg.id;
      if (id !== undefined) {
        // An answer to a request that already ended (cancelled, timed out) has no one waiting.
        if (!waiting.has(id)) return;
        const method = watched.get(id);
        finish(id);
        if (cancelled.delete(id)) return;
        const settle = own.get(id);
        if (settle) {
          own.delete(id);
          settle(msg);
          return;
        }
        if (method !== undefined && isJSONRPCResultResponse(msg)) {
          const result = msg.result;
          if (method === "initialize" && typeof result.protocolVersion === "string") {
            // The pipe bypasses Client, which normally sends this header on every later request.
            remote.setProtocolVersion(result.protocolVersion);
          }
          if (method === "tools/list") addUploadTool(result);
        }
      }
    }
    toLocal(msg);
  };

  let closed = false;
  const closeBoth = (): void => {
    if (closed) return;
    closed = true;
    void local.close();
    void remote.close();
  };
  local.onclose = closeBoth;
  remote.onclose = closeBoth;
  remote.onerror = (err) => logger.debug({ msg: "remote_error", err: String(err) });
  local.onerror = (err) => logger.warn({ msg: "stdio_error", err: String(err) });

  await remote.start();
  await local.start();

  return {
    async drain(timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (waiting.size + uploads.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    async close() {
      // Bounded: a slow network must not hold up the client's shutdown.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        remote.terminateSession().catch(() => undefined),
        new Promise((r) => (timer = setTimeout(r, 2000))),
      ]);
      clearTimeout(timer);
      closeBoth();
    },
  };
}

/** The request a POST body carries, or undefined for a notification, an answer or a batch. */
function parseRequest(body: unknown): JSONRPCRequest | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const parsed = JSONRPCRequestSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** get_job's `wait: true` and submit_job's `wait: <seconds>` hold the call open on purpose. */
function timeoutFor(request: JSONRPCRequest): number {
  const args = request.method === "tools/call" ? request.params?.arguments : undefined;
  const wait = typeof args === "object" && args !== null && "wait" in args ? args.wait : undefined;
  return wait === true || (typeof wait === "number" && wait > 0) ? WAIT_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
}

/**
 * List upload_file only where it works: it runs the hosted upload_media and
 * complete_upload, which a connection without the media toolset does not have.
 * shortcut: checks each tools/list page on its own. The hosted server does not
 * paginate tools/list today; if it starts to, upload_media and the page that
 * should carry upload_file could differ, so track names across pages then.
 */
function addUploadTool(result: Record<string, unknown>): void {
  const tools = result.tools;
  if (!Array.isArray(tools)) return;
  const names = new Set(tools.map((t: unknown) => (typeof t === "object" && t !== null && "name" in t ? t.name : null)));
  if (names.has("upload_media") && names.has("complete_upload") && !names.has(UPLOAD_TOOL.name)) {
    tools.push(UPLOAD_TOOL);
  }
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
