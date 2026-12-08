import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { uploadTools } from "../../../src/tools/uploads.js";
import type { RendobarContext } from "../../../src/context.js";

// Pass-through spy: the upload must hand the SDK a file-backed Blob from
// openAsBlob, never a buffer of the whole file (that breaks past 2 GiB).
const openAsBlob = vi.hoisted(() => vi.fn());
const realOpenAsBlob = vi.hoisted(() => ({ fn: null as null | typeof import("node:fs").openAsBlob }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  realOpenAsBlob.fn = real.openAsBlob;
  openAsBlob.mockImplementation(real.openAsBlob);
  return { ...real, openAsBlob };
});

const fakeLogger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  restoreConsole: vi.fn(),
});

const ctx = (overrides: Partial<RendobarContext>): RendobarContext => ({
  logger: fakeLogger(),
  sdk: {} as never,
  config: { apiKey: "rb_x", apiBase: "https://api.rendobar.com", logLevel: "info" as const },
  cachedMaxFileSize: null,
  ...overrides,
});

const billingState = (maxFileSize: number) => ({
  balance: { amount: 5 },
  plan: {
    slug: "pro",
    name: "Pro",
    price: 9,
    limits: {
      concurrentJobs: 25,
      apiRequestsPerMinute: 300,
      maxJobTimeout: 900,
      maxInputFileSize: maxFileSize,
      maxBatchSize: 100,
    },
  },
  subscription: null,
  usage: { currentPeriodSpend: 0, jobCount: 0 },
  isPro: true,
  creditBonusRate: 0.2,
  upgradePlan: null,
});

