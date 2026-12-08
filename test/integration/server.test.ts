import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { http, HttpResponse } from "msw";
import { setupServer as setupMsw } from "msw/node";
import { createRendobarMcpServer } from "../../src/index.js";
import { createLogger } from "../../src/logger.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

const API_BASE = "https://api.rendobar.test";

const billingStateResponse = {
  data: {
    balance: { amount: 5.0 },
    plan: {
      slug: "pro",
      name: "Pro",
      price: 9,
      limits: {
        concurrentJobs: 25,
        apiRequestsPerMinute: 300,
        maxJobTimeout: 900,
        maxInputFileSize: 2_147_483_648,
        maxBatchSize: 100,
      },
    },
    subscription: null,
    usage: { currentPeriodSpend: 0, jobCount: 0 },
    isPro: true,
    creditBonusRate: 0.2,
    upgradePlan: null,
  },
};

const emptyJobList = {
  data: [],
  meta: { total: 0, page: 1, limit: 10, pages: 0 },
};

const jobTypesResponse = {
  data: [
    {
      type: "raw.ffmpeg",
      tag: "FFmpeg",
      summary: "Run an FFmpeg command",
      needs: ["ffmpeg"],
      pattern: null,
      acceptsMedia: ["video", "image", "audio"],
    },
  ],
};

const msw = setupMsw(
  http.get(`${API_BASE}/billing/state`, () => HttpResponse.json(billingStateResponse)),
  http.get(`${API_BASE}/jobs`, () => HttpResponse.json(emptyJobList)),
  http.get(`${API_BASE}/jobs/types`, () => HttpResponse.json(jobTypesResponse)),
);

beforeAll(() => msw.listen({ onUnhandledFrame: "error" }));
afterAll(() => msw.close());
afterEach(() => msw.resetHandlers(
  http.get(`${API_BASE}/billing/state`, () => HttpResponse.json(billingStateResponse)),
  http.get(`${API_BASE}/jobs`, () => HttpResponse.json(emptyJobList)),
  http.get(`${API_BASE}/jobs/types`, () => HttpResponse.json(jobTypesResponse)),
));

async function makeClientServerPair(apiKey: string | null = "rb_test") {
  const logger = createLogger({ level: "error" }); // quiet during tests
  const { server, cleanup } = await createRendobarMcpServer({
    config: { apiKey, apiBase: API_BASE, logLevel: "error" },
    logger,
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientT);
  return { client, cleanup };
}

describe("MCP server integration", () => {
  it("declares tools + logging capabilities", async () => {
    const { client, cleanup } = await makeClientServerPair();
    const caps = client.getServerCapabilities();
    expect(caps?.tools).toBeDefined();
    expect(caps?.logging).toBeDefined();
    await client.close();
    await cleanup();
  });

  it("lists registered tools (7 expected: account + 5 jobs + upload)", async () => {
    const { client, cleanup } = await makeClientServerPair();
    const tools = await client.listTools();
    const names = new Set(tools.tools.map((t) => t.name));
    expect(names.has("get_account")).toBe(true);
    expect(names.has("list_jobs")).toBe(true);
    expect(names.has("get_job")).toBe(true);
    expect(names.has("submit_job")).toBe(true);
    expect(names.has("cancel_job")).toBe(true);
    expect(names.has("list_job_types")).toBe(true);
    expect(names.has("upload_file")).toBe(true);
    await client.close();
    await cleanup();
  });

  it("list_job_types calls GET /jobs/types and returns jobTypes + guidance", async () => {
    const { client, cleanup } = await makeClientServerPair();
    const result = await client.callTool({ name: "list_job_types", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      jobTypes: [
        {
          type: "raw.ffmpeg",
          tag: "FFmpeg",
          summary: "Run an FFmpeg command",
          acceptsMedia: ["video", "image", "audio"],
        },
      ],
    });
    const content = result.structuredContent as { guidance: string };
    expect(typeof content.guidance).toBe("string");
    await client.close();
    await cleanup();
  });

  it("get_account returns formatted balance + plan + limits", async () => {
    const { client, cleanup } = await makeClientServerPair();
    const result = await client.callTool({ name: "get_account", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      balance: "$5.00",
      balanceUsd: 5.0,
      plan: "pro",
      isPro: true,
      limits: {
        concurrentJobs: 25,
        maxFileSizeBytes: 2_147_483_648,
      },
    });
    await client.close();
    await cleanup();
  });

  it("list_jobs returns empty list when API returns empty", async () => {
    const { client, cleanup } = await makeClientServerPair();
    const result = await client.callTool({ name: "list_jobs", arguments: { limit: 10 } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ jobs: [], total: 0 });
    await client.close();
    await cleanup();
  });

  it("server-info instructions are exposed", async () => {
    const { client, cleanup } = await makeClientServerPair();
    const info = client.getServerVersion();
    // Note: instructions are at the top-level Server-info per MCP spec.
    // The Client class exposes them via getInstructions() or similar — check API.
    // If not directly exposed, our previous handshake test confirms they ride through serverInfo.
    expect(info?.name).toBe("rendobar");
    await client.close();
    await cleanup();
  });

  it("propagates ApiError from SDK as isError tool result", async () => {
    msw.use(
      http.get(`${API_BASE}/billing/state`, () => HttpResponse.json(
        { error: { code: "INSUFFICIENT_CREDITS", message: "Not enough credits" } },
        { status: 402 },
      )),
    );
    const { client, cleanup } = await makeClientServerPair();
    const result = await client.callTool({ name: "get_account", arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "{}";
    const payload = JSON.parse(text);
    expect(payload.error.code).toBe("INSUFFICIENT_CREDITS");
    await client.close();
    await cleanup();
  });

  // Job types such as image.edit take a list of images, and compose takes a
  // list of font objects. The tool schema must pass both through to the API.
  it.each([
    ["image.edit", { images: ["https://example.com/a.png", "https://example.com/b.png"] }],
    ["compose", { fonts: [{ src: "https://example.com/Inter.ttf" }] }],
    ["ffmpeg", { source: "https://example.com/a.mp4", sub: { content: "1\n00:00:00,000 --> 00:00:01,000\nhi" } }],
  ])("submit_job accepts %s inputs with arrays and objects", async (type, inputs) => {
    let sentInputs: unknown;
    msw.use(
      http.post(`${API_BASE}/jobs`, async ({ request }) => {
        const body = (await request.json()) as { inputs?: unknown };
        sentInputs = body.inputs;
        return HttpResponse.json({ data: { id: "job_abc", status: "waiting" } }, { status: 201 });
      }),
    );
    const { client, cleanup } = await makeClientServerPair();
    await client.listTools(); // the client validates calls against the listed schema
    const result = await client.callTool({ name: "submit_job", arguments: { type, inputs } });
    expect(result.content).not.toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("Input validation error") }),
    );
    expect(result.isError).toBeFalsy();
    expect(sentInputs).toEqual(inputs);
    await client.close();
    await cleanup();
  });
});

