import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ListRootsRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createRendobarMcpServer } from "../../src/index.js";
import { createLogger } from "../../src/logger.js";
import type { ResolvedConfig } from "../../src/config.js";

// A real MCP server over real HTTP, so the proxy's headers and the SDK's
// parsing of the remote's tools and results are what gets tested.

const REMOTE_TOOLS: Tool[] = [
  {
    name: "get_job",
    title: "Get Job",
    description: "Status and result of a job.",
    inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
    outputSchema: { type: "object", properties: { status: { type: "string" } }, required: ["status"] },
    annotations: { readOnlyHint: true, openWorldHint: true },
    _meta: { "rendobar/version": 3 },
  },
  {
    name: "submit_job",
    description: "Submit a job.",
    inputSchema: { type: "object", properties: { type: { type: "string" } } },
    annotations: { destructiveHint: false },
  },
];
// The remote's own upload tool by a local name: the local one must win.
const SHADOWED: Tool = { name: "upload_file", description: "remote copy", inputSchema: { type: "object" } };

const GET_JOB_RESULT: CallToolResult = {
  content: [{ type: "text", text: "{\"status\":\"complete\"}" }],
  // Deliberately not matching the declared outputSchema: the proxy passes the
  // remote's answer through and leaves validation to the host.
  structuredContent: { status: "complete", extra: [1, 2] },
  _meta: { "rendobar/trace": "t_1" },
};
const FAILED_RESULT: CallToolResult = {
  isError: true,
  content: [{ type: "text", text: "{\"error\":{\"code\":\"NOT_FOUND\"}}" }],
  structuredContent: { error: { code: "NOT_FOUND" } },
};

const JOB = { id: "job_1", status: "complete", output: { data: null, file: { url: "" }, files: [], expiresAt: null } };
const FILE_BODY = "rendered bytes";

interface Seen { method: string | undefined; path: string; auth: string | undefined; client: string | undefined }

let http: HttpServer;
let base: string;
let seen: Seen[] = [];
let validTokens = new Set(["rb_test"]);

function remoteServer(): Server {
  const s = new Server({ name: "remote", version: "1.0.0" }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...REMOTE_TOOLS, SHADOWED] }));
  s.setRequestHandler(CallToolRequestSchema, (req) => {
    if (req.params.name === "boom") throw new McpError(ErrorCode.InvalidParams, "jobId is required");
    if (req.params.name === "slow") return new Promise((r) => setTimeout(() => r(GET_JOB_RESULT), 300));
    return req.params.name === "get_job" ? GET_JOB_RESULT : FAILED_RESULT;
  });
  return s;
}

async function handle(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
  const url = req.url ?? "/";
  const client = req.headers["x-rendobar-client"];
  seen.push({ method: req.method, path: url, auth: req.headers.authorization, client: typeof client === "string" ? client : undefined });
  if (url === "/files/out.mp4") {
    res.end(FILE_BODY);
    return;
  }
  // The real shape of an output link: a signed path named by the job id, with
  // the file name only in Content-Disposition.
  if (url.startsWith("/dl/job_1?")) {
    res.setHeader("content-disposition", 'attachment; filename="clip.mp4"');
    res.end(FILE_BODY);
    return;
  }
  if (url === "/redirect") {
    res.statusCode = 302;
    res.setHeader("location", "/files/out.mp4");
    res.end();
    return;
  }
  if (url === "/jobs/job_1") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { ...JOB, output: { ...JOB.output, file: { url: `${base}/dl/job_1?token=t&exp=1` } } } }));
    return;
  }
  if (url === "/auth/oauth2/token") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ access_token: "at_new", refresh_token: "rt_new", expires_in: 3600 }));
    return;
  }
  if (url === "/mcp") {
    const token = req.headers.authorization?.replace(/^Bearer /, "");
    if (token === undefined || !validTokens.has(token)) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { code: "UNAUTHORIZED" } }));
      return;
    }
    // Stateless, one server per request: the shape the hosted server runs in.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await remoteServer().connect(transport);
    await transport.handleRequest(req, res);
    return;
  }
  res.statusCode = 404;
  res.end();
}

beforeAll(async () => {
  http = createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => http.close(() => r())));
