import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { jobTools } from "../../../src/tools/jobs.js";
import { ctx, NO_EXTRA, pickTool } from "./helpers.js";

describe("list_jobs", () => {
  it("surfaces file url + cost on complete; null cost and no output otherwise", async () => {
    const sdk = {
      jobs: {
        list: vi.fn(async () => ({
          data: [
            {
              id: "job_1",
              type: "raw.ffmpeg",
              status: "complete",
              createdAt: 1714560000000,
              cost: { amount: 100_000_000, currency: "USD", formatted: "$0.10" },
              output: {
                data: null,
                file: {
                  url: "https://cdn.rendobar.com/job_1/output.mp4",
                  path: "output.mp4",
                  type: "video",
                  size: 5_000_000,
                },
                files: [
                  {
                    url: "https://cdn.rendobar.com/job_1/output.mp4",
                    path: "output.mp4",
                    type: "video",
                    size: 5_000_000,
                  },
                ],
                expiresAt: 9000,
              },
            },
            {
              id: "job_2",
              type: "raw.ffmpeg",
              status: "failed",
              createdAt: 1714560100000,
              cost: null,
            },
          ],
          meta: { total: 2, page: 1, limit: 10, pages: 1 },
        })),
      },
    };
    const c = ctx(sdk);
    const tool = jobTools().find((t) => t.name === "list_jobs");
    const result = (await tool!.execute({ limit: 10 }, c, {} as never)) as {
      jobs: Record<string, unknown>[];
      total: number;
    };
    expect(result.jobs).toHaveLength(2);
    expect(result.jobs[0]).toMatchObject({
      id: "job_1",
      status: "complete",
      cost: "$0.10",
      output: { url: "https://cdn.rendobar.com/job_1/output.mp4", fileCount: 1 },
    });
    expect(result.jobs[1]?.output).toBeUndefined();
    expect(result.jobs[1]?.cost).toBeNull();
    expect(result.total).toBe(2);
  });

  it("surfaces hasData for a data-only complete job (no file)", async () => {
    const sdk = {
      jobs: {
        list: vi.fn(async () => ({
          data: [
            {
              id: "job_probe",
              type: "probe",
              status: "complete",
              createdAt: 1714560000000,
              cost: { amount: 100_000_000, currency: "USD", formatted: "$0.10" },
              output: {
                data: { durationMs: 60000, width: 1920, height: 1080 },
                file: null,
                files: [],
                expiresAt: null,
              },
            },
          ],
          meta: { total: 1, page: 1, limit: 10, pages: 1 },
        })),
      },
    };
    const c = ctx(sdk);
    const tool = jobTools().find((t) => t.name === "list_jobs");
    const result = (await tool!.execute({ limit: 10 }, c, {} as never)) as {
      jobs: Record<string, unknown>[];
    };
    expect(result.jobs[0]?.output).toEqual({ hasData: true });
  });

  it("passes filters through to SDK", async () => {
    const list = vi.fn(async () => ({ data: [], meta: { total: 0, page: 1, limit: 5, pages: 0 } }));
    const c = ctx({ jobs: { list } });
    const tool = jobTools().find((t) => t.name === "list_jobs");
    await tool!.execute({ status: "complete", type: "raw.ffmpeg", limit: 5 }, c, {} as never);
    expect(list).toHaveBeenCalledWith({ status: "complete", type: "raw.ffmpeg", limit: 5 });
  });
});

