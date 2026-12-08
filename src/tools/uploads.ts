import { z } from "zod";
import { promises as fs, openAsBlob } from "node:fs";
import path from "node:path";
import { defineTool, type AnyToolDef, type ToolExtra, widen } from "./util.js";
import { resolveSafe } from "../paths.js";
import { getSdk } from "../context.js";
import type { RendobarContext } from "../context.js";

async function ensureCachedMaxFileSize(ctx: RendobarContext): Promise<number> {
  if (ctx.cachedMaxFileSize !== null) return ctx.cachedMaxFileSize;
  const state = await getSdk(ctx).billing.state();
  ctx.cachedMaxFileSize = state.plan.limits.maxInputFileSize;
  return ctx.cachedMaxFileSize;
}

const uploadFileTool = defineTool({
  name: "upload_file",
  title: "Upload Local File to Rendobar",
  description:
    "Read a local file and upload it to Rendobar. Returns a downloadUrl to use as input in submit_job. If the file is already at a public HTTPS URL, skip this and pass the URL directly to submit_job.",
  inputSchema: {
    path: z.string().describe("Absolute or working-dir-relative path to the file"),
    filename: z
      .string()
      .optional()
      .describe("Filename hint sent to Rendobar (defaults to basename of path)"),
  },
  outputSchema: {
    downloadUrl: z.string().url(),
    sizeBytes: z.number(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  execute: async (args, ctx, extra) => {
    // 1. Resolve path safely: inside the client's MCP roots when it declares
    //    any, and never a secret file.
    const roots = (await ctx.listRoots?.()) ?? undefined;
    const resolved = await resolveSafe(args.path, { cwd: process.cwd(), roots });

    // 2. Check it is a regular file. openAsBlob would also open a directory or a
    //    device by path, so this check has to come first.
    const stat = await fs.stat(resolved, { bigint: true });
    if (!stat.isFile()) {
      throw new Error(`Path is not a regular file: ${path.basename(resolved)}`);
    }

    // 3. A file-backed Blob: bytes are read only as the SDK sends them, and the
    //    SDK slices it for multipart, so memory stays flat at any file size.
    //    Reading the whole file into a Buffer broke past 2 GiB. The Blob records
    //    size and mtime when opened and fails the read if the file changes after,
    //    so the size checked below is the size that gets sent.
    const blob = await openAsBlob(resolved);
    const sizeBytes = blob.size;

    // The checks above went by path, and so did openAsBlob. If a path component
    // was swapped for a symlink or another file in between, the path no longer
    // resolves to the same file: refuse rather than upload what it points at now.
    // shortcut: a swap and swap-back inside this window still passes; closing
    // it needs an fd-backed Blob, which Node does not offer.
    const realAfter = await fs.realpath(resolved);
    const after = await fs.stat(realAfter, { bigint: true });
    if (realAfter !== resolved || after.ino !== stat.ino || after.dev !== stat.dev) {
      throw new Error(`File changed while it was being opened: ${path.basename(resolved)}. Try again.`);
    }

    // 4. Pre-upload size gate. Lazily fetch the limit if cold.
    const maxFileSize = await ensureCachedMaxFileSize(ctx);
    if (sizeBytes > maxFileSize) {
      throw new Error(
        `File size (${sizeBytes} bytes) exceeds plan limit (${maxFileSize} bytes). ` +
          `Upgrade your plan for larger uploads.`,
      );
    }

    ctx.logger.debug({ msg: "upload_start", basename: path.basename(resolved), sizeBytes });

    // SDK 3.0.0: uploads.create() presigns + uploads + finalizes in one call
    // and returns the ready asset; reference it by its stable content URL.
    const asset = await getSdk(ctx).uploads.create(blob, {
      filename: args.filename ?? path.basename(resolved),
      signal: extra.signal,
    });

    ctx.logger.info({ msg: "upload_complete", basename: path.basename(resolved), sizeBytes });

    return { downloadUrl: asset.url, sizeBytes };
  },
});

export function uploadTools(): readonly AnyToolDef[] {
  return [widen(uploadFileTool)];
}
