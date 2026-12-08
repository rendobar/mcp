import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer as setupMsw } from "msw/node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createRendobarMcpServer } from "../../src/index.js";
import { createLogger } from "../../src/logger.js";

const API_BASE = "https://api.rendobar.test";

// A zero-byte plan limit stops an upload that passed the path check right after
// it, so "exceeds plan limit" proves the path was accepted, with no upload mocks.
const msw = setupMsw(
  http.get(`${API_BASE}/billing/state`, () =>
    HttpResponse.json({ data: { plan: { limits: { maxInputFileSize: 0 } } } }),
  ),
);

// upload_file must stay inside the directories the client shares as MCP roots.
describe("upload_file and MCP roots", () => {
  let allowed: string;
  let outside: string;

  beforeAll(async () => {
    msw.listen({ onUnhandledFrame: "error" });
    allowed = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-root-"));
    await fs.writeFile(path.join(allowed, "inside.mp4"), "x");
    outside = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-outside-"));
    await fs.writeFile(path.join(outside, "clip.mp4"), "x");
    await fs.writeFile(path.join(outside, ".env"), "SECRET=1");
  });

  afterAll(async () => {
    msw.close();
    await fs.rm(allowed, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  async function connect(roots: string[] | null) {
    const { server, cleanup } = await createRendobarMcpServer({
      config: { apiKey: "rb_test", apiBase: API_BASE, logLevel: "error" },
      logger: createLogger({ level: "error" }),
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client(
      { name: "test", version: "1.0.0" },
      { capabilities: roots === null ? {} : { roots: {} } },
    );
    if (roots !== null) {
      client.setRequestHandler(ListRootsRequestSchema, () => ({
        roots: roots.map((r) => ({ uri: r.startsWith("file:") ? r : pathToFileURL(r).href })),
      }));
    }
    await client.connect(clientT);
    return { client, cleanup };
  }

  async function upload(roots: string[] | null, file: string): Promise<string> {
    const { client, cleanup } = await connect(roots);
    const result = await client.callTool({ name: "upload_file", arguments: { path: file } });
    await client.close();
    await cleanup();
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ text: string }>;
    return content[0]?.text ?? "";
  }

  it("refuses a file outside the client's roots", async () => {
    expect(await upload([allowed], path.join(outside, "clip.mp4"))).toMatch(/outside the allowed MCP roots/);
  });

  it("refuses a secret file when the client declares no roots", async () => {
    expect(await upload(null, path.join(outside, ".env"))).toMatch(/secret/i);
  });

  it("accepts a file inside the client's roots, read through roots/list", async () => {
    expect(await upload([allowed], path.join(allowed, "inside.mp4"))).toMatch(/exceeds plan limit/);
  });

  it("refuses every file when the client declares roots but lists none", async () => {
    expect(await upload([], path.join(allowed, "inside.mp4"))).toMatch(/outside the allowed MCP roots/);
  });

  it("keeps uploads open when the client declares no roots", async () => {
    expect(await upload(null, path.join(outside, "clip.mp4"))).toMatch(/exceeds plan limit/);
  });

  // An encoded slash makes fileURLToPath throw on every platform.
  it("skips a root it cannot turn into a local path instead of failing every upload", async () => {
    expect(await upload(["file:///bad%2Froot", allowed], path.join(allowed, "inside.mp4"))).toMatch(/exceeds plan limit/);
  });
});