describe("get_job", () => {
  it("complete file job surfaces output.file (url + type + meta) + files + cost + durationMs", async () => {
    const file = {
      url: "https://cdn.rendobar.com/job_abc/output.mp4",
      path: "output.mp4",
      type: "video",
      size: 5_000_000,
      sha256: "6d4e00f20563d9c06310b5d44777796b5d4a6ca60fbc86f6349a6ef1d6718995",
      meta: { format: "mp4", width: 1920, height: 1080, durationMs: 60000 },
    };
    const sdk = {
      jobs: {
        get: vi.fn(async (id: string) => ({
          id, orgId: "org_x", type: "raw.ffmpeg", status: "complete",
          inputs: {}, params: {},
          output: {
            data: null,
            file,
            files: [file],
            expiresAt: 9000,
          },
          cost: { amount: 200_000_000, currency: "USD", formatted: "$0.20" },
          createdAt: 1000, dispatchedAt: 1100, startedAt: 1200, completedAt: 5000,
          steps: [], outputCategory: "video",
          logsAvailable: true, settledAt: 5100,
        })),
      },
    };
    const c = ctx({ jobs: sdk.jobs });
    const tool = jobTools().find((t) => t.name === "get_job");
    const result = await tool!.execute({ jobId: "job_abc" }, c, {} as never) as Record<string, unknown>;
    expect(result).toMatchObject({
      id: "job_abc",
      type: "raw.ffmpeg",
      status: "complete",
      cost: "$0.20",
      durationMs: 4000,
      output: {
        file: {
          url: "https://cdn.rendobar.com/job_abc/output.mp4",
          type: "video",
          sha256: "6d4e00f20563d9c06310b5d44777796b5d4a6ca60fbc86f6349a6ef1d6718995",
          meta: { format: "mp4", width: 1920, height: 1080, durationMs: 60000 },
        },
        fileCount: 1,
        expiresAt: 9000,
      },
    });
    // data-only fields absent for a file-only job
    expect((result.output as Record<string, unknown>).data).toBeUndefined();
  });

  it("complete data-only job surfaces output.data with no file", async () => {
    const sdk = {
      jobs: {
        get: vi.fn(async (id: string) => ({
          id, orgId: "org_x", type: "probe", status: "complete",
          inputs: {}, params: {},
          output: {
            data: { durationMs: 60000, width: 1920, height: 1080, codec: "h264" },
            file: null,
            files: [],
            expiresAt: null,
          },
          cost: { amount: 100_000_000, currency: "USD", formatted: "$0.10" },
          createdAt: 1000, dispatchedAt: 1100, startedAt: 1200, completedAt: 5000,
          steps: [], outputCategory: "data",
          logsAvailable: true, settledAt: 5100,
        })),
      },
    };
    const c = ctx({ jobs: sdk.jobs });
    const tool = jobTools().find((t) => t.name === "get_job");
    const result = await tool!.execute({ jobId: "job_probe" }, c, {} as never) as Record<string, unknown>;
    expect(result.output).toEqual({
      data: { durationMs: 60000, width: 1920, height: 1080, codec: "h264" },
    });
    const out = result.output as Record<string, unknown>;
    expect(out.file).toBeUndefined();
    expect(out.files).toBeUndefined();
    expect(out.expiresAt).toBeUndefined();
  });

  it("running job exposes progress + step from typed steps array", async () => {
    const sdk = {
      jobs: {
        get: vi.fn(async () => ({
          id: "job_x", orgId: "org_x", type: "raw.ffmpeg", status: "running",
          inputs: {}, params: {},
          cost: null,
          createdAt: 1000, dispatchedAt: 1100, startedAt: 1200, completedAt: null,
          steps: [
            { id: "s1", name: "download", status: "complete" },
            { id: "s2", name: "execute", status: "running" },
            { id: "s3", name: "upload", status: "pending" },
          ],
          outputCategory: "video",
          logsAvailable: true, settledAt: null,
        })),
      },
    };
    const c = ctx({ jobs: sdk.jobs });
    const tool = jobTools().find((t) => t.name === "get_job");
    const result = await tool!.execute({ jobId: "job_x" }, c, {} as never) as Record<string, unknown>;
    expect(result.progress).toBeCloseTo(0.33, 1);
    expect(result.step).toBe("execute");
  });

  it("failed job exposes error with code, message, detail, retryable", async () => {
    const sdk = {
      jobs: {
        get: vi.fn(async () => ({
          id: "job_x", orgId: "org_x", type: "ffmpeg", status: "failed",
          inputs: {}, params: {},
          error: {
            code: "RUNNER_ERROR",
            message: "Provider returned 500",
            detail: "Conversion failed!\n[libx264 @ 0x..] missing pps",
            retryable: true,
          },
          cost: null,
          createdAt: 1000, dispatchedAt: 1100, startedAt: 1200, completedAt: 2000,
          steps: [], outputCategory: "raw",
          logsAvailable: false, settledAt: 2100,
        })),
      },
    };
    const c = ctx({ jobs: sdk.jobs });
    const tool = jobTools().find((t) => t.name === "get_job");
    const result = await tool!.execute({ jobId: "job_x" }, c, {} as never) as Record<string, unknown>;
    expect(result.error).toMatchObject({
      code: "RUNNER_ERROR",
      message: "Provider returned 500",
      detail: "Conversion failed!\n[libx264 @ 0x..] missing pps",
      retryable: true,
    });
  });

  it("stream output surfaces the manifest file as the headline + files list", async () => {
    const manifest = {
      url: "https://api.rendobar.com/v/job_hls/tok/index.m3u8",
      path: "index.m3u8",
      type: "playlist",
      size: 200,
    };
    const segment = {
      url: "https://api.rendobar.com/v/job_hls/tok/seg_0.ts",
      path: "seg_0.ts",
      type: "video",
      size: 500_000,
    };
    const sdk = {
      jobs: {
        get: vi.fn(async (id: string) => ({
          id, orgId: "org_x", type: "ffmpeg", status: "complete",
          inputs: {}, params: {},
          output: {
            data: null,
            file: manifest,
            files: [manifest, segment],
            expiresAt: 9000,
          },
          cost: { amount: 100_000_000, currency: "USD", formatted: "$0.10" },
          createdAt: 1000, dispatchedAt: 1100, startedAt: 1200, completedAt: 5000,
          steps: [], outputCategory: "video",
          logsAvailable: true, settledAt: 5100,
        })),
      },
    };
    const c = ctx({ jobs: sdk.jobs });
    const tool = jobTools().find((t) => t.name === "get_job");
    const result = await tool!.execute({ jobId: "job_hls" }, c, {} as never) as Record<string, unknown>;
    expect(result.output).toMatchObject({
      file: {
        url: "https://api.rendobar.com/v/job_hls/tok/index.m3u8",
        type: "playlist",
      },
      fileCount: 2,
      expiresAt: 9000,
    });
  });

  it("multi-file (data-only file null) set surfaces files list without a headline file", async () => {
    const frame = {
      url: "https://api.rendobar.com/v/job_set/tok/frame_0001.png",
      path: "frame_0001.png",
      type: "image",
      size: 5000,
    };
    const sdk = {
      jobs: {
        get: vi.fn(async (id: string) => ({
          id, orgId: "org_x", type: "ffmpeg", status: "complete",
          inputs: {}, params: {},
          output: {
            data: null,
            file: null,
            files: [frame, { ...frame, path: "frame_0002.png", url: "https://api.rendobar.com/v/job_set/tok/frame_0002.png" }],
            expiresAt: 9000,
          },
          cost: { amount: 100_000_000, currency: "USD", formatted: "$0.10" },
          createdAt: 1000, dispatchedAt: 1100, startedAt: 1200, completedAt: 5000,
          steps: [], outputCategory: "image",
          logsAvailable: true, settledAt: 5100,
        })),
      },
    };
    const c = ctx({ jobs: sdk.jobs });
    const tool = jobTools().find((t) => t.name === "get_job");
    const result = await tool!.execute({ jobId: "job_set" }, c, {} as never) as Record<string, unknown>;
    expect(result.output).toMatchObject({
      fileCount: 2,
      expiresAt: 9000,
    });
    const out = result.output as Record<string, unknown>;
    expect(out.file).toBeUndefined();
    expect(Array.isArray(out.files)).toBe(true);
  });
});