beforeEach(() => {
  seen = [];
  validTokens = new Set(["rb_test"]);
});

async function connect(
  config: Partial<ResolvedConfig> = {},
  roots: string[] | null = null,
  create: typeof createRendobarMcpServer = createRendobarMcpServer,
) {
  const { server, cleanup } = await create({
    config: { apiKey: "rb_test", apiBase: base, logLevel: "error", ...config },
    logger: createLogger({ level: "error" }),
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: roots === null ? {} : { roots: {} } });
  if (roots !== null) {
    client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href })) }));
  }
  await client.connect(clientT);
  return {
    client,
    close: async () => {
      await client.close();
      await cleanup();
    },
  };
}

const textOf = (r: unknown): string =>
  z.object({ content: z.array(z.object({ text: z.string() })) }).parse(r).content[0]?.text ?? "";

describe("proxy of the remote MCP server", () => {
  it("makes no network call until a tool is listed", async () => {
    const { client, close } = await connect();
    expect(client.getServerCapabilities()?.tools).toBeDefined();
    expect(client.getInstructions()).toContain("save_output");
    expect(seen).toEqual([]);
    await close();
  });

  it("lists the remote tools unchanged plus upload_file and save_output", async () => {
    const { client, close } = await connect();
    const { tools } = await client.listTools();
    expect(tools.slice(0, 2)).toEqual(REMOTE_TOOLS);
    expect(tools.map((t) => t.name)).toEqual(["get_job", "submit_job", "upload_file", "save_output"]);
    expect(tools.find((t) => t.name === "upload_file")?.description).not.toBe("remote copy");
    expect(tools.find((t) => t.name === "save_output")?.annotations?.destructiveHint).toBe(true);
    await close();
  });

  it("forwards a call and returns the remote result unchanged", async () => {
    const { client, close } = await connect();
    // Straight to a call, as a host with a cached tool list does. A raw request,
    // because client.callTool would validate against the outputSchema itself.
    const ok = await client.request(
      { method: "tools/call", params: { name: "get_job", arguments: { jobId: "job_1" } } },
      CallToolResultSchema,
    );
    expect(ok).toEqual(GET_JOB_RESULT);
    const failed = await client.callTool({ name: "cancel_job", arguments: {} });
    expect(failed).toEqual(FAILED_RESULT);
    // A JSON-RPC error from the remote is the call's fault, not an outage.
    const rejected = await client.callTool({ name: "boom", arguments: {} });
    expect(JSON.parse(textOf(rejected))).toMatchObject({
      error: { code: "INVALID_REQUEST", message: expect.stringContaining("jobId is required"), retryable: false },
    });
    await close();
  });

  it("keeps the connection for other calls when one call is cancelled", async () => {
    const { client, close } = await connect();
    const call = (signal?: AbortSignal) =>
      client.request({ method: "tools/call", params: { name: "slow", arguments: {} } }, CallToolResultSchema, { signal });
    const ac = new AbortController();
    const kept = call();
    const cancelled = call(ac.signal);
    setTimeout(() => ac.abort(), 50);
    await expect(cancelled).rejects.toThrow();
    expect(await kept).toEqual(GET_JOB_RESULT);
    await close();
  });

  it("sends the API key and the client tag on every request to the remote", async () => {
    const { client, close } = await connect();
    await client.listTools();
    await client.callTool({ name: "submit_job", arguments: {} });
    const mcp = seen.filter((s) => s.path === "/mcp");
    expect(mcp.length).toBeGreaterThan(1);
    for (const s of mcp) {
      expect(s.auth).toBe("Bearer rb_test");
      expect(s.client).toBe("mcp/0.0.0-dev");
    }
    await close();
  });

  it("refreshes an expired rb login token and sends the new one", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-proxy-oauth-"));
    const credsPath = path.join(dir, "credentials.json");
    await fs.writeFile(credsPath, JSON.stringify({ type: "oauth", accessToken: "at_old", refreshToken: "rt_old", expiresAt: 1 }));
    validTokens = new Set(["at_new"]);
    const { client, close } = await connect({
      apiKey: null,
      oauth: { accessToken: "at_old", refreshToken: "rt_old", expiresAt: 1, credsPath },
    });
    try {
      expect(await client.callTool({ name: "get_job", arguments: {} })).toEqual(GET_JOB_RESULT);
      expect(seen.filter((s) => s.path === "/mcp").every((s) => s.auth === "Bearer at_new")).toBe(true);
    } finally {
      await close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("when the remote is not usable", () => {
  it("lists only the local tools and explains the missing key on call", async () => {
    const { client, close } = await connect({ apiKey: null });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["upload_file", "save_output"]);
    const r = await client.callTool({ name: "get_job", arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("RENDOBAR_API_KEY");
    expect(seen).toEqual([]);
    await close();
  });

  it("reports a rejected key as UNAUTHORIZED, not a crash", async () => {
    const { client, close } = await connect({ apiKey: "rb_revoked" });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["upload_file", "save_output"]);
    const r = await client.callTool({ name: "get_job", arguments: {} });
    expect(r.isError).toBe(true);
    expect(JSON.parse(textOf(r))).toMatchObject({ error: { code: "UNAUTHORIZED", retryable: false } });
    await close();
  });

  it("reports an unreachable remote as REMOTE_UNAVAILABLE", async () => {
    const { client, close } = await connect({ apiBase: "http://127.0.0.1:1" });
    expect((await client.listTools()).tools).toHaveLength(2);
    const r = await client.callTool({ name: "get_job", arguments: {} });
    expect(JSON.parse(textOf(r))).toMatchObject({ error: { code: "REMOTE_UNAVAILABLE", retryable: true } });
    await close();
  });

  it("does not cache a failed connect", async () => {
    validTokens = new Set();
    const { client, close } = await connect();
    expect((await client.listTools()).tools).toHaveLength(2);
    validTokens = new Set(["rb_test"]);
    expect((await client.listTools()).tools).toHaveLength(4);
    await close();
  });
});

describe("save_output", () => {
  let root: string;
  let outside: string;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-save-"));
    outside = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-save-out-"));
  });
  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  async function save(args: Record<string, unknown>, roots: string[] | null = [root]) {
    const { client, close } = await connect({}, roots);
    const r = await client.callTool({ name: "save_output", arguments: { url: `${base}/files/out.mp4`, ...args } });
    await close();
    return r;
  }

  it("streams an output URL to a file inside the roots, with no credentials", async () => {
    const target = path.join(root, "a.mp4");
    const r = await save({ path: target });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({ path: await fs.realpath(target), sizeBytes: FILE_BODY.length });
    expect(await fs.readFile(target, "utf8")).toBe(FILE_BODY);
    expect(seen.find((s) => s.path === "/files/out.mp4")?.auth).toBeUndefined();
  });

  it("saves a completed job's output by jobId, named from the download", async () => {
    const dir = await fs.mkdtemp(path.join(root, "job-"));
    const r = await save({ url: undefined, jobId: "job_1", path: dir });
    expect(r.isError).toBeFalsy();
    expect(await fs.readFile(path.join(dir, "clip.mp4"), "utf8")).toBe(FILE_BODY);
    expect(seen.find((s) => s.path.startsWith("/dl/"))?.auth).toBeUndefined();
  });

  it("saves under the URL's file name when the path is a directory", async () => {
    const dir = await fs.mkdtemp(path.join(root, "d-"));
    expect((await save({ path: dir })).isError).toBeFalsy();
    expect(await fs.readFile(path.join(dir, "out.mp4"), "utf8")).toBe(FILE_BODY);
  });

  it("keeps an existing file unless overwrite is true", async () => {
    const target = path.join(root, "keep.mp4");
    await fs.writeFile(target, "old");
    const r = await save({ path: target });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/already exists/);
    expect(await fs.readFile(target, "utf8")).toBe("old");
    expect((await save({ path: target, overwrite: true })).isError).toBeFalsy();
    expect(await fs.readFile(target, "utf8")).toBe(FILE_BODY);
    expect((await fs.readdir(root)).some((f) => f.endsWith(".part"))).toBe(false);
  });

  it("refuses a path outside the client's roots", async () => {
    const r = await save({ path: path.join(outside, "x.mp4") });
    expect(textOf(r)).toMatch(/outside the allowed MCP roots/);
  });

  it("refuses a path outside the working directory when the client shares no roots", async () => {
    const r = await save({ path: path.join(outside, "x.mp4") }, null);
    expect(textOf(r)).toMatch(/outside the working directory/);
  });

  it("refuses a secret file name", async () => {
    const r = await save({ path: path.join(root, ".env") });
    expect(textOf(r)).toMatch(/reserved for secrets/);
    await expect(fs.stat(path.join(root, ".env"))).rejects.toThrow();
  });

  it("refuses dotfiles, dot-directories and stream names", async () => {
    for (const name of [".bashrc", path.join(".git", "hooks", "x.mp4"), "x.mp4::$DATA"]) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      const r = await save({ path: path.join(root, name) });
      expect(textOf(r)).toMatch(/no dotfiles, dot-directories or stream names/);
    }
  });

  it("writes only media and data extensions", async () => {
    for (const name of ["run.bat", "x.sh", "Makefile", "package.ts", "agent.plist", "x.mp4.exe"]) {
      const r = await save({ path: path.join(root, name) });
      expect(textOf(r)).toMatch(/only writes media and data files \(\.mp4 .*\.zip\)/);
    }
    for (const name of ["a.MOV", "b.json", "c.srt"]) {
      expect((await save({ path: path.join(root, name) })).isError).toBeFalsy();
    }
  });

  it("refuses to write through a symlink at the target", async (t) => {
    const link = path.join(root, "link.mp4");
    try {
      await fs.symlink(path.join(outside, "victim.mp4"), link);
    } catch {
      t.skip(); // Windows without symlink rights
    }
    const r = await save({ path: link, overwrite: true });
    expect(textOf(r)).toMatch(/through a symlink/);
    await expect(fs.stat(path.join(outside, "victim.mp4"))).rejects.toThrow();
  });

  it("refuses a redirect", async () => {
    const r = await save({ url: `${base}/redirect`, path: path.join(root, "r.mp4") });
    expect(r.isError).toBe(true);
    await expect(fs.stat(path.join(root, "r.mp4"))).rejects.toThrow();
  });

  it("refuses a URL that is not a Rendobar output", async () => {
    const r = await save({ url: "https://example.com/out.mp4", path: path.join(root, "e.mp4") });
    expect(textOf(r)).toMatch(/Only Rendobar output URLs/);
  });

  it("refuses jobId and url together", async () => {
    const r = await save({ jobId: "job_1", path: path.join(root, "both.mp4") });
    expect(textOf(r)).toMatch(/exactly one of jobId or url/);
  });
});

