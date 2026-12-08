import { describe, it, expect, afterEach, vi } from "vitest";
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
  server?.closeAllConnections();
  server?.close();
});

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const initializeResult = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "rendobar", version: "1" } };

/** Starts the stub hosted server and returns its /mcp URL. */
async function listen(handle: (rpc: z.infer<typeof Rpc>, res: import("node:http").ServerResponse) => void): Promise<string> {
  server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(req.method === "DELETE" ? 200 : 405).end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => handle(Rpc.parse(JSON.parse(body)), res));
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const { port } = address satisfies AddressInfo;
  return `http://127.0.0.1:${port}/mcp`;
}

function spawnProxy(url: string) {
  const child = spawn(process.execPath, [binPath], {
    env: { ...process.env, RENDOBAR_API_KEY: "rb_test_dummy", RENDOBAR_MCP_URL: url },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out = { stdout: "" };
  child.stdout.on("data", (buf: Buffer) => (out.stdout += buf.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const frames = () => out.stdout.split("\n").filter((l) => l.trim() !== "").map((l): unknown => JSON.parse(l));
  return { child, exited, frames };
}

describe("stdin end", () => {
  it("answers the requests already sent before exiting", async () => {
    // A hosted server that takes 500 ms to answer initialize, so stdin ends first.
    const url = await listen((rpc, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: initializeResult }));
      }, 500);
    });
    const { child, exited, frames } = spawnProxy(url);
    child.stdin.end(JSON.stringify(initialize) + "\n");

    expect(await exited).toBe(0);
    expect(frames()).toEqual([expect.objectContaining({ jsonrpc: "2.0", id: 1, result: expect.objectContaining({ protocolVersion: "2025-06-18" }) })]);
  }, 20_000);

  it("exits promptly after a cancelled request whose SSE reply had already started", async () => {
    let sseOpen = false;
    const url = await listen((rpc, res) => {
      if (rpc.id === undefined) {
        res.writeHead(202).end();
      } else if (rpc.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: initializeResult }));
      } else {
        // tools/list: the SSE headers go out at once and no event ever follows.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        sseOpen = true;
      }
    });
    const { child, exited, frames } = spawnProxy(url);
    const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + "\n");
    send(initialize);
    await vi.waitFor(() => expect(frames()).toHaveLength(1), { timeout: 5000 });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await vi.waitFor(() => expect(sseOpen).toBe(true), { timeout: 5000 });
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    const started = Date.now();
    child.stdin.end();

    expect(await exited).toBe(0);
    // Well under the 60 s drain: the cancelled request no longer counts as pending.
    expect(Date.now() - started).toBeLessThan(5000);
    // The cancelled tools/list gets no answer.
    expect(frames()).toEqual([expect.objectContaining({ id: 1 })]);
  }, 20_000);
});