describe("submit_job", () => {
  it("returns jobId + status from JobCreatedResponse (no data wrap)", async () => {
    const sdk = {
      jobs: {
        create: vi.fn(async () => ({ id: "job_new", status: "waiting" as const })),
      },
    };
    const c = ctx({ jobs: sdk.jobs });
    const tool = jobTools().find((t) => t.name === "submit_job");
    const result = await tool!.execute(
      { type: "raw.ffmpeg", inputs: { source: "https://x/y.mp4" }, params: { command: "ffmpeg -i input output" } },
      c, {} as never,
    );
    expect(result).toEqual({ jobId: "job_new", status: "waiting" });
    expect(sdk.jobs.create).toHaveBeenCalledWith(expect.objectContaining({
      type: "raw.ffmpeg",
      inputs: { source: "https://x/y.mp4" },
    }));
  });

  it("forwards polymorphic inputs (string | {url} | {content} | {job}) verbatim", async () => {
    const create = vi.fn(async () => ({ id: "job_poly", status: "waiting" as const }));
    const c = ctx({ jobs: { create } });
    const tool = jobTools().find((t) => t.name === "submit_job");
    const inputs = {
      "video.mp4": "https://x/y.mp4",
      "clip.mp4": { url: "https://x/z.mp4" },
      "subs.srt": { content: "1\n00:00:00,000 --> 00:00:01,000\nhi" },
      "prior.mp4": { job: "job_abc123" },
    };
    await tool!.execute(
      { type: "raw.ffmpeg", inputs, params: { command: "ffmpeg ..." } },
      c, {} as never,
    );
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ inputs }));
  });
});

