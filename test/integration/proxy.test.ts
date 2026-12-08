import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { startProxy } from "../../src/proxy.js";
import { createLogger } from "../../src/logger.js";

const MCP_URL = "https://api.rendobar.test/mcp?toolsets=media,jobs";
const STORAGE = "https://storage.rendobar.test";

type Seen = { method: string; url: string; headers: Headers; body: string | Uint8Array | null; signal: AbortSignal | null };

const Rpc = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.object({ name: z.string().optional(), arguments: z.record(z.string(), z.unknown()).optional() }).loose().optional(),
});
type Rpc = z.infer<typeof Rpc>;
const DeclaredFiles = z.array(z.object({ size: z.number() }));

const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
const ok = (data: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const errorResult = (code: string) => ({
  isError: true,
  content: [{ type: "text", text: JSON.stringify({ error: { code, message: "No.", retryable: false } }) }],
});
const bodyText = (body: string | Uint8Array | null | undefined): string =>
  body instanceof Uint8Array ? Buffer.from(body).toString() : String(body);

/** Never answers: only an abort ends it. */
function hang(signal: AbortSignal | null | undefined, onAbort: () => void): Promise<Response> {
  return new Promise<Response>((_, reject) => {
    signal?.addEventListener("abort", () => {
      onAbort();
      reject(signal.reason);
    });
  });
}

/** An SSE reply whose headers arrive at once and whose events never do, as a slow hosted tool's. */
function sseHang(signal: AbortSignal | null | undefined, onStart: () => void): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      onStart();
      // Real fetch errors the body when its signal aborts; the stub does the same.
      signal?.addEventListener("abort", () => controller.error(signal.reason));
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** A fake hosted server and storage, behind a stubbed global fetch. */
function fakeRemote(opts: { tools?: string[]; partSize?: number; putUrl?: string } = {}) {
  const state: {
    /** Answer every later POST with this HTTP status. */
    status?: number;
    /** Answer only upload_media with this HTTP status. */
    uploadStatus?: number;
    /** Throw this from fetch for every later POST, as Node does for network failures. */
    networkError?: Error;
    holdPuts?: boolean;
    putAborted?: boolean;
    callAborted?: boolean;
    sseStarted?: boolean;
  } = {};
  const seen: Seen[] = [];
  const calls: Rpc[] = [];
  const answer = (rpc: Rpc): unknown => {
    switch (rpc.method) {
      case "initialize":
        return { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "rendobar", version: "1" } };
      case "tools/list":
        return { tools: (opts.tools ?? ["get_account", "upload_media", "complete_upload"]).map(tool) };
      case "tools/call": {
        const name = rpc.params?.name;
        const args = rpc.params?.arguments ?? {};
        if (name === "get_account") return ok({ plan: "pro" });
        if (name === "fails") return errorResult("INSUFFICIENT_CREDITS");
        if (name === "upload_media") {
          const size = DeclaredFiles.parse(args.files)[0]?.size ?? 0;
          if (size > 1000) return errorResult("FILE_TOO_LARGE");
          const partSize = opts.partSize;
          const upload =
            partSize === undefined
              ? { method: "PUT", url: opts.putUrl ?? `${STORAGE}/one`, expiresAt: 1 }
              : {
                  uploadId: "u1",
                  partSize,
                  expiresAt: 1,
                  parts: Array.from({ length: Math.ceil(size / partSize) }, (_, i) => ({ partNumber: i + 1, url: `${STORAGE}/part/${i + 1}` })),
                };
          return ok({ session: { id: "upls_1" }, pageUrl: "x", files: [{ assetId: "ast_1", filename: "a.bin", upload }], howTo: {} });
        }
        if (name === "complete_upload") return ok({ asset: { id: args.assetId, status: "ready", url: "https://api.rendobar.test/assets/ast_1/content" } });
        throw new Error(`unexpected tool ${String(name)}`);
      }
      default:
        throw new Error(`unexpected method ${rpc.method}`);
    }
  };

  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = init.body instanceof Uint8Array || typeof init.body === "string" ? init.body : null;
    seen.push({ method, url, headers: new Headers(init.headers), body, signal: init.signal ?? null });
    if (url.startsWith(STORAGE)) {
      if (state.holdPuts) return hang(init.signal, () => (state.putAborted = true));
      return new Response(null, { status: 200, headers: { etag: `"etag-${url.split("/").pop() ?? ""}"` } });
    }
    if (method === "DELETE") return new Response(null, { status: 200 });
    if (method !== "POST") return new Response(null, { status: 405 });
    if (state.networkError) throw state.networkError;
    if (state.status !== undefined) {
      return new Response('{"error":{"code":"SOME_CODE","message":"Refused."}}', { status: state.status, headers: { "retry-after": "7" } });
    }
    const rpc = Rpc.parse(JSON.parse(bodyText(body)));
    calls.push(rpc);
    if (rpc.method === "tools/call" && rpc.params?.name === "slow") return hang(init.signal, () => (state.callAborted = true));
    if (rpc.method === "tools/call" && rpc.params?.name === "slow_sse") return sseHang(init.signal, () => (state.sseStarted = true));
    if (rpc.method === "tools/call" && rpc.params?.name === "upload_media" && state.uploadStatus !== undefined) {
      return new Response("Too many requests.", { status: state.uploadStatus, headers: { "retry-after": "3" } });
    }
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: answer(rpc) }, { headers: { "mcp-session-id": "sess_1" } });
  });
  return { seen, calls, state };
}