describe("upload_file", () => {
  let tmp: string;
  let small: string;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-upload-"));
    small = path.join(tmp, "small.txt");
    await fs.writeFile(small, "hello world");
  });

  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("uploads a small file and returns downloadUrl + sizeBytes", async () => {
    const create = vi.fn(async () => ({ url: "https://api.rendobar.com/uploads/dl/abc" }));
    const sdk = {
      uploads: { create },
      billing: { state: vi.fn(async () => billingState(999_999_999)) },
    };
    const c = ctx({ sdk: sdk as never });

    const tool = uploadTools().find((t) => t.name === "upload_file");
    expect(tool).toBeDefined();
    const result = await tool!.execute(
      { path: small },
      c,
      { signal: new AbortController().signal } as never,
    );
    expect(result).toMatchObject({
      downloadUrl: "https://api.rendobar.com/uploads/dl/abc",
      sizeBytes: 11, // "hello world"
    });
    expect(create).toHaveBeenCalledOnce();
  });

  it("respects custom filename", async () => {
    const create = vi.fn(async () => ({ url: "https://x" }));
    const sdk = {
      uploads: { create },
      billing: { state: vi.fn(async () => billingState(999_999_999)) },
    };
    const c = ctx({ sdk: sdk as never });
    const tool = uploadTools().find((t) => t.name === "upload_file");
    await tool!.execute(
      { path: small, filename: "renamed.txt" },
      c,
      { signal: new AbortController().signal } as never,
    );
    expect(create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ filename: "renamed.txt" }),
    );
  });

  it("rejects oversize files using cached limit", async () => {
    const create = vi.fn();
    const sdk = {
      uploads: { create },
      billing: { state: vi.fn() }, // should NOT be called — cache is set
    };
    const c = ctx({ sdk: sdk as never, cachedMaxFileSize: 5 });
    const tool = uploadTools().find((t) => t.name === "upload_file");
    await expect(
      tool!.execute({ path: small }, c, { signal: new AbortController().signal } as never),
    ).rejects.toThrow(/exceeds.*limit/i);
    expect(create).not.toHaveBeenCalled();
    expect(sdk.billing.state).not.toHaveBeenCalled();
  });

  it("populates limit cache via billing.state when cold", async () => {
    const create = vi.fn(async () => ({ url: "https://x" }));
    const billingStateFn = vi.fn(async () => billingState(100));
    const sdk = {
      uploads: { create },
      billing: { state: billingStateFn },
    };
    const c = ctx({ sdk: sdk as never });
    const tool = uploadTools().find((t) => t.name === "upload_file");
    await tool!.execute(
      { path: small },
      c,
      { signal: new AbortController().signal } as never,
    );
    expect(billingStateFn).toHaveBeenCalledOnce();
    expect(c.cachedMaxFileSize).toBe(100);
  });

  it("uploads a file-backed Blob instead of reading the file into memory", async () => {
    const create = vi.fn(async (_file: Blob, _opts: unknown) => ({ url: "https://x" }));
    const sdk = {
      uploads: { create },
      billing: { state: vi.fn(async () => billingState(999_999_999)) },
    };
    const c = ctx({ sdk: sdk as never });
    const tool = uploadTools().find((t) => t.name === "upload_file");
    openAsBlob.mockClear();
    await tool!.execute({ path: small }, c, { signal: new AbortController().signal } as never);
    expect(openAsBlob).toHaveBeenCalledOnce();
    const blob: unknown = await openAsBlob.mock.results[0]?.value;
    expect(create.mock.calls[0]?.[0]).toBe(blob);
    if (!(blob instanceof Blob)) throw new Error("openAsBlob did not return a Blob");
    expect(await blob.text()).toBe("hello world");
  });

  // A buffered copy would still read after the file changes. A file-backed Blob
  // reads from disk at send time and refuses once the file is modified.
  it("hands the SDK a Blob that reads from disk at send time, not a copy", async () => {
    const lazy = path.join(tmp, "lazy.bin");
    await fs.writeFile(lazy, "original");
    let readAfterChange: unknown = "not attempted";
    const create = vi.fn(async (file: Blob) => {
      expect(file.size).toBe(8);
      await fs.writeFile(lazy, "modified on disk");
      readAfterChange = await file.text().catch((e: unknown) => e);
      return { url: "https://x" };
    });
    const sdk = { uploads: { create }, billing: { state: vi.fn(async () => billingState(999_999_999)) } };
    const tool = uploadTools().find((t) => t.name === "upload_file");
    await tool!.execute({ path: lazy }, ctx({ sdk: sdk as never }), { signal: new AbortController().signal } as never);
    expect(readAfterChange).toBeInstanceOf(Error);
  });

  it("refuses when the file is swapped between the path check and opening it", async () => {
    const dir = path.join(tmp, "swap");
    const file = path.join(dir, "clip.mp4");
    await fs.mkdir(dir);
    await fs.writeFile(file, "checked file");
    openAsBlob.mockImplementationOnce(async (p: string) => {
      // Replace the directory after resolveSafe and the stat ran.
      await fs.rename(dir, `${dir}-old`);
      await fs.mkdir(dir);
      await fs.writeFile(file, "different file");
      if (realOpenAsBlob.fn === null) throw new Error("real openAsBlob missing");
      return realOpenAsBlob.fn(p);
    });
    const create = vi.fn();
    const sdk = { uploads: { create }, billing: { state: vi.fn(async () => billingState(999_999_999)) } };
    const tool = uploadTools().find((t) => t.name === "upload_file");
    await expect(
      tool!.execute({ path: file }, ctx({ sdk: sdk as never }), { signal: new AbortController().signal } as never),
    ).rejects.toThrow(/changed while it was being opened/);
    expect(create).not.toHaveBeenCalled();
  });

  it("uploads a file inside the client's MCP roots", async () => {
    const create = vi.fn(async () => ({ url: "https://x" }));
    const sdk = { uploads: { create }, billing: { state: vi.fn(async () => billingState(999_999_999)) } };
    const c = ctx({ sdk: sdk as never, listRoots: async () => [tmp] });
    const tool = uploadTools().find((t) => t.name === "upload_file");
    await tool!.execute({ path: small }, c, { signal: new AbortController().signal } as never);
    expect(create).toHaveBeenCalledOnce();
  });

  it("refuses a file outside the client's MCP roots", async () => {
    const create = vi.fn();
    const other = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-other-"));
    try {
      const c = ctx({ sdk: { uploads: { create } } as never, listRoots: async () => [other] });
      const tool = uploadTools().find((t) => t.name === "upload_file");
      await expect(
        tool!.execute({ path: small }, c, { signal: new AbortController().signal } as never),
      ).rejects.toThrow(/outside the allowed MCP roots/);
      expect(create).not.toHaveBeenCalled();
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });
});