describe("submit_job inputs schema — polymorphic ffmpeg sources", () => {
  const inputsSchema = (() => {
    const tool = jobTools().find((t) => t.name === "submit_job");
    if (!tool) throw new Error("submit_job tool not registered");
    const inputs = tool.inputSchema.inputs;
    if (!(inputs instanceof z.ZodType)) throw new Error("inputs schema missing");
    return inputs;
  })();

  it("accepts URL string, {url}, {content}, {job}, and a mixed map", () => {
    expect(inputsSchema.safeParse({ a: "https://x/y.mp4" }).success).toBe(true);
    expect(inputsSchema.safeParse({ a: { url: "https://x/y.mp4" } }).success).toBe(true);
    expect(inputsSchema.safeParse({ a: { content: "file 'a.mp4'" } }).success).toBe(true);
    expect(inputsSchema.safeParse({ a: { job: "job_abc123" } }).success).toBe(true);
    expect(
      inputsSchema.safeParse({
        v: "https://x/y.mp4",
        s: { content: "subs" },
        j: { job: "job_abc123" },
      }).success,
    ).toBe(true);
  });

  it("accepts lists: image.edit images and compose fonts", () => {
    expect(inputsSchema.safeParse({ images: ["https://x/a.png", "https://x/b.png"] }).success).toBe(true);
    expect(inputsSchema.safeParse({ fonts: [{ src: "https://x/Inter.ttf" }] }).success).toBe(true);
  });

  // Per-shape rules ({ ref }, the job_ id format) belong to the API, which knows
  // each job type's inputs. The tool schema rejects only values no type accepts.
  it("rejects scalars that are not strings, and mixed lists", () => {
    expect(inputsSchema.safeParse({ a: 42 }).success).toBe(false);
    expect(inputsSchema.safeParse({ a: true }).success).toBe(false);
    expect(inputsSchema.safeParse({ a: null }).success).toBe(false);
    expect(inputsSchema.safeParse({ a: [1, 2] }).success).toBe(false);
    expect(inputsSchema.safeParse({ a: ["https://x/a.png", { src: "x" }] }).success).toBe(false);
  });
});

describe("cancel_job", () => {
  it("cancels and returns id + status from full Job response", async () => {
    const sdk = {
      jobs: {
        cancel: vi.fn(async (id: string) => ({
          id, orgId: "org_x", type: "raw.ffmpeg", status: "cancelled",
          inputs: {}, params: {},
          cost: null,
          createdAt: 1000, dispatchedAt: null, startedAt: null, completedAt: 2000,
          steps: [], outputCategory: "raw",
          logsAvailable: false, settledAt: 2100,
        })),
      },
    };
    const c = ctx({ jobs: sdk.jobs });
    const tool = jobTools().find((t) => t.name === "cancel_job");
    const result = await tool!.execute({ jobId: "job_x" }, c, {} as never);
    expect(result).toEqual({ id: "job_x", status: "cancelled" });
    expect(sdk.jobs.cancel).toHaveBeenCalledWith("job_x");
  });
});

