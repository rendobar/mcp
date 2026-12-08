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

// Files that hold credentials and never belong in a media upload. Matched on
// the file name, case-insensitively. A bare *.key stays allowed (Keynote decks);
// keys under .ssh are caught by the directory rule below.
const SECRET_NAMES = [
  /^\.env(\..*)?$/, // .env, .env.local
  /^\.envrc$/, // direnv
  /^[._](npmrc|netrc|pgpass)$/, // registry tokens, FTP/HTTP and Postgres passwords
  /\.(pem|p12|pfx|jks|ppk|keystore)$/, // certificates and key stores
  /private.*\.key$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/, // SSH private keys, wherever they sit
  /(^|[._-])credentials(\.(json|csv|ya?ml|toml))?$/, // Rendobar, AWS, git, gcloud
  /service[-_]?account.*\.json$/, // Google service account keys
];
// Directories whose contents are all secret.
const SECRET_DIRS = new Set([".ssh", ".gnupg"]);
// Files that are secret only in a given directory: .kube/config, .docker/config.json.
const SECRET_IN_DIR = new Set([".kube/config", ".docker/config.json"]);

function looksSecret(real: string): boolean {
  const segments = real.toLowerCase().split(path.sep);
  const name = segments[segments.length - 1] ?? "";
  const parent = segments[segments.length - 2] ?? "";
  return (
    SECRET_NAMES.some((re) => re.test(name)) ||
    segments.slice(0, -1).some((s) => SECRET_DIRS.has(s)) ||
    SECRET_IN_DIR.has(`${parent}/${name}`)
  );
}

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
  if (looksSecret(real)) {
    throw new Error(
      `Refusing to upload ${path.basename(real)}: it looks like a secret (a .env, key, ` +
        `certificate or credentials file, or a file under .ssh or .gnupg). Upload media files only.`,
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