/** `roots` are root URIs the client lists, when it declares the roots capability. */
async function connect(roots?: string[]) {
  const [clientT, local] = InMemoryTransport.createLinkedPair();
  await startProxy({
    local,
    url: new URL(MCP_URL),
    headers: { Authorization: "Bearer rb_test", "X-Rendobar-Client": "mcp/0.0.0-dev" },
    logger: createLogger({ level: "error" }),
  });
  const client = new Client({ name: "test", version: "1" }, roots ? { capabilities: { roots: {} } } : {});
  if (roots) {
    client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: roots.map((uri) => ({ uri })) }));
  }
  await client.connect(clientT);
  return client;
}

/** The JSON-RPC error a forwarded call was answered with. */
async function rpcError(call: Promise<unknown>): Promise<McpError> {
  const err = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof McpError)) throw new Error(`expected an McpError, got ${String(err)}`);
  return err;
}

const errorEnvelope = z.object({ error: z.object({ code: z.string(), message: z.string(), retryable: z.boolean() }) });
const toolError = (result: unknown) => {
  const first = z.object({ content: z.array(z.object({ text: z.string() })) }).parse(result).content[0];
  return errorEnvelope.parse(JSON.parse(first?.text ?? "")).error;
};

let tmp: string;
beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-proxy-")));
});
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("tools/list", () => {
  it("is the remote's list plus upload_file", async () => {
    fakeRemote();
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["get_account", "upload_media", "complete_upload", "upload_file"]);
  });

  it("leaves upload_file out when the remote has no upload flow", async () => {
    fakeRemote({ tools: ["get_account"] });
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["get_account"]);
  });
});