describe("get_job wait mode", () => {
  const COMPLETE_JOB = {
    id: "job_w",
    type: "ffmpeg",
    status: "complete",
    createdAt: 1000,
    completedAt: 6000,
    steps: [],
    cost: { amount: 100, currency: "USD", formatted: "$0.10" },
    output: { data: null, file: null, files: [], expiresAt: null },
  };

  it("uses jobs.wait when wait:true and returns the terminal result", async () => {
    const sdk = {
      jobs: {
        wait: vi.fn(async () => COMPLETE_JOB),
        get: vi.fn(),
      },
    };
    const c = ctx(sdk);
    const tool = jobTools().find((t) => t.name === "get_job");
    const result = (await tool!.execute(
      { jobId: "job_w", wait: true },
      c,
      { signal: new AbortController().signal } as never,
    )) as Record<string, unknown>;

    expect(sdk.jobs.wait).toHaveBeenCalledWith("job_w", expect.objectContaining({ timeout: 50_000 }));
    expect(sdk.jobs.get).not.toHaveBeenCalled();
    expect(result.status).toBe("complete");
    expect(result.durationMs).toBe(5000);
  });

  it("returns the latest snapshot instead of erroring when the wait times out", async () => {
    const { WaitTimeoutError } = await import("@rendobar/sdk");
    const sdk = {
      jobs: {
        wait: vi.fn(async () => {
          throw new WaitTimeoutError("job_w", "running", 50_000);
        }),
        get: vi.fn(async () => ({
          id: "job_w",
          type: "ffmpeg",
          status: "running",
          createdAt: 1000,
          completedAt: null,
          steps: [
            { name: "download", status: "complete" },
            { name: "execute", status: "running" },
          ],
        })),
      },
    };
    const c = ctx(sdk);
    const tool = jobTools().find((t) => t.name === "get_job");
    const result = (await tool!.execute(
      { jobId: "job_w", wait: true },
      c,
      { signal: new AbortController().signal } as never,
    )) as Record<string, unknown>;

    expect(result.status).toBe("running");
    expect(result.progress).toBe(0.5);
    expect(result.step).toBe("execute");
  });

  it("skips waiting entirely when wait is omitted", async () => {
    const sdk = {
      jobs: {
        wait: vi.fn(),
        get: vi.fn(async () => COMPLETE_JOB),
      },
    };
    const c = ctx(sdk);
    const tool = jobTools().find((t) => t.name === "get_job");
    await tool!.execute({ jobId: "job_w" }, c, { signal: new AbortController().signal } as never);
    expect(sdk.jobs.wait).not.toHaveBeenCalled();
    expect(sdk.jobs.get).toHaveBeenCalledWith("job_w");
  });

  it("forwards step progress notifications while waiting when a progressToken is set", async () => {
    const notifications: Array<Record<string, unknown>> = [];
    const sdk = {
      jobs: {
        wait: vi.fn(async (_id: string, opts: { onProgress?: (j: unknown) => void }) => {
          opts.onProgress?.({
            id: "job_w",
            status: "running",
            steps: [
              { name: "download", status: "complete" },
              { name: "execute", status: "running" },
            ],
          });
          return COMPLETE_JOB;
        }),
        get: vi.fn(),
      },
    };
    const c = ctx(sdk);
    const tool = jobTools().find((t) => t.name === "get_job");
    await tool!.execute(
      { jobId: "job_w", wait: true },
      c,
      {
        signal: new AbortController().signal,
        _meta: { progressToken: "tok_1" },
        sendNotification: async (n: Record<string, unknown>) => {
          notifications.push(n);
        },
      } as never,
    );

    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      method: "notifications/progress",
      params: { progressToken: "tok_1", progress: 1, total: 2 },
    });
  });
});

describe("list_job_types", () => {
  it("reshapes the live registry into jobTypes + guidance", async () => {
    const types = vi.fn(async () => [
      { type: "ffmpeg", tag: "FFmpeg", summary: "Run an FFmpeg command", acceptsMedia: ["video", "image", "audio"] },
      { type: "caption.burn", tag: "Captions", summary: "Burn subtitles into a video", acceptsMedia: ["video"] },
    ]);
    const c = ctx({ jobs: { types } });
    const tool = jobTools().find((t) => t.name === "list_job_types");
    const result = (await tool!.execute({}, c, {} as never)) as {
      jobTypes: Record<string, unknown>[];
      guidance: string;
    };
    expect(types).toHaveBeenCalledTimes(1);
    expect(result.jobTypes).toEqual([
      { type: "ffmpeg", tag: "FFmpeg", summary: "Run an FFmpeg command", acceptsMedia: ["video", "image", "audio"] },
      { type: "caption.burn", tag: "Captions", summary: "Burn subtitles into a video", acceptsMedia: ["video"] },
    ]);
    expect(typeof result.guidance).toBe("string");
    expect(result.guidance.length).toBeGreaterThan(0);
  });

  it("ignores internal fields (needs/pattern/runner) the SDK's type claims but the public endpoint doesn't send", async () => {
    // Regression: the SDK's declared JobType additionally has needs/pattern/runner,
    // but GET /jobs/types deliberately omits them (public shape only). We must not
    // surface or depend on them — only the 4 fields the endpoint actually returns.
    const types = vi.fn(async () => [
      {
        type: "ffmpeg",
        tag: "FFmpeg",
        summary: "Run an FFmpeg command",
        acceptsMedia: ["video"],
        needs: ["ffmpeg"],
        pattern: null,
        runner: { id: "r1", resource: "trigger" },
      },
    ]);
    const c = ctx({ jobs: { types } });
    const tool = jobTools().find((t) => t.name === "list_job_types");
    const result = (await tool!.execute({}, c, {} as never)) as {
      jobTypes: Record<string, unknown>[];
    };
    expect(result.jobTypes[0]).toEqual({
      type: "ffmpeg",
      tag: "FFmpeg",
      summary: "Run an FFmpeg command",
      acceptsMedia: ["video"],
    });
    expect(result.jobTypes[0]?.needs).toBeUndefined();
    expect(result.jobTypes[0]?.pattern).toBeUndefined();
    expect(result.jobTypes[0]?.runner).toBeUndefined();
  });

  it("propagates an API error (e.g. no key / unauthenticated) instead of swallowing it", async () => {
    const types = vi.fn(async () => {
      throw new Error("network down");
    });
    const c = ctx({ jobs: { types } });
    const tool = jobTools().find((t) => t.name === "list_job_types");
    await expect(tool!.execute({}, c, {} as never)).rejects.toThrow("network down");
  });
});

