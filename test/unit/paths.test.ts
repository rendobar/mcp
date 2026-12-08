import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { resolveSafe } from "../../src/paths.js";

describe("resolveSafe", () => {
  let tmp: string;
  let nested: string;
  let target: string;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-paths-"));
    nested = path.join(tmp, "nested");
    await fs.mkdir(nested);
    target = path.join(nested, "video.mp4");
    await fs.writeFile(target, "fake mp4 bytes");
  });

  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("resolves a relative path against cwd", async () => {
    const resolved = await resolveSafe("./video.mp4", { cwd: nested });
    expect(resolved).toBe(await fs.realpath(target));
  });

  it("resolves an absolute path", async () => {
    const resolved = await resolveSafe(target, { cwd: tmp });
    expect(resolved).toBe(await fs.realpath(target));
  });

  it("follows symlinks via realpath", async () => {
    const link = path.join(tmp, "link.mp4");
    try { await fs.unlink(link); } catch { /* ignore */ }
    try {
      await fs.symlink(target, link);
    } catch (e) {
      // On Windows, creating symlinks may require elevation. Skip if EPERM.
      const err = e as NodeJS.ErrnoException;
      if (err.code === "EPERM" || err.code === "ENOSYS") {
        return; // skip — not a code bug
      }
      throw e;
    }
    const resolved = await resolveSafe(link, { cwd: tmp });
    expect(resolved).toBe(await fs.realpath(target));
  });

  it("rejects when path is outside roots", async () => {
    const otherTmp = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-other-"));
    try {
      await expect(
        resolveSafe(target, { cwd: tmp, roots: [otherTmp] }),
      ).rejects.toThrow(/outside.*roots/i);
    } finally {
      await fs.rm(otherTmp, { recursive: true, force: true });
    }
  });

  it("accepts when path is inside any root", async () => {
    const resolved = await resolveSafe(target, { cwd: tmp, roots: [tmp] });
    expect(resolved).toBe(await fs.realpath(target));
  });

  it("rejects nonexistent files", async () => {
    await expect(resolveSafe("does-not-exist.mp4", { cwd: tmp })).rejects.toThrow();
  });

  it("accepts any path under a filesystem root such as / or C:\\", async () => {
    const fsRoot = path.parse(tmp).root;
    const resolved = await resolveSafe(target, { cwd: tmp, roots: [fsRoot] });
    expect(resolved).toBe(await fs.realpath(target));
  });

  it("does not treat a sibling with a common prefix as inside the root", async () => {
    const sibling = `${tmp}-sibling`;
    await fs.mkdir(sibling, { recursive: true });
    await fs.writeFile(path.join(sibling, "a.mp4"), "x");
    try {
      await expect(resolveSafe(path.join(sibling, "a.mp4"), { cwd: tmp, roots: [tmp] })).rejects.toThrow(/outside/);
    } finally {
      await fs.rm(sibling, { recursive: true, force: true });
    }
  });

  it("names only the file, not its directories, when refusing a path outside the roots", async () => {
    const otherTmp = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-other-"));
    try {
      const err = await resolveSafe(target, { cwd: tmp, roots: [otherTmp] }).catch((e: unknown) => e);
      expect(String(err)).toContain("video.mp4");
      expect(String(err)).not.toContain(tmp);
    } finally {
      await fs.rm(otherTmp, { recursive: true, force: true });
    }
  });

  // A client that declares roots but lists none has allowed no directory.
  it("rejects every path when the client lists no roots", async () => {
    await expect(resolveSafe(target, { cwd: tmp, roots: [] })).rejects.toThrow(/outside.*roots/i);
  });
});

describe("resolveSafe refuses secret files", () => {
  let tmp: string;

  const SECRETS = [
    ".env", ".env.local", ".ENV.production", ".envrc", ".npmrc", ".netrc", ".pgpass",
    "server.pem", "cert.p12", "cert.pfx", "store.jks", "putty.ppk", "release.keystore", "my-private.key",
    "credentials", "credentials.json", "credentials.csv", "credentials.yml", "credentials.toml",
    ".git-credentials", ".aws/credentials", "application_default_credentials.json", "my-service-account.json",
    "id_rsa", "backup/id_ed25519", ".ssh/known_hosts", ".ssh/tls.key", ".gnupg/pubring.kbx",
    ".kube/config", ".docker/config.json",
  ];
  const ALLOWED = [
    ".environment.mp4", "keynote.mp4", "env.mp4", "credentials_explainer.mp4", "talk.key",
    "id_rsa_explained.mp4", "config", "service.json",
  ];

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-secrets-"));
    for (const f of [...SECRETS, ...ALLOWED]) {
      await fs.mkdir(path.dirname(path.join(tmp, f)), { recursive: true });
      await fs.writeFile(path.join(tmp, f), "x");
    }
  });

  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it.each(SECRETS)("refuses %s with or without roots", async (f) => {
    await expect(resolveSafe(f, { cwd: tmp })).rejects.toThrow(/secret/i);
    await expect(resolveSafe(f, { cwd: tmp, roots: [tmp] })).rejects.toThrow(/secret/i);
  });

  it.each(ALLOWED)("allows %s", async (f) => {
    await expect(resolveSafe(f, { cwd: tmp })).resolves.toBe(await fs.realpath(path.join(tmp, f)));
  });
});

describe("resolveSafe refuses PEM private keys by content", () => {
  let tmp: string;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(tmpdir(), "rendobar-mcp-pem-"));
  });

  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it.each([
    ["tls.key", "-----BEGIN PRIVATE KEY-----\nMIIEvQ..."],
    ["server.key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpA..."],
    ["ec.key", "-----BEGIN EC PRIVATE KEY-----\nMHcC..."],
    ["deploy.key", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl..."],
    ["enc.key", "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIF..."],
    ["notes.txt", "-----BEGIN PRIVATE KEY-----\nMIIEvQ..."],
  ])("refuses %s holding a private key", async (name, content) => {
    await fs.writeFile(path.join(tmp, name), content);
    await expect(resolveSafe(name, { cwd: tmp })).rejects.toThrow(/secret/i);
  });

  it.each([
    ["talk.key", Buffer.from("PK\x03\x04\x14\x00\x00\x00Index/Document.iwa", "latin1")],
    ["cert.crt", Buffer.from("-----BEGIN CERTIFICATE-----\nMIID...")],
  ])("allows %s", async (name, content) => {
    await fs.writeFile(path.join(tmp, name), content);
    await expect(resolveSafe(name, { cwd: tmp })).resolves.toBe(await fs.realpath(path.join(tmp, name)));
  });
});