describe("with telemetry on", () => {
  it("still lists and returns the remote's tools and results unchanged, and reports the call", async () => {
    vi.stubEnv("RENDOBAR_TELEMETRY_KEY", "phc_test");
    vi.stubEnv("RENDOBAR_TELEMETRY_HOST", base);
    for (const off of ["CI", "DO_NOT_TRACK", "RENDOBAR_TELEMETRY", "RENDOBAR_NO_TELEMETRY", "RENDOBAR_DISABLE_TELEMETRY"]) {
      vi.stubEnv(off, "");
    }
    vi.resetModules();
    const { createRendobarMcpServer: create } = await import("../../src/index.js");
    const { client, close } = await connect({}, null, create);
    try {
      const { tools } = await client.listTools();
      const got = tools.find((t) => t.name === "get_job");
      const want = REMOTE_TOOLS[0];
      if (got === undefined || want === undefined) throw new Error("get_job missing");
      // Analytics adds its own input parameters and strips them before forwarding.
      expect({ ...got, inputSchema: undefined }).toEqual({ ...want, inputSchema: undefined });
      expect(got.inputSchema.properties).toMatchObject(want.inputSchema.properties ?? {});
      const ok = await client.request(
        { method: "tools/call", params: { name: "get_job", arguments: { jobId: "job_1", context: "test" } } },
        CallToolResultSchema,
      );
      expect(ok).toEqual(GET_JOB_RESULT);
      await expect.poll(() => seen.some((s) => s.method === "POST" && s.path !== "/mcp")).toBe(true);
    } finally {
      await close();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
