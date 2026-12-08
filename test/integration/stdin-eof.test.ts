import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { z } from "zod";

const here = path.dirname(fileURLToPath(import.meta.url));
const binPath = path.resolve(here, "..", "..", "dist", "bin.js");

const Rpc = z.object({ id: z.union([z.string(), z.number()]).optional(), method: z.string() });

let server: Server | undefined;
afterEach(() => {
  server?.close();
});

describe("stdin end", () => {
  it("answers the requests already sent before exiting", async () => {
    // A hosted server that takes 500 ms to answer initialize, so stdin ends first.
    server = createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(req.method === "DELETE" ? 200 : 405).end();
        return;
      }
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => {
        const rpc = Rpc.parse(JSON.parse(body));
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "rendobar", version: "1" } } }));
        }, 500);
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const { port } = address satisfies AddressInfo;

    const child = spawn(process.execPath, [binPath], {
      env: { ...process.env, RENDOBAR_API_KEY: "rb_test_dummy", RENDOBAR_MCP_URL: `http://127.0.0.1:${port}/mcp` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (buf: Buffer) => (stdout += buf.toString("utf8")));

    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    };
    child.stdin.end(JSON.stringify(initialize) + "\n");

    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    expect(code).toBe(0);
    const frames = stdout.split("\n").filter((l) => l.trim() !== "").map((l): unknown => JSON.parse(l));
    expect(frames).toEqual([expect.objectContaining({ jsonrpc: "2.0", id: 1, result: expect.objectContaining({ protocolVersion: "2025-06-18" }) })]);
  }, 20_000);
});
