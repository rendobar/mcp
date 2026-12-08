import { promises as fs } from "node:fs";
import path from "node:path";

export interface ResolveOptions {
  cwd: string;
  /**
   * MCP roots from the client, as local paths. When provided, the resolved
   * (realpath'd) path must be inside at least one; an empty list allows nothing.
   * When omitted (the client declares no roots), any local path is allowed — the
   * user trusts whichever directory they spawned the server in.
   */
  roots?: string[];
}

// Files that hold credentials and never belong in a media upload: .env and
// .env.*, anything under a .ssh directory, keys and certificates, and
// credentials files (Rendobar's own, ~/.aws/credentials, .git-credentials).
const SECRET_NAME = /^\.env(\..*)?$|\.(pem|key)$|(^|[._-])credentials(\.json)?$/i;

export async function resolveSafe(input: string, opts: ResolveOptions): Promise<string> {
  const absolute = path.resolve(opts.cwd, input);
  const real = await fs.realpath(absolute);

  if (opts.roots !== undefined) {
    const realRoots = await Promise.all(
      opts.roots.map((r) => fs.realpath(r).catch(() => null)),
    );
    const inAnyRoot = realRoots.some((r) => r !== null && isInside(real, r));
    if (!inAnyRoot) {
      // Basename only: the agent does not need the user's directory layout.
      throw new Error(`Path is outside the allowed MCP roots: ${path.basename(real)}`);
    }
  }

  // Checked on the realpath so a symlink cannot rename its way past it.
  const segments = real.split(path.sep);
  if (SECRET_NAME.test(path.basename(real)) || segments.some((s) => s.toLowerCase() === ".ssh")) {
    throw new Error(
      `Refusing to upload ${path.basename(real)}: it looks like a secret (a .env, key or ` +
        `credentials file, or a file under .ssh). Upload media files only.`,
    );
  }
  return real;
}

// path.relative, not a prefix check: a root of "/" or "C:\" already ends in a
// separator, and "/a/bc" must not count as inside "/a/b".
function isInside(file: string, root: string): boolean {
  const rel = path.relative(root, file);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
