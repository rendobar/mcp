import { promises as fs, openAsBlob } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isApiError, type RendobarClient } from "@rendobar/sdk";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { resolveSafe } from "./paths.js";
import { CallError, describeFailure } from "./errors.js";

export interface UploadDeps {
  /** null when the server started without an API key. */
  sdk: RendobarClient | null;
  /** The client's roots as paths, or undefined when it declares none. */
  roots: (signal: AbortSignal) => Promise<string[] | undefined>;
}

/**
 * The one tool this package adds to the remote's list. The hosted server cannot
 * read the user's disk, so this reads the file here and uploads it with the
 * SDK's uploads resource (init, presigned PUT or multipart, complete).
 */
export const UPLOAD_TOOL = {
  name: "upload_file",
  title: "Upload Local File",
  description:
    "Upload a file from the user's machine to Rendobar and get back a URL to use as a submit_job input. " +
    "Reads the file, uploads it and completes the upload in one call. " +
    "If the file is already at a public HTTPS URL, pass that URL to submit_job instead.",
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

const FILE_CHANGED = "The file changed while it was being uploaded.";

/** Never throws: every failure is a tool error the agent can read. */
export async function uploadFile(rawArgs: unknown, { sdk, roots }: UploadDeps, signal: AbortSignal): Promise<CallToolResult> {
  const args = UploadArgs.safeParse(rawArgs);
  if (!args.success) return failure("VALIDATION_ERROR", `Invalid arguments: ${z.prettifyError(args.error)}`);
  if (sdk === null) {
    return failure("UNAUTHORIZED", "No Rendobar API key is set. Set RENDOBAR_API_KEY, pass --api-key, or run `rb login`.");
  }

  try {
    const allowed = await roots(signal);
    const checks = { cwd: process.cwd(), ...(allowed ? { roots: allowed } : {}) };
    const resolved = await resolveSafe(args.data.path, checks);
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) return failure("VALIDATION_ERROR", `Not a regular file: ${path.basename(resolved)}`);
    // File-backed, so the SDK reads one part at a time instead of the whole file into memory,
    // and Node fails the read (NotReadableError) if the file is modified after this point.
    const blob = await openAsBlob(resolved);
    if (blob.size !== stat.size) return failure("UPLOAD_FAILED", FILE_CHANGED);
    // The Blob reopens by path, so check the path still resolves to the same file, inside the roots.
    if ((await resolveSafe(args.data.path, checks)) !== resolved) return failure("UPLOAD_FAILED", FILE_CHANGED);

    const asset = await sdk.uploads.create(blob, { filename: args.data.filename ?? path.basename(resolved), signal });
    const out = { downloadUrl: asset.url, sizeBytes: stat.size };
    return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
  } catch (e) {
    if (isApiError(e)) {
      const wait = e.retryAfter === undefined ? "" : ` Retry after ${e.retryAfter} seconds.`;
      return failure(e.code, `${e.message}${wait}`, e.statusCode === 429 || e.statusCode >= 500);
    }
    if (e instanceof CallError) return failure("UPLOAD_FAILED", e.message, e.retryable);
    if (e instanceof Error && e.name === "NotReadableError") return failure("UPLOAD_FAILED", FILE_CHANGED);
    if (e instanceof Error && e.name === "TimeoutError") return failure("UPLOAD_FAILED", "Upload to storage timed out.", true);
    // Node's fetch fails with a TypeError; describeFailure keeps its cause and marks it retryable.
    if (e instanceof TypeError) {
      const { message, retryable } = describeFailure(e);
      return failure("UPLOAD_FAILED", message, retryable);
    }
    return failure("UPLOAD_FAILED", e instanceof Error ? e.message : String(e));
  }
}

/** Same error envelope the remote server returns, so the agent reads one shape. */
function failure(code: string, message: string, retryable = false): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, message, retryable } }) }] };
}
