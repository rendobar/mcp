import { z } from "zod";
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { defineTool, type AnyToolDef, widen } from "./util.js";
import { resolveSaveTarget } from "../paths.js";
import { getSdk, type RendobarContext } from "../context.js";

// Job outputs are signed links on the API host (<apiBase>/dl/<jobId>?token=...),
// and some files sit on the public CDN.
const CDN_ORIGIN = "https://cdn.rendobar.com";

// The headline file of a completed job, from GET /jobs/:id (see the remote get_job).
const jobSchema = z.object({
  status: z.string(),
  output: z.object({ file: z.object({ url: z.string() }).nullable() }).nullish(),
});

async function outputUrlOfJob(ctx: RendobarContext, jobId: string): Promise<string> {
  const job = jobSchema.parse(await getSdk(ctx).jobs.get(jobId));
  if (job.status !== "complete") {
    throw new Error(`Job ${jobId} is ${job.status}, not complete. Wait for it with get_job first.`);
  }
  const url = job.output?.file?.url;
  if (url === undefined) {
    throw new Error(`Job ${jobId} has no single output file. Pass the url of one of its files instead.`);
  }
  return url;
}

function checkOutputUrl(raw: string, apiBase: string): URL {
  const url = new URL(raw);
  if (url.origin !== CDN_ORIGIN && url.origin !== new URL(apiBase).origin) {
    throw new Error(`Only Rendobar output URLs can be saved, from get_job or list_jobs. Got ${url.origin}.`);
  }
  return url;
}

// filename="..." from Content-Disposition, as a bare name. resolveSaveTarget
// still checks it like any other name.
function fileNameOf(disposition: string | null): string | null {
  const match = disposition?.match(/filename="([^"]+)"/);
  if (!match?.[1]) return null;
  return path.basename(match[1].replaceAll("\\", "/")) || null;
}

const saveOutputTool = defineTool({
  name: "save_output",
  title: "Save Rendobar Output to Disk",
  description:
    "Download a completed job's output file, or a Rendobar output URL, to a local path. " +
    "Pass jobId or url, not both. The path must be inside the client's MCP roots, or the working " +
    "directory when the client shares none. A directory saves under the output's own file name. " +
    "An existing file is kept unless overwrite is true. Only media and data extensions are written " +
    "(video, audio, image, .json .srt .vtt .ass .txt .csv .zip).",
  inputSchema: {
    path: z.string().describe("Absolute or working-dir-relative destination file or directory"),
    jobId: z.string().optional().describe("A completed job; its headline output file is saved"),
    url: z.string().url().optional().describe("A Rendobar output URL, e.g. from get_job"),
    overwrite: z.boolean().optional().describe("Replace an existing file. Default false"),
  },
  outputSchema: {
    path: z.string(),
    sizeBytes: z.number(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  execute: async (args, ctx, extra) => {
    let raw: string;
    if (args.jobId !== undefined && args.url === undefined) raw = await outputUrlOfJob(ctx, args.jobId);
    else if (args.url !== undefined && args.jobId === undefined) raw = args.url;
    else throw new Error("Pass exactly one of jobId or url.");
    const url = checkOutputUrl(raw, ctx.config.apiBase);

    // No credentials: output links are signed or public. No redirects: a
    // redirect could leave the allowed hosts.
    const res = await fetch(url, { redirect: "error", signal: extra.signal });
    if (!res.ok || res.body === null) {
      throw new Error(`Download failed: HTTP ${res.status}.`);
    }
    const body = res.body;

    let target = args.path;
    let dest: string;
    let out;
    try {
      // The name for a directory target: the download's own file name (an output
      // link ends in the job id), then the URL's last segment.
      const name = fileNameOf(res.headers.get("content-disposition")) ?? (path.basename(url.pathname) || "output");
      const roots = (await ctx.listRoots?.()) ?? undefined;
      target = await resolveSaveTarget(args.path, name, { cwd: process.cwd(), roots });
      // `wx` refuses an existing file atomically and never follows a symlink.
      // Overwrite goes through a temp file and a rename, which replaces the entry
      // itself rather than writing through whatever it points at.
      dest = args.overwrite === true ? `${target}.${randomUUID()}.part` : target;
      out = await fs.open(dest, "wx");
    } catch (e) {
      await body.cancel().catch(() => {});
      if (e instanceof Error && "code" in e && e.code === "EEXIST") {
        throw new Error(`${path.basename(target)} already exists. Pass overwrite: true to replace it.`);
      }
      throw e;
    }
    try {
      // The web and Node ReadableStream types differ only in their declarations.
      await pipeline(Readable.fromWeb(body as NodeReadableStream<Uint8Array>), out.createWriteStream());
      if (dest !== target) await fs.rename(dest, target);
    } catch (e) {
      await fs.rm(dest, { force: true });
      throw e;
    }

    const { size } = await fs.stat(target);
    ctx.logger.info({ msg: "save_complete", basename: path.basename(target), sizeBytes: size });
    return { path: target, sizeBytes: size };
  },
});

export function outputTools(): readonly AnyToolDef[] {
  return [widen(saveOutputTool)];
}
