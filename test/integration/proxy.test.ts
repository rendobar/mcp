import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startProxy } from "../../src/proxy.js";
import { createLogger } from "../../src/logger.js";

const MCP_URL = "https://api.rendobar.test/mcp?toolsets=media,jobs";
const STORAGE = "https://storage.rendobar.test";

type Seen = { method: string; url: string; headers: Headers; body: string | Uint8Array | null };
type Rpc = { id?: string | number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };

const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
const ok = (data: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });

/** A fake hosted server and storage, behind a stubbed global fetch. */
function fakeRemote(opts: { tools?: string[]; partSize?: number } = {}) {
  /** Set to make every later POST fail with this HTTP status. */
  const state: { status?: number; holdPuts?: boolean; aborted?: boolean } = {};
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
        if (name === "fails") {
          return { isError: true, content: [{ type: "text", text: '{"error":{"code":"INSUFFICIENT_CREDITS","message":"No credits.","retryable":false}}' }] };
        }
        if (name === "upload_media") {
          const files = args.files as { size: number }[];
          const size = files[0]?.size ?? 0;
          if (size > 1000) {
            return { isError: true, content: [{ type: "text", text: '{"error":{"code":"FILE_TOO_LARGE","message":"Too big.","retryable":false}}' }] };
          }
          const partSize = opts.partSize;
          const upload =
            partSize === undefined
              ? { method: "PUT", url: `${STORAGE}/one`, expiresAt: 1 }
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
    seen.push({ method, url, headers: new Headers(init.headers), body });
    if (url.startsWith(STORAGE) && state.holdPuts) {
      // Never answers: only an abort ends it.
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => {
          state.aborted = true;
          reject(new Error("aborted"));
        });
      });
    }
    if (url.startsWith(STORAGE)) return new Response(null, { status: 200, headers: { etag: `"etag-${url.split("/").pop() ?? ""}"` } });
    if (method !== "POST") return new Response(null, { status: 405 });
    if (state.status !== undefined) {
      return new Response('{"error":{"code":"UNAUTHORIZED","message":"Authentication required."}}', { status: state.status });
    }
    const rpc = JSON.parse(String(body)) as Rpc;
    calls.push(rpc);
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: answer(rpc) }, { headers: { "mcp-session-id": "sess_1" } });
  });
  return { seen, calls, state };
}

async function connect() {
  const remote = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: "Bearer rb_test", "X-Rendobar-Client": "mcp/0.0.0-dev" } },
  });
  const [clientT, local] = InMemoryTransport.createLinkedPair();
  await startProxy({ local, remote, logger: createLogger({ level: "error" }) });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientT);
  return client;
}

let tmp: string;
beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-proxy-"));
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
    expect(result.content).toEqual([{ type: "text", text: '{"error":{"code":"INSUFFICIENT_CREDITS","message":"No credits.","retryable":false}}' }]);
  });

  it("turns an HTTP refusal into a JSON-RPC error that carries the remote's message", async () => {
    const { state } = fakeRemote();
    const client = await connect();
    state.status = 401;
    await expect(client.callTool({ name: "get_account", arguments: {} })).rejects.toThrow(
      /Authentication required.*RENDOBAR_API_KEY/s,
    );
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
    expect(Buffer.from(put?.body as Uint8Array).toString()).toBe("hello world");
  });

  it("sends a multipart upload part by part and completes it with each part's ETag", async () => {
    const { seen, calls } = fakeRemote({ partSize: 4 });
    const file = path.join(tmp, "big.bin");
    await fs.writeFile(file, "0123456789");
    const client = await connect();

    const result = await client.callTool({ name: "upload_file", arguments: { path: file, filename: "big.mp4" } });

    expect(result.isError).toBeUndefined();
    const puts = seen.filter((s) => s.method === "PUT");
    expect(puts.map((p) => Buffer.from(p.body as Uint8Array).toString())).toEqual(["0123", "4567", "89"]);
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
    expect(JSON.stringify(result.content)).toContain("FILE_TOO_LARGE");
  });

  it("reports a missing file as a tool error without calling the remote", async () => {
    const { calls } = fakeRemote();
    const client = await connect();
    const result = await client.callTool({ name: "upload_file", arguments: { path: path.join(tmp, "nope.bin") } });
    expect(result.isError).toBe(true);
    expect(calls.some((c) => c.method === "tools/call")).toBe(false);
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
    await vi.waitFor(() => expect(state.aborted).toBe(true));
  });
});
