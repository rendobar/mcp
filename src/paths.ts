import { promises as fs } from "node:fs";
import path from "node:path";

export interface ResolveOptions {
  cwd: string;
  /**
   * The MCP client's roots. When given, the resolved (realpath'd) path must be
   * inside at least one of them, and an empty list allows no path at all: a
   * client that declares roots and lists none has granted nothing. When
   * omitted, any local path is allowed: the user trusts whichever directory
   * they spawned the server in.
   */
  roots?: string[];
}

export async function resolveSafe(input: string, opts: ResolveOptions): Promise<string> {
  const absolute = path.resolve(opts.cwd, input);
  const real = await fs.realpath(absolute);

  if (opts.roots !== undefined) {
    const realRoots = await Promise.all(opts.roots.map((r) => fs.realpath(r).catch(() => null)));
    if (!realRoots.some((root) => root !== null && isInside(root, real))) {
      throw new Error(`Path is outside the allowed MCP roots: ${real}`);
    }
  }
  return real;
}

/**
 * Whether `target` is `root` or below it. Compares through path.relative rather
 * than a string prefix, so a drive or filesystem root (`C:\`, `/`) works too.
 */
export function isInside(root: string, target: string, paths: path.PlatformPath = path): boolean {
  const rel = paths.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel));
}
