import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { LOCAL_FILES_INSTRUCTION, startProxy } from "../../src/proxy.js";
import { createLogger } from "../../src/logger.js";
import { createSdk } from "../../src/sdk.js";

const API = "https://api.rendobar.test";
const MCP_URL = `${API}/mcp?toolsets=media,jobs`;
const STORAGE = "https://storage.rendobar.test";

type Seen = {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
  signal: AbortSignal | null;
  redirect: RequestInit["redirect"];
};

const Rpc = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.object({ name: z.string().optional(), arguments: z.record(z.string(), z.unknown()).optional() }).loose().optional(),
});
type Rpc = z.infer<typeof Rpc>;
const AssetInit = z.object({ filename: z.string(), size: z.number() });

const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
const ok = (data: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const errorResult = (code: string) => ({
  isError: true,
  content: [{ type: "text", text: JSON.stringify({ error: { code, message: "No.", retryable: false } }) }],
});

/** A request body as text: JSON strings from the SDK and the transport, Blob parts from an upload. */
async function bodyText(body: RequestInit["body"]): Promise<string | null> {
  if (typeof body === "string") return body;
  if (body instanceof Blob) return body.text();
  if (body instanceof Uint8Array) return Buffer.from(body).toString();
  return null;
}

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

/** The REST upload flow the SDK runs: POST /assets, PUT (or parts), POST /assets/:id/complete. */
function assetsApi(url: string, method: string, body: string | null, opts: { partSize?: number; putUrl?: string }, status?: number): Response {
  if (status !== undefined) {
    return Response.json({ error: { code: "RATE_LIMITED", message: "Too many requests." } }, { status, headers: { "retry-after": "1" } });
  }
  if (method === "POST" && url === `${API}/assets`) {
    const { filename, size } = AssetInit.parse(JSON.parse(body ?? ""));
    if (size > 1000) return Response.json({ error: { code: "FILE_TOO_LARGE", message: "Too big." } }, { status: 413 });
    const data = { id: "asset_1", filename, status: "pending" };
    if (opts.partSize === undefined) {
      return Response.json({ status: "presigned", data, upload: { method: "PUT", url: opts.putUrl ?? `${STORAGE}/one`, expiresAt: 1 } });
    }
    const parts = Array.from({ length: Math.ceil(size / opts.partSize) }, (_, i) => ({ partNumber: i + 1, url: `${STORAGE}/part/${i + 1}` }));
    return Response.json({ status: "multipart", data, upload: { uploadId: "u1", partSize: opts.partSize, parts, expiresAt: 1 } });
  }
  if (method === "POST" && url === `${API}/assets/asset_1/complete`) {
    return Response.json({ data: { id: "asset_1", status: "ready", url: `${API}/assets/asset_1/content` } });
  }
  return Response.json({ error: { code: "NOT_FOUND", message: `No route ${method} ${url}` } }, { status: 404 });
}

/** A fake hosted server, REST API and storage, behind a stubbed global fetch. */
function fakeRemote(opts: { tools?: string[]; partSize?: number; putUrl?: string } = {}) {
  const state: {
    /** Answer every later MCP POST with this HTTP status. */
    status?: number;
    /** Answer every later REST /assets call with this HTTP status. */
    assetsStatus?: number;
    /** Throw this from fetch for every later POST, as Node does for network failures. */
    networkError?: Error;
    holdPuts?: boolean;
    /** Throw this from every storage PUT, as Node does when the host cannot be reached. */
    putError?: Error;
    putAborted?: boolean;
    callAborted?: boolean;
    sseStarted?: boolean;
  } = {};
  const seen: Seen[] = [];
  const calls: Rpc[] = [];
  const answer = (rpc: Rpc): unknown => {
    switch (rpc.method) {
      case "initialize":
        return { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "rendobar", version: "1" }, instructions: "Hosted guide." };
      case "tools/list":
        return { tools: (opts.tools ?? ["get_account", "submit_job"]).map(tool) };
      case "tools/call": {
        const name = rpc.params?.name;
        if (name === "get_account") return ok({ plan: "pro" });
        if (name === "fails") return errorResult("INSUFFICIENT_CREDITS");
        throw new Error(`unexpected tool ${String(name)}`);
      }
      default:
        throw new Error(`unexpected method ${rpc.method}`);
    }
  };

  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init.method ?? "GET";
    const body = await bodyText(init.body);
    seen.push({ method, url, headers: new Headers(init.headers), body, signal: init.signal ?? null, redirect: init.redirect });
    if (url.startsWith(STORAGE) || url.startsWith("http://storage")) {
      if (state.holdPuts) return hang(init.signal, () => (state.putAborted = true));
      if (state.putError) throw state.putError;
      return new Response(null, { status: 200, headers: { etag: `"etag-${url.split("/").pop() ?? ""}"` } });
    }
    if (url.startsWith(`${API}/assets`)) return assetsApi(url, method, body, opts, state.assetsStatus);
    if (method === "DELETE") return new Response(null, { status: 200 });
    if (method !== "POST") return new Response(null, { status: 405 });
    if (state.networkError) throw state.networkError;
    if (state.status !== undefined) {
      return new Response('{"error":{"code":"SOME_CODE","message":"Refused."}}', { status: state.status, headers: { "retry-after": "7" } });
    }
    const rpc = Rpc.parse(JSON.parse(body ?? ""));
    calls.push(rpc);
    if (rpc.method === "tools/call" && rpc.params?.name === "slow") return hang(init.signal, () => (state.callAborted = true));
    if (rpc.method === "tools/call" && rpc.params?.name === "slow_sse") return sseHang(init.signal, () => (state.sseStarted = true));
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: answer(rpc) }, { headers: { "mcp-session-id": "sess_1" } });
  });
  /** The REST and storage requests, in order: what the SDK sent for an upload. */
  const uploadRequests = () => seen.filter((s) => s.url.startsWith(`${API}/assets`) || s.method === "PUT");
  return { seen, calls, state, uploadRequests };
}