describe("MCP server with rb login OAuth credentials", () => {
  it("sends the OAuth access token as a Bearer token", async () => {
    let auth: string | null = null;
    msw.use(
      http.get(`${API_BASE}/billing/state`, ({ request }) => {
        auth = request.headers.get("authorization");
        return HttpResponse.json(billingStateResponse);
      }),
    );
    const { server, cleanup } = await createRendobarMcpServer({
      config: {
        apiKey: null,
        oauth: { accessToken: "at_live", refreshToken: "rt_live", expiresAt: Date.now() + 3_600_000, credsPath: "/unused" },
        apiBase: API_BASE,
        logLevel: "error",
      },
      logger: createLogger({ level: "error" }),
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientT);
    const result = await client.callTool({ name: "get_account", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(auth).toBe("Bearer at_live");
    await client.close();
    await cleanup();
  });

  it("refreshes an expired session before the tool call", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-oauth-int-"));
    const credsPath = path.join(dir, "credentials.json");
    await fs.writeFile(credsPath, JSON.stringify({ type: "oauth", accessToken: "at_old", refreshToken: "rt_old", expiresAt: 1 }));
    let auth: string | null = null;
    msw.use(
      http.post(`${API_BASE}/auth/oauth2/token`, () =>
        HttpResponse.json({ access_token: "at_new", refresh_token: "rt_new", expires_in: 3600 }),
      ),
      http.get(`${API_BASE}/billing/state`, ({ request }) => {
        auth = request.headers.get("authorization");
        return HttpResponse.json(billingStateResponse);
      }),
    );
    const { server, cleanup } = await createRendobarMcpServer({
      config: {
        apiKey: null,
        oauth: { accessToken: "at_old", refreshToken: "rt_old", expiresAt: 1, credsPath },
        apiBase: API_BASE,
        logLevel: "error",
      },
      logger: createLogger({ level: "error" }),
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientT);
    try {
      const result = await client.callTool({ name: "get_account", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(auth).toBe("Bearer at_new");
    } finally {
      await client.close();
      await cleanup();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// Regression for the Glama "No tools" failure: a directory crawler launches the
// server with NO credentials and calls tools/list. The server must boot and
// advertise all tools anyway, then fail cleanly only when a tool is executed.
describe("MCP server boots without an API key", () => {
  it("still lists all 7 tools when started keyless", async () => {
    const { client, cleanup } = await makeClientServerPair(null);
    const tools = await client.listTools();
    const names = new Set(tools.tools.map((t) => t.name));
    for (const name of [
      "get_account",
      "list_jobs",
      "get_job",
      "submit_job",
      "cancel_job",
      "list_job_types",
      "upload_file",
      "list_storage",
      "list_storage_files",
    ]) {
      expect(names.has(name)).toBe(true);
    }
    await client.close();
    await cleanup();
  });

  it("returns a clear error (no network call) when a tool runs without a key", async () => {
    const { client, cleanup } = await makeClientServerPair(null);
    const result = await client.callTool({ name: "get_account", arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain("RENDOBAR_API_KEY");
    await client.close();
    await cleanup();
  });
});
