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

// PEM private keys under any name: PRIVATE KEY, RSA/EC/OPENSSH/ENCRYPTED PRIVATE
// KEY. The header is at the start of the file, so 64 bytes cover every variant.
// This is what tells a TLS server.key from a Keynote .key deck.
const PEM_PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;

async function holdsPrivateKey(real: string): Promise<boolean> {
  let fh;
  try {
    fh = await fs.open(real, "r");
  } catch {
    // Not openable (a directory on Windows): upload_file's regular-file check refuses it.
    return false;
  }
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(64), 0, 64, 0);
    return PEM_PRIVATE_KEY.test(buffer.toString("latin1", 0, bytesRead));
  } catch {
    // Not readable as a file (a directory on Linux and macOS): same as above.
    return false;
  } finally {
    await fh.close();
  }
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
  if (looksSecret(real) || (await holdsPrivateKey(real))) {
    throw new Error(
      `Refusing to upload ${path.basename(real)}: it looks like a secret (a .env, key, ` +
        `certificate or credentials file, or a file under .ssh or .gnupg). Upload media files only.`,
    );
  }
  return real;
}

// The only extensions save_output writes. Output bytes come from any Rendobar
// account, so an injected prompt must not be able to plant a script, a launch
// agent or a build file: a block list of those always missed one.
const SAVE_EXTENSIONS = [
  "mp4", "mov", "webm", "mkv", "m4v", "avi",
  "mp3", "m4a", "aac", "wav", "flac", "ogg", "opus",
  "png", "jpg", "jpeg", "webp", "gif", "avif", "heic", "tiff", "bmp", "svg",
  "json", "srt", "vtt", "ass", "txt", "csv", "zip",
];

/**
 * Where save_output may write: inside the client's roots, or inside cwd when the
 * client declares none. The file need not exist, so the parent is realpath'd and
 * the name joined back on. An existing directory gets `fallbackName` inside it.
 * The denylist applies here too: a download must not plant a .env or an ssh key.
 */
export async function resolveSaveTarget(
  input: string,
  fallbackName: string,
  opts: ResolveOptions,
): Promise<string> {
  let absolute = path.resolve(opts.cwd, input);
  const existing = await fs.lstat(absolute).catch(() => null);
  if (existing?.isDirectory()) absolute = path.join(absolute, fallbackName);
  const target = path.join(await fs.realpath(path.dirname(absolute)), path.basename(absolute));

  const allowed = await Promise.all(
    (opts.roots ?? [opts.cwd]).map((r) => fs.realpath(r).catch(() => null)),
  );
  const root = allowed.find((r) => r !== null && isInside(target, r));
  if (root === undefined || root === null) {
    throw new Error(
      opts.roots === undefined
        ? `Path is outside the working directory: ${path.basename(target)}`
        : `Path is outside the allowed MCP roots: ${path.basename(target)}`,
    );
  }
  if (looksSecret(target)) {
    throw new Error(`Refusing to write ${path.basename(target)}: the name is reserved for secrets.`);
  }
  // Dotfiles and dot-directories (.git/hooks, .vscode, .bashrc) configure tools.
  const segments = path.relative(root, target).split(path.sep);
  // A colon names an NTFS stream on Windows: "x.bat::$DATA" writes x.bat.
  if (segments.some((s) => s.startsWith(".") || s.includes(":"))) {
    throw new Error(`Refusing to write ${path.basename(target)}: no dotfiles, dot-directories or stream names.`);
  }
  if (!SAVE_EXTENSIONS.includes(path.extname(target).slice(1).toLowerCase())) {
    throw new Error(
      `Refusing to write ${path.basename(target)}: save_output only writes media and data files ` +
        `(${SAVE_EXTENSIONS.map((e) => `.${e}`).join(" ")}). Pick a name with one of these extensions.`,
    );
  }
  // A symlink at the target would point the write somewhere unchecked.
  if ((await fs.lstat(target).catch(() => null))?.isSymbolicLink()) {
    throw new Error(`Refusing to write through a symlink: ${path.basename(target)}`);
  }
  return target;
}

// path.relative, not a prefix check: a root of "/" or "C:\" already ends in a
// separator, and "/a/bc" must not count as inside "/a/b".
function isInside(file: string, root: string): boolean {
  const rel = path.relative(root, file);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