describe("submit_job destinations", () => {
  const submitJob = () => pickTool(jobTools(), "submit_job");
  // Typed with an accepted arg so `.mock.calls[0]?.[0]` below isn't an empty tuple.
  const created = () => vi.fn(async (_input: unknown) => ({ id: "job_1", status: "waiting" }));
  const base = {
    type: "ffmpeg",
    inputs: { source: "storage://prod-media/raw/clip.mp4" },
    params: { command: "ffmpeg -i source -t 2 out.mp4" },
  };

  it("forwards destinations to POST /jobs unchanged", async () => {
    const create = created();
    await submitJob().execute({ ...base, destinations: ["storage://prod-media/exports"] }, ctx({ jobs: { create } }), NO_EXTRA);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ destinations: ["storage://prod-media/exports"] }));
  });

  it("leaves destinations off when the caller names none, so the org default still applies", async () => {
    const create = created();
    await submitJob().execute(base, ctx({ jobs: { create } }), NO_EXTRA);
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty("destinations");
  });

  it("passes an empty list through, which keeps the output off every bucket", async () => {
    const create = created();
    await submitJob().execute({ ...base, destinations: [] }, ctx({ jobs: { create } }), NO_EXTRA);
    expect(create.mock.calls[0]?.[0]).toHaveProperty("destinations", []);
  });

  it("tells the agent where storage ids come from", () => {
    expect(submitJob().description).toContain("list_storage");
  });
});

describe("get_job deliveries", () => {
  const getJob = () => pickTool(jobTools(), "get_job");
  const completeJob = (extra: Record<string, unknown>) => ({
    id: "job_1",
    type: "ffmpeg",
    status: "complete",
    createdAt: 1_000,
    completedAt: 4_000,
    steps: [],
    output: { data: null, file: null, files: [], expiresAt: null },
    ...extra,
  });
  const read = (job: Record<string, unknown>) =>
    getJob().execute({ jobId: "job_1" }, ctx({ jobs: { get: vi.fn(async () => job) } }), NO_EXTRA);

  it("reports each destination's outcome", async () => {
    const deliveries = [
      { storageId: "prod-media", status: "delivered", path: "exports/clip.mp4", url: "https://media.example.com/exports/clip.mp4" },
      { storageId: "archive", status: "failed", reason: "destination_denied" },
      { storageId: "backup", status: "pending" },
    ];
    expect(await read(completeJob({ deliveries }))).toMatchObject({ status: "complete", deliveries });
  });

  it("adds no deliveries key for a job that named no destinations", async () => {
    expect(await read(completeJob({}))).not.toHaveProperty("deliveries");
  });

  it("keeps the well-formed deliveries when one entry is not", async () => {
    const result = await read(completeJob({ deliveries: [{ storageId: "prod-media", status: "delivered" }, { status: 7 }] }));
    expect(result).toMatchObject({ deliveries: [{ storageId: "prod-media", status: "delivered" }] });
  });

  it("drops a deliveries field that is not a list without losing the rest of the job", async () => {
    const result = await read(completeJob({ deliveries: "not a list", cost: { amount: 1, currency: "USD", formatted: "$0.01" } }));
    expect(result).not.toHaveProperty("deliveries");
    expect(result).toMatchObject({ cost: "$0.01" });
  });
});
