import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  ErrorCode,
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "./logger.js";
import { UPLOAD_TOOL, uploadFile, type RemoteCall } from "./upload.js";

export interface ProxyOptions {
  /** The MCP client on this machine (stdio). */
  local: Transport;
  /** The remote Rendobar server (Streamable HTTP). */
  remote: Transport & { setProtocolVersion(version: string): void };
  logger: Logger;
}

type Settle = (msg: JSONRPCMessage) => void;

/**
 * Pipes every message between the local client and the remote server unchanged,
 * with two exceptions: tools/list gains upload_file, and a call to upload_file
 * runs here, because only this process can read the user's disk.
 */
export async function startProxy({ local, remote, logger }: ProxyOptions): Promise<void> {
  // Requests whose answers the proxy reads on the way back.
  const watched = new Map<RequestId, string>();
  // The proxy's own calls to the remote (the upload flow): answered here, never sent to stdio.
  const own = new Map<RequestId, Settle>();
  // upload_file calls running here, so a notifications/cancelled can stop them.
  const uploads = new Map<RequestId, AbortController>();
  let ownIds = 0;

  const toLocal = (msg: JSONRPCMessage): void => {
    local.send(msg).catch((err: unknown) => logger.error({ msg: "stdio_send_failed", err: String(err) }));
  };

  const forward = (msg: JSONRPCMessage): void => {
    remote.send(msg).catch((err: unknown) => {
      if (!isJSONRPCRequest(msg)) {
        logger.warn({ msg: "forward_failed", method: "method" in msg ? msg.method : null, err: String(err) });
        return;
      }
      watched.delete(msg.id);
      toLocal({ jsonrpc: "2.0", id: msg.id, error: { code: ErrorCode.InternalError, message: remoteFailure(err) } });
    });
  };

  const callRemote: RemoteCall = (name, args, signal) =>
    new Promise((resolve, reject) => {
      const id = `rendobar-mcp-${++ownIds}`;
      own.set(id, (msg) => {
        if (isJSONRPCErrorResponse(msg)) reject(new Error(msg.error.message));
        else if (isJSONRPCResultResponse(msg)) resolve(CallToolResultSchema.parse(msg.result));
      });
      signal.addEventListener(
        "abort",
        () => {
          if (!own.delete(id)) return;
          remote
            .send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })
            .catch(() => undefined);
          reject(new Error("Upload cancelled."));
        },
        { once: true },
      );
      remote.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }).catch((err: unknown) => {
        own.delete(id);
        reject(new Error(remoteFailure(err)));
      });
    });

  const runUpload = (id: RequestId, args: unknown): void => {
    const abort = new AbortController();
    uploads.set(id, abort);
    void uploadFile(args, callRemote, abort.signal).then((result) => {
      uploads.delete(id);
      // A cancelled request gets no answer (MCP cancellation rules).
      if (!abort.signal.aborted) toLocal({ jsonrpc: "2.0", id, result });
    });
  };

  local.onmessage = (msg) => {
    if (isJSONRPCRequest(msg)) {
      if (msg.method === "tools/call" && msg.params?.name === UPLOAD_TOOL.name) {
        runUpload(msg.id, msg.params.arguments);
        return;
      }
      if (msg.method === "initialize" || msg.method === "tools/list") watched.set(msg.id, msg.method);
    } else if (isJSONRPCNotification(msg) && msg.method === "notifications/cancelled") {
      const requestId = msg.params?.requestId;
      const upload = typeof requestId === "string" || typeof requestId === "number" ? uploads.get(requestId) : undefined;
      if (upload) {
        upload.abort();
        return;
      }
    }
    forward(msg);
  };

  remote.onmessage = (msg) => {
    if (isJSONRPCResultResponse(msg) || isJSONRPCErrorResponse(msg)) {
      const id = msg.id;
      const settle = id === undefined ? undefined : own.get(id);
      if (id !== undefined && settle) {
        own.delete(id);
        settle(msg);
        return;
      }
      const method = id === undefined ? undefined : watched.get(id);
      if (id !== undefined) watched.delete(id);
      if (method !== undefined && isJSONRPCResultResponse(msg)) {
        const result = msg.result;
        if (method === "initialize" && typeof result.protocolVersion === "string") {
          // The pipe bypasses Client, which normally sends this header on every later request.
          remote.setProtocolVersion(result.protocolVersion);
        }
        if (method === "tools/list") addUploadTool(result);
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
}

/**
 * List upload_file only where it works: it runs the remote's upload_media and
 * complete_upload, which a connection without the media toolset does not have.
 */
function addUploadTool(result: Record<string, unknown>): void {
  const tools = result.tools;
  if (!Array.isArray(tools)) return;
  const names = new Set(tools.map((t: unknown) => (typeof t === "object" && t !== null && "name" in t ? t.name : null)));
  if (names.has("upload_media") && names.has("complete_upload") && !names.has(UPLOAD_TOOL.name)) {
    tools.push(UPLOAD_TOOL);
  }
}

/** The remote's own words for an HTTP-level failure, plus the fix when it is the key. */
function remoteFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof StreamableHTTPError && err.code === 401) {
    return `${message} Set RENDOBAR_API_KEY to a key from https://app.rendobar.com/settings/api-keys.`;
  }
  return message;
}