describe("tools/call", () => {
  it("is forwarded to the remote URL with the API key and the session headers", async () => {
    const { seen, calls } = fakeRemote();
    const client = await connect();
    const result = await client.callTool({ name: "get_account", arguments: {} });
    expect(result.structuredContent).toEqual({ plan: "pro" });

    expect(calls.at(-1)).toMatchObject({ method: "tools/call", params: { name: "get_account" } });
    const req = seen.at(-1);
    expect(req?.url).toBe(MCP_URL);
    expect(req?.headers.get("authorization")).toBe("Bearer rb_test");
    expect(req?.headers.get("x-rendobar-client")).toBe("mcp/0.0.0-dev");
    expect(req?.headers.get("mcp-session-id")).toBe("sess_1");
    expect(req?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
  });

  it("passes the remote's tool errors through unchanged", async () => {
    fakeRemote();
    const client = await connect();
    const result = await client.callTool({ name: "fails", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(errorResult("INSUFFICIENT_CREDITS").content);
  });

  it("turns a 401 into a JSON-RPC error that carries the remote's message and names the key", async () => {
    const { state } = fakeRemote();
    const client = await connect();
    state.status = 401;
    const err = await rpcError(client.callTool({ name: "get_account", arguments: {} }));
    expect(err.message).toMatch(/Refused.*RENDOBAR_API_KEY/s);
    expect(err.data).toEqual({ retryable: false });
  });

  it("turns a 429 into a retryable error with the Retry-After seconds", async () => {
    const { state } = fakeRemote();
    const client = await connect();
    state.status = 429;
    const err = await rpcError(client.callTool({ name: "get_account", arguments: {} }));
    expect(err.message).toMatch(/Retry after 7 seconds/);
    expect(err.data).toEqual({ retryable: true, retryAfterSeconds: 7 });
  });

  it("names the network failure's cause, not only 'fetch failed'", async () => {
    const { state } = fakeRemote();
    const client = await connect();
    state.networkError = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 10.0.0.1:443") });
    const err = await rpcError(client.callTool({ name: "get_account", arguments: {} }));
    expect(err.message).toMatch(/fetch failed: connect ECONNREFUSED/);
    expect(err.data).toEqual({ retryable: true });
  });

  it("aborts the forwarded HTTP call when the client cancels, and forwards the cancel", async () => {
    const { state, calls, seen } = fakeRemote();
    const client = await connect();
    const abort = new AbortController();
    const call = client.callTool({ name: "slow", arguments: {} }, undefined, { signal: abort.signal });
    await vi.waitFor(() => expect(seen.some((s) => s.body !== null && bodyText(s.body).includes('"slow"'))).toBe(true));
    abort.abort();

    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(state.callAborted).toBe(true));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "notifications/cancelled")).toBe(true));
  });

  it("answers an SSE reply that times out with a retryable timeout error", async () => {
    const { state } = fakeRemote();
    const client = await connect();
    // Stand-in timers, so the test fires the timeout instead of waiting 120 s.
    const timers: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const timer = new AbortController();
      timers.push(timer);
      return timer.signal;
    });
    const call = rpcError(client.callTool({ name: "slow_sse", arguments: {} }));
    await vi.waitFor(() => expect(state.sseStarted).toBe(true));
    timers.at(-1)?.abort(new DOMException("The operation timed out.", "TimeoutError"));

    const err = await call;
    expect(err.message).toMatch(/did not answer in time/);
    expect(err.data).toEqual({ retryable: true });
    timeout.mockRestore();
  });

  it("gives every forwarded request a timeout, longer for calls that wait", async () => {
    const { seen } = fakeRemote();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const client = await connect();
    await client.callTool({ name: "get_account", arguments: {} });
    await client.callTool({ name: "get_account", arguments: { wait: true } });
    expect(timeout.mock.calls.map((c) => c[0]).slice(-2)).toEqual([120_000, 300_000]);
    expect(seen.at(-1)?.signal).not.toBeNull();
    timeout.mockRestore();
  });
});