/** `roots` are root URIs the client lists, when it declares the roots capability. */
async function connect(roots?: string[], opts: { keyless?: boolean } = {}) {
  const [clientT, local] = InMemoryTransport.createLinkedPair();
  await startProxy({
    local,
    url: new URL(MCP_URL),
    headers: { Authorization: "Bearer rb_test", "X-Rendobar-Client": "mcp/0.0.0-dev" },
    sdk: opts.keyless ? null : createSdk({ apiKey: "rb_test", apiBase: API, client: "mcp/0.0.0-dev" }),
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
    expect(tools.map((t) => t.name)).toEqual(["get_account", "submit_job", "upload_file"]);
  });

  it("lists upload_file once, even if the remote already has a tool by that name", async () => {
    fakeRemote({ tools: ["get_account", "upload_file"] });
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["get_account", "upload_file"]);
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
    // The MCP host on this machine, from initialize's clientInfo.
    expect(req?.headers.get("x-rendobar-host")).toBe("test/1");
  });

  it("adds the local-files line to the hosted server's instructions", async () => {
    fakeRemote();
    const client = await connect();
    expect(client.getInstructions()).toBe(`Hosted guide.\n\n${LOCAL_FILES_INSTRUCTION}`);
    expect(LOCAL_FILES_INSTRUCTION).toMatch(/upload_file first.*Do not call upload_media/);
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
    await vi.waitFor(() => expect(seen.some((s) => s.body?.includes('"slow"'))).toBe(true));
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
  it("uploads through the SDK: init, a PUT without the key or redirects, then complete", async () => {
    const { uploadRequests } = fakeRemote();
    const file = path.join(tmp, "clip.bin");
    await fs.writeFile(file, "hello world");
    const client = await connect();

    const result = await client.callTool({ name: "upload_file", arguments: { path: file } });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ downloadUrl: `${API}/assets/asset_1/content`, sizeBytes: 11 });
    const [init, put, complete] = uploadRequests();
    expect(init).toMatchObject({ method: "POST", url: `${API}/assets` });
    expect(JSON.parse(init?.body ?? "")).toMatchObject({ filename: "clip.bin", size: 11 });
    expect(init?.headers.get("authorization")).toBe("Bearer rb_test");
    expect(init?.headers.get("x-rendobar-client")).toMatch(/^mcp\/0\.0\.0-dev/);
    expect(put).toMatchObject({ method: "PUT", url: `${STORAGE}/one`, body: "hello world", redirect: "error" });
    expect(put?.headers.get("authorization")).toBeNull();
    expect(complete).toMatchObject({ method: "POST", url: `${API}/assets/asset_1/complete` });
  });

  it("sends a multipart upload part by part and completes it with each part's ETag", async () => {
    const { uploadRequests } = fakeRemote({ partSize: 4 });
    const file = path.join(tmp, "big.bin");
    await fs.writeFile(file, "0123456789");
    const client = await connect();

    const result = await client.callTool({ name: "upload_file", arguments: { path: file, filename: "big.mp4" } });

    expect(result.isError).toBeUndefined();
    const puts = uploadRequests().filter((r) => r.method === "PUT");
    expect(puts.map((p) => p.body).sort()).toEqual(["0123", "4567", "89"]);
    expect(puts.every((p) => p.redirect === "error")).toBe(true);
    const complete = uploadRequests().at(-1);
    expect(JSON.parse(complete?.body ?? "")).toEqual({
      parts: [
        { partNumber: 1, etag: '"etag-1"' },
        { partNumber: 2, etag: '"etag-2"' },
        { partNumber: 3, etag: '"etag-3"' },
      ],
    });
  });

  it("returns the API's refusal as the tool result, with its code", async () => {
    fakeRemote();
    const file = path.join(tmp, "huge.bin");
    await fs.writeFile(file, Buffer.alloc(2000));
    const client = await connect();
    const result = await client.callTool({ name: "upload_file", arguments: { path: file } });
    expect(toolError(result)).toMatchObject({ code: "FILE_TOO_LARGE", retryable: false });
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

  it("reports a storage network failure as retryable, with its cause", async () => {
    const { state } = fakeRemote();
    const file = path.join(tmp, "unreachable.bin");
    await fs.writeFile(file, "x");
    const client = await connect();
    state.putError = new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND storage.rendobar.test") });
    const result = await client.callTool({ name: "upload_file", arguments: { path: file } });
    expect(toolError(result)).toMatchObject({ code: "UPLOAD_FAILED", retryable: true });
    expect(toolError(result).message).toMatch(/fetch failed: getaddrinfo ENOTFOUND/);
  }, 10_000);

  it("reports a 429 as retryable, with the Retry-After seconds", async () => {
    const { state } = fakeRemote();
    const file = path.join(tmp, "limited.bin");
    await fs.writeFile(file, "x");
    const client = await connect();
    state.assetsStatus = 429;
    const result = await client.callTool({ name: "upload_file", arguments: { path: file } });
    expect(toolError(result)).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(toolError(result).message).toMatch(/Retry after 1 seconds/);
  }, 10_000);

  it("reports a missing key, a missing file and a refused root without calling the API", async () => {
    const { uploadRequests } = fakeRemote();
    const keyless = await connect(undefined, { keyless: true });
    await fs.writeFile(path.join(tmp, "any.bin"), "x");
    const noKey = await keyless.callTool({ name: "upload_file", arguments: { path: path.join(tmp, "any.bin") } });
    expect(toolError(noKey)).toMatchObject({ code: "UNAUTHORIZED" });

    const client = await connect();
    const missing = await client.callTool({ name: "upload_file", arguments: { path: path.join(tmp, "nope.bin") } });
    expect(missing.isError).toBe(true);
    expect(uploadRequests()).toEqual([]);
  });

  it("enforces the client's roots when it declares them", async () => {
    const { uploadRequests } = fakeRemote();
    const inside = path.join(tmp, "allowed");
    await fs.mkdir(inside, { recursive: true });
    await fs.writeFile(path.join(inside, "ok.bin"), "ok");
    await fs.writeFile(path.join(tmp, "outside.bin"), "no");
    const client = await connect([pathToFileURL(inside).href]);

    const refused = await client.callTool({ name: "upload_file", arguments: { path: path.join(tmp, "outside.bin") } });
    expect(toolError(refused).message).toMatch(/outside the allowed MCP roots/);
    expect(uploadRequests()).toEqual([]);

    const allowed = await client.callTool({ name: "upload_file", arguments: { path: path.join(inside, "ok.bin") } });
    expect(allowed.isError).toBeUndefined();
  });

  it("allows no path when the client declares roots but lists no file: root", async () => {
    for (const roots of [[], ["https://example.test/repo"]]) {
      const { uploadRequests } = fakeRemote();
      await fs.writeFile(path.join(tmp, "any.bin"), "x");
      const client = await connect(roots);
      const result = await client.callTool({ name: "upload_file", arguments: { path: path.join(tmp, "any.bin") } });
      // An empty list fails the roots check; a non-file: root fails the SDK's own root schema.
      expect(toolError(result).message).toMatch(/outside the allowed MCP roots|could not list its roots/);
      expect(uploadRequests()).toEqual([]);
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
