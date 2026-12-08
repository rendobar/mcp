import { promises as fs, type promises as fsp } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { isSecureUrl } from "./config.js";
import { resolveSafe } from "./paths.js";

/** Calls one of the remote server's tools on the proxy's own session. */
export type RemoteCall = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<CallToolResult>;

export interface UploadDeps {
  call: RemoteCall;
  /** The client's roots as paths, or undefined when it declares none. */
  roots: (signal: AbortSignal) => Promise<string[] | undefined>;
}

/** A failure the agent should see as-is, with whether trying again can help. */
export class CallError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "CallError";
  }
}

// shortcut: assumes at least 1 MiB/s to storage, with a 5 minute floor; raise it if slow links time out.
const putTimeoutMs = (bytes: number): number => Math.max(300_000, Math.ceil(bytes / 1024));

/**
 * The one tool this package adds to the remote's list. The remote cannot read
 * the user's disk, so this reads the file here and runs the remote's own
 * upload_media / complete_upload flow with the bytes.
 */
export const UPLOAD_TOOL = {
  name: "upload_file",
  title: "Upload Local File",
  description:
    "Upload a file from the user's machine to Rendobar and get back a URL to use as a submit_job input. " +
    "Reads the file, uploads it and completes the upload in one call, so prefer it over upload_media for " +
    "files on this machine. If the file is already at a public HTTPS URL, pass that URL to submit_job instead.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute or working-directory-relative path to the file" },
      filename: { type: "string", description: "Filename sent to Rendobar (defaults to the path's basename)" },
    },
    required: ["path"],
  },
  outputSchema: {
    type: "object",
    properties: {
      downloadUrl: { type: "string", description: "The uploaded file's URL, for submit_job inputs" },
      sizeBytes: { type: "number" },
    },
    required: ["downloadUrl", "sizeBytes"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
} satisfies Tool;

const UploadArgs = z.object({ path: z.string().min(1), filename: z.string().min(1).optional() });

const UploadPlan = z.object({
  files: z
    .array(
      z.object({
        assetId: z.string(),
        upload: z.union([
          z.object({ method: z.literal("PUT"), url: z.string() }),
          z.object({
            partSize: z.number().int().positive(),
            parts: z.array(z.object({ partNumber: z.number().int().positive(), url: z.string() })),
          }),
          // The remote already holds these bytes: nothing to send.
          z.null(),
        ]),
      }),
    )
    .length(1),
});
type Upload = z.infer<typeof UploadPlan>["files"][number]["upload"];

const Completed = z.object({ asset: z.object({ url: z.string() }) });

type Part = { partNumber: number; etag: string };

/** Never throws: every failure is a tool error the agent can read. */
export async function uploadFile(rawArgs: unknown, { call, roots }: UploadDeps, signal: AbortSignal): Promise<CallToolResult> {
  const args = UploadArgs.safeParse(rawArgs);
  if (!args.success) return failure("VALIDATION_ERROR", `Invalid arguments: ${z.prettifyError(args.error)}`);

  let fh: fsp.FileHandle | undefined;
  try {
    const allowed = await roots(signal);
    const resolved = await resolveSafe(args.data.path, { cwd: process.cwd(), ...(allowed ? { roots: allowed } : {}) });
    // One handle for stat and read, so the path cannot be swapped in between.
    fh = await fs.open(resolved, "r");
    const stat = await fh.stat();
    if (!stat.isFile()) return failure("VALIDATION_ERROR", `Not a regular file: ${path.basename(resolved)}`);

    const filename = args.data.filename ?? path.basename(resolved);
    const started = await call("upload_media", { files: [{ filename, size: stat.size }] }, signal);
    if (started.isError === true) return started;
    const plan = UploadPlan.parse(started.structuredContent).files[0];
    if (plan === undefined) throw new Error("upload_media returned no file");

    const parts = await sendBytes(fh, stat.size, plan.upload, signal);
    const completed = await call("complete_upload", { assetId: plan.assetId, ...(parts ? { parts } : {}) }, signal);
    if (completed.isError === true) return completed;

    const out = { downloadUrl: Completed.parse(completed.structuredContent).asset.url, sizeBytes: stat.size };
    return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
  } catch (e) {
    if (e instanceof CallError) return failure("UPLOAD_FAILED", e.message, e.retryable);
    return failure("UPLOAD_FAILED", e instanceof Error ? e.message : String(e));
  } finally {
    await fh?.close();
  }
}

/** PUTs the file to the presigned URL(s). Returns the parts complete_upload needs for a multipart upload. */
async function sendBytes(
  fh: fsp.FileHandle,
  size: number,
  upload: Upload,
  signal: AbortSignal,
): Promise<Part[] | undefined> {
  if (upload === null) return undefined;
  if ("method" in upload) {
    const bytes = await fh.readFile();
    if (bytes.length !== size) throw new Error("The file changed while it was being uploaded.");
    await put(upload.url, bytes, signal);
    return undefined;
  }
  // Part by part, so memory holds one part (100 MB on the remote today), not the file.
  const parts: Part[] = [];
  for (const { partNumber, url } of upload.parts) {
    const offset = (partNumber - 1) * upload.partSize;
    const buf = Buffer.alloc(Math.min(upload.partSize, size - offset));
    const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
    if (bytesRead !== buf.length) throw new Error("The file changed while it was being uploaded.");
    const etag = await put(url, buf, signal);
    if (etag === null) throw new Error(`Storage returned no ETag for part ${partNumber}.`);
    parts.push({ partNumber, etag });
  }
  return parts;
}

/** The presigned URL is the credential: the API key is never sent to storage. */
async function put(url: string, body: Buffer, signal: AbortSignal): Promise<string | null> {
  if (!isSecureUrl(url)) throw new Error("The hosted server returned an upload URL that is not https.");
  const res = await fetch(url, {
    method: "PUT",
    body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    // A presigned URL never redirects; following one would send the bytes somewhere unsigned.
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(putTimeoutMs(body.byteLength))]),
  });
  await res.body?.cancel();
  if (!res.ok) {
    throw new CallError(`Upload to storage failed with HTTP ${res.status}.`, res.status === 429 || res.status >= 500);
  }
  return res.headers.get("etag");
}


/** Same error envelope the remote server returns, so the agent reads one shape. */
function failure(code: string, message: string, retryable = false): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, message, retryable } }) }] };
}