describe("upload_file", () => {
  it("PUTs the file to the presigned URL, without the API key, then completes the upload", async () => {
    const { seen, calls } = fakeRemote();
    const file = path.join(tmp, "clip.bin");
    await fs.writeFile(file, "hello world");
    const client = await connect();

    const result = await client.callTool({ name: "upload_file", arguments: { path: file } });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ downloadUrl: "https://api.rendobar.test/assets/ast_1/content", sizeBytes: 11 });
    const toolCalls = calls.filter((c) => c.method === "tools/call").map((c) => c.params);
    expect(toolCalls).toEqual([
      { name: "upload_media", arguments: { files: [{ filename: "clip.bin", size: 11 }] } },
      { name: "complete_upload", arguments: { assetId: "ast_1" } },
    ]);
    const put = seen.find((s) => s.method === "PUT");
    expect(put?.url).toBe(`${STORAGE}/one`);
    expect(put?.headers.get("authorization")).toBeNull();
    expect(bodyText(put?.body)).toBe("hello world");
  });

  it("sends a multipart upload part by part and completes it with each part's ETag", async () => {
    const { seen, calls } = fakeRemote({ partSize: 4 });
    const file = path.join(tmp, "big.bin");
    await fs.writeFile(file, "0123456789");
    const client = await connect();

    const result = await client.callTool({ name: "upload_file", arguments: { path: file, filename: "big.mp4" } });

    expect(result.isError).toBeUndefined();
    const puts = seen.filter((s) => s.method === "PUT");
    expect(puts.map((p) => bodyText(p.body))).toEqual(["0123", "4567", "89"]);
    expect(calls.filter((c) => c.method === "tools/call").at(-1)?.params).toEqual({
      name: "complete_upload",
      arguments: {
        assetId: "ast_1",
        parts: [
          { partNumber: 1, etag: '"etag-1"' },
          { partNumber: 2, etag: '"etag-2"' },
          { partNumber: 3, etag: '"etag-3"' },
        ],
      },
    });
  });

  it("returns the remote's refusal as the tool result", async () => {
    fakeRemote();
    const file = path.join(tmp, "huge.bin");
    await fs.writeFile(file, Buffer.alloc(2000));
    const client = await connect();
    const result = await client.callTool({ name: "upload_file", arguments: { path: file } });
    expect(result.isError).toBe(true);
    expect(toolError(result).code).toBe("FILE_TOO_LARGE");
  });

  it("refuses to send the file to a storage URL that is not https", async () => {
    const { seen } = fakeRemote({ putUrl: "http://storage.rendobar.test/one" });
    const file = path.join(tmp, "plain.bin");
    await fs.writeFile(file, "x");
    const client = await connect();
    const result = await client.callTool({ name: "upload_file", arguments: { path: file } });
    expect(toolError(result).message).toMatch(/not https/);
    expect(seen.some((s) => s.method === "PUT")).toBe(false);
  });

  it("reports a 429 in the upload flow as retryable", async () => {
    const { state } = fakeRemote();
    const file = path.join(tmp, "limited.bin");
    await fs.writeFile(file, "x");
    const client = await connect();
    state.uploadStatus = 429;
    const result = await client.callTool({ name: "upload_file", arguments: { path: file } });
    expect(result.isError).toBe(true);
    expect(toolError(result)).toMatchObject({ code: "UPLOAD_FAILED", retryable: true });
    expect(toolError(result).message).toMatch(/Retry after 3 seconds/);
  });

  it("reports a missing file as a tool error without calling the remote", async () => {
    const { calls } = fakeRemote();
    const client = await connect();
    const result = await client.callTool({ name: "upload_file", arguments: { path: path.join(tmp, "nope.bin") } });
    expect(result.isError).toBe(true);
    expect(calls.some((c) => c.method === "tools/call")).toBe(false);
  });

  it("enforces the client's roots when it declares them", async () => {
    const { calls } = fakeRemote();
    const inside = path.join(tmp, "allowed");
    await fs.mkdir(inside, { recursive: true });
    await fs.writeFile(path.join(inside, "ok.bin"), "ok");
    await fs.writeFile(path.join(tmp, "outside.bin"), "no");
    const client = await connect([pathToFileURL(inside).href]);

    const refused = await client.callTool({ name: "upload_file", arguments: { path: path.join(tmp, "outside.bin") } });
    expect(refused.isError).toBe(true);
    expect(toolError(refused).message).toMatch(/outside the allowed MCP roots/);
    expect(calls.some((c) => c.method === "tools/call")).toBe(false);

    const allowed = await client.callTool({ name: "upload_file", arguments: { path: path.join(inside, "ok.bin") } });
    expect(allowed.isError).toBeUndefined();
  });

  it("allows no path when the client declares roots but lists no file: root", async () => {
    for (const roots of [[], ["https://example.test/repo"]]) {
      const { calls } = fakeRemote();
      await fs.writeFile(path.join(tmp, "any.bin"), "x");
      const client = await connect(roots);
      const result = await client.callTool({ name: "upload_file", arguments: { path: path.join(tmp, "any.bin") } });
      // An empty list fails the roots check; a non-file: root fails the SDK's own root schema.
      expect(toolError(result).message).toMatch(/outside the allowed MCP roots|could not list its roots/);
      expect(calls.some((c) => c.method === "tools/call")).toBe(false);
      vi.unstubAllGlobals();
    }
  });

  it("stops the upload when the client cancels the call", async () => {
    const { state, seen } = fakeRemote();
    state.holdPuts = true;
    const file = path.join(tmp, "slow.bin");
    await fs.writeFile(file, "slow");
    const client = await connect();

    const abort = new AbortController();
    const call = client.callTool({ name: "upload_file", arguments: { path: file } }, undefined, { signal: abort.signal });
    await vi.waitFor(() => expect(seen.some((s) => s.method === "PUT")).toBe(true));
    abort.abort();

    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(state.putAborted).toBe(true));
  });
});
