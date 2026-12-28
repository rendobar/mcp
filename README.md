<p align="center">
  <a href="https://rendobar.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://cdn.rendobar.com/assets/brand/logo-mark.svg">
      <img alt="Rendobar" src="https://cdn.rendobar.com/assets/brand/logo-mark-black.svg" width="80">
    </picture>
  </a>
</p>

<h1 align="center">@rendobar/mcp</h1>

<p align="center">
  <strong>Serverless media processing for AI agents.</strong><br>
  The official Model Context Protocol server for Rendobar.
</p>

<p align="center">
  <a href="https://rendobar.com/docs/mcp-server">Docs</a> &nbsp;·&nbsp;
  <a href="https://www.npmjs.com/package/@rendobar/mcp">npm</a> &nbsp;·&nbsp;
  <a href="https://glama.ai/mcp/servers/kwdj3f0u3z">Glama</a> &nbsp;·&nbsp;
  <a href="https://discord.gg/kAGqjBzx8N">Discord</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@rendobar/mcp"><img src="https://img.shields.io/npm/v/@rendobar/mcp?style=flat-square&color=059669&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@rendobar/mcp"><img src="https://img.shields.io/npm/dm/@rendobar/mcp?style=flat-square&color=059669" alt="npm downloads"></a>
  <img src="https://img.shields.io/npm/l/@rendobar/mcp?style=flat-square&color=059669" alt="MIT license">
  <img src="https://img.shields.io/node/v/@rendobar/mcp?style=flat-square&color=059669" alt="Node version">
  <a href="https://www.tensorblock.co/mcp/servers/github-rendobar-mcp-f95f9f34"><img src="https://mcp-index.tensorblock.co/v1/servers/github-rendobar-mcp-f95f9f34/badge.svg" alt="Indexed on TensorBlock MCP Index" /></a>
</p>

`@rendobar/mcp` is the official Model Context Protocol server for [Rendobar](https://rendobar.com), a serverless media processing API. It runs locally over stdio and forwards every MCP message to the hosted server at `https://api.rendobar.com/mcp`, so your agent sees the same tools as claude.ai or ChatGPT, kept current without a release of this package. It adds one tool of its own, `upload_file`, because only a process on your machine can read files from your disk: an agent can take a file off your machine, process it on Rendobar's infrastructure, and hand back a hosted URL.

Rendobar covers both sides of media work.

**Transform what you have.** Run any FFmpeg command against video, audio or images the way you would write it locally. Inspect a file and get a normalized summary plus the full ffprobe report. Compose video from a declarative JSON timeline. Compress to a target size or quality, where the encoder searches candidate encodes and returns the smallest file that clears the bar. Burn in subtitles from SRT, VTT or ASS, or let it transcribe when none is given. Bleep or silence chosen words in the speech of a video or audio file.

**Generate what you do not.** Create an image from a text prompt on hosted open-weight diffusion models. Edit up to four reference images from a written instruction, no masks and no coordinates. Upscale on a one-step diffusion restoration model that reconstructs detail rather than only sharpening. The same model-backed layer drives the transcription and keyword highlighting behind animated captions, so this is not an image-only capability.

The job list grows over time, so this README names families rather than types. `list_job_types` reads the current set live from the registry on every call.

Published to npm as `@rendobar/mcp` and to the [official MCP Registry](https://registry.modelcontextprotocol.io) as `com.rendobar/mcp`.

## Without it

> **You:** Mute the first 3 seconds of `intro.mp4`.

The agent tells you to install FFmpeg. Then you go looking for how to gate a
filter on a timestamp, land on `volume=enable='lt(t,3)'`, and lose another few
minutes to quote escaping in your shell. Nobody remembers that syntax, which is
the problem.

## With it

> **You:** Mute the first 3 seconds of `intro.mp4`.

```jsonc
upload_file  { "path": "~/clips/intro.mp4" }
// → { "downloadUrl": "https://cdn.rendobar.com/u/abc123/intro.mp4", "sizeBytes": 4821004 }

submit_job   { "type": "ffmpeg",
               "inputs": { "intro.mp4": "https://cdn.rendobar.com/u/abc123/intro.mp4" },
               "params": { "command": "-i intro.mp4 -af \"volume=enable='lt(t,3)':volume=0\" -c:v copy out.mp4" } }
// → { "jobId": "job_9f2a", "status": "waiting" }

get_job      { "jobId": "job_9f2a", "wait": true }
// → complete · $0.01 · https://cdn.rendobar.com/o/job_9f2a/out.mp4
```

The agent writes the filter. Rendobar runs it. Nothing gets installed on your
machine, and `-c:v copy` means the video stream is never re-encoded.

## Two more things to ask for

**Hit a size budget.**

> **You:** Get `demo.mov` under 25 MB so I can email it.

```jsonc
upload_file  { "path": "~/recordings/demo.mov" }
// → { "downloadUrl": "https://cdn.rendobar.com/u/7c1e/demo.mov", "sizeBytes": 251658240 }

submit_job   { "type": "compress.target",
               "inputs": { "source": "https://cdn.rendobar.com/u/7c1e/demo.mov" },
               "params": { "for": "web", "target": { "maxSize": "25MB" } } }
// → { "jobId": "job_4b8d", "status": "waiting" }

get_job      { "jobId": "job_4b8d", "wait": true }
// → complete · https://cdn.rendobar.com/o/job_4b8d/out.mp4 · 23.8 MB
```

You give it the ceiling, not a bitrate. The encoder searches candidate encodes
and returns the smallest file that still clears the quality bar, so you are not
guessing at CRF values to land under a mail server's limit.

**Generate an image.**

> **You:** Make a 1920x1080 title card for a video about deep sea diving.

```jsonc
submit_job   { "type": "image.generate",
               "inputs": {},
               "params": { "model": "standard",
                           "prompt": "Title card for a deep sea diving documentary. Shafts of light through deep blue water, small diver silhouette, empty space across the upper third for a title.",
                           "width": 1920, "height": 1080 } }
// → { "jobId": "job_2fa7", "status": "waiting" }

get_job      { "jobId": "job_2fa7", "wait": true }
// → complete · https://cdn.rendobar.com/o/job_2fa7/out.png
```

`inputs` is empty because nothing is being transformed. Ask for a tier
(`economy`, `standard`, `premium`) and the platform picks the model, or pin an
exact model id to reach its own controls. Requested dimensions are snapped to
what the chosen model can actually render.

## The rest of the surface

More of the hosted tools, and the prompts that reach them.

> **You:** What can Rendobar actually do?

```jsonc
list_job_types {}
// → { "jobTypes": [ { "type": "compose", "tag": "Compose",
//                     "summary": "Render a video from a declarative JSON timeline",
//                     "acceptsMedia": ["video", "image", "audio"] }, ... ],
//     "guidance": "..." }
```

Read live from the job registry on every call, which is why nothing in this
README enumerates job types. A new one appears here without a release.

> **You:** How much credit is left?

```jsonc
get_account {}
// → { "balance": "$4.86", "balanceNanodollars": 4860000000, "plan": "free",
//     "limits": { "activeJobs": "0/1", "maxFileSize": "500 MB", ... },
//     "billing": { "monthToDateSpend": "$0.12", ... }, ... }
```

Worth a call before submitting something expensive.

> **You:** What did I run this morning?

```jsonc
list_jobs { "status": "complete", "limit": 5 }
// → { "jobs": [ { "id": "job_9f2a", "type": "ffmpeg", "status": "complete",
//                 "createdAt": "3h ago", "cost": "$0.01",
//                 "output": { "file": null, "fileCount": 2, ... } } ],
//     "total": 41, "nextCursor": "5", "hint": "Showing 1-5 of 41. ..." }
```

The compact row is enough to find a result you lost. Call `get_job` when you
need the full output.

> **You:** Stop that one, I picked the wrong file.

```jsonc
cancel_job { "jobId": "job_9f2a" }
// → { "id": "job_9f2a", "status": "cancelled" }
```

Works on `waiting`, `dispatched` and `running` jobs. A running job's upstream
execution is stopped too, so you are not billed for work you cancelled.

> **You:** Where can this land once it's done?

```jsonc
list_storage {}
// → { "storage": [ { "id": "prod-media", "provider": "s3", "bucket": "acme-prod-media",
//                     "access": "deliver", "defaultDestination": true, "pending": false } ],
//     "note": "..." }
```

The buckets connected on the Storage page, without the endpoint or region an
agent has no use for. Use the id in `destinations`, or as
`storage://<id>/<path>` in any input.

> **You:** What's already in the archive bucket?

```jsonc
browse_storage { "storageId": "raw-archive" }
// → { "folders": [ "2026/" ],
//     "files": [ { "key": "notes.txt", "size": 800, "lastModified": "2026-09-01T00:00:00.000Z",
//                  "url": "https://..." } ],
//     "cursor": null, "hint": "...", "webUrl": "https://app.rendobar.com/storage/..." }
```

Use a file as `storage://raw-archive/<key>` in `submit_job`. Pass a folder as
`prefix` to go one level deeper. `browse_storage` is in the `storage` toolset,
which this package turns on by default.

## Install

Rendobar has two ways in. Pick by whether the agent needs your filesystem.

| | `@rendobar/mcp` (this package) | Hosted (`api.rendobar.com/mcp`) |
|---|---|---|
| Transport | stdio, spawned by your client, forwarding to the hosted server | Streamable HTTP |
| Tools | The hosted tools, plus `upload_file` | The hosted tools |
| Reads local files | Yes, through `upload_file`. That is the reason it exists | No. The server has no disk |
| Auth | API key | OAuth in the browser, or a Bearer key |
| Best for | Claude Desktop, Cursor, Claude Code with local files | claude.ai, ChatGPT, hosted gateways |

**Hosted, no API key**, one command:

```bash
claude mcp add --transport http rendobar https://api.rendobar.com/mcp
```

For the local server, get a key at [app.rendobar.com](https://app.rendobar.com) → Settings → API Keys. Already ran `rb login` with the Rendobar CLI? Leave the key out: the server finds the credentials file.

**Claude Code:**

```bash
claude mcp add rendobar -s user --env RENDOBAR_API_KEY=rb_... -- npx -y @rendobar/mcp
```

**Cursor**, in `~/.cursor/mcp.json` (every OS):

```json
{
  "mcpServers": {
    "rendobar": {
      "command": "npx",
      "args": ["-y", "@rendobar/mcp"],
      "env": { "RENDOBAR_API_KEY": "rb_..." }
    }
  }
}
```

**Claude Desktop**, the same block in `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows). Restart Claude Desktop afterwards. Claude Desktop has no Linux build, so on Linux use Cursor, Claude Code, Zed, VS Code or Cline.

<details>
<summary><strong>Windsurf, Cline, Zed, VS Code, Continue</strong></summary>

Windsurf (`~/.codeium/windsurf/mcp_config.json`) and Cline (MCP panel → Configure) take the Cursor block above.

Zed uses `context_servers` instead of `mcpServers`, in `~/.config/zed/settings.json`:

```json
{
  "context_servers": {
    "rendobar": {
      "source": "custom",
      "command": "npx",
      "args": ["-y", "@rendobar/mcp"],
      "env": { "RENDOBAR_API_KEY": "rb_..." }
    }
  }
}
```

VS Code 1.101+, in `.vscode/mcp.json`, prompts for the key instead of storing it:

```json
{
  "servers": {
    "rendobar": {
      "command": "npx",
      "args": ["-y", "@rendobar/mcp"],
      "env": { "RENDOBAR_API_KEY": "${input:rendobarKey}" }
    }
  },
  "inputs": [{ "id": "rendobarKey", "type": "promptString", "password": true, "description": "Rendobar API Key" }]
}
```

Continue, in `.continue/mcpServers/rendobar.yaml`:

```yaml
type: stdio
command: npx
args: ["-y", "@rendobar/mcp"]
env:
  RENDOBAR_API_KEY: rb_...
```
</details>

### Options

| Flag | Environment | Default |
|---|---|---|
| `--api-key` | `RENDOBAR_API_KEY` | the credentials file |
| `--toolsets` | `RENDOBAR_TOOLSETS` | the hosted defaults plus storage (`core`, `media`, `jobs`, `assets`, `storage`) |
| `--mcp-url` | `RENDOBAR_MCP_URL` | `https://api.rendobar.com/mcp` |

Given alone, `--mcp-url` also sends `upload_file` to that URL's host, so pointing it at another environment moves both. `--toolsets` is passed to the hosted server as `?toolsets=`. With none set, this package adds `storage` to the hosted defaults, so `browse_storage` lists the files in your connected buckets as `list_storage_files` did. Use a comma list such as `media,jobs,storage`, or `all`.

Runs on **macOS, Linux and Windows**. Every release is tested on all three in CI. There are no native dependencies, so architecture does not matter: x64 and arm64 both work. Needs Node 20.10 or later, and the server checks at startup and exits with a clear message on older versions. Runtime dependencies: `@modelcontextprotocol/sdk` (the stdio and Streamable HTTP transports), `@rendobar/sdk` (uploads and the startup key check) and `zod`.

## Tools

The tool list is the hosted server's, read live on every `tools/list`, so new hosted tools reach you without updating this package. Ask your client to list them, or see [rendobar.com/docs/mcp-server](https://rendobar.com/docs/mcp-server).

This package adds one tool:

| Tool | Purpose |
|---|---|
| `upload_file` | Upload a file from your disk. Returns a URL to use in `submit_job`. Handles multipart uploads of large files for you. |

`upload_file` uploads with [`@rendobar/sdk`](https://www.npmjs.com/package/@rendobar/sdk), the same client the REST API docs use: a presigned PUT for small files, parallel multipart for large ones, read from disk a part at a time. It works whichever toolsets you select.

## Job types

**`ffmpeg`** is the one to reach for first. It takes a command the way you would
write it locally, runs it on hosted infrastructure, and hands back a URL:
transcode, trim, mux, filter, concat, whatever the flags allow. Pass
`params.compute` as `gpu` to force NVENC encoding (any paid plan), or leave it on
`auto` and Rendobar routes CUDA commands to a GPU and everything else to CPU.

Beyond that there are purpose-built types for
[timeline composition](https://rendobar.com/docs/jobs/compose),
[compression to a size budget](https://rendobar.com/docs/jobs/compress),
[subtitle burn-in](https://rendobar.com/docs/jobs/captions/burn),
[animated captions](https://rendobar.com/docs/jobs/captions/animate),
[bleeping or silencing words](https://rendobar.com/docs/jobs/audio/censor),
[media inspection](https://rendobar.com/docs/jobs/ffprobe),
[image generation](https://rendobar.com/docs/jobs/image-generate),
[image editing](https://rendobar.com/docs/jobs/image-edit), and
[image upscaling](https://rendobar.com/docs/jobs/image-upscale).

Full reference: **[rendobar.com/docs/jobs](https://rendobar.com/docs/jobs)**. Or
call `list_job_types`, which reads the registry live and is always current. This
README deliberately does not enumerate them, so it cannot go stale.

### Chaining

A `submit_job` input can point at a previous job's output, so a multi-step edit never round-trips through your disk. For `ffmpeg` inputs, pass `{ job: "job_..." }`. For other types, read the output URL from `get_job` and pass that.

### Your own storage

A file in a bucket connected on the [Storage page](https://app.rendobar.com/storage) is an input as `storage://<id>/<path>`. Add `destinations: ["storage://<id>"]` to `submit_job` and the output is written back to the bucket once the job completes, reported per bucket in `get_job`'s `deliveries`. `list_storage` gives the ids and `browse_storage` the paths. An API key made before September 13, 2026 cannot read storage, so create a new one. Credentials saved by `rb login` need a fresh `rb login` once `rb` asks for storage access.

## Authentication

Three sources, first match wins:

1. `--api-key=<key>` flag
2. `RENDOBAR_API_KEY` environment variable
3. `~/.config/rendobar/credentials.json` on Unix, `%APPDATA%\rendobar\credentials.json` on Windows, written by `rb login` (Rendobar CLI 1.1+)

Installed as a `.mcpb` extension, the key goes in the extension's own settings field and none of the three above apply.

The key is sent to the hosted server as `Authorization: Bearer rb_...`, the same as any API call, and to `api.rendobar.com` for `upload_file`. It is never sent to the storage URL a file is uploaded to. The hosted server needs it for every request, tool listing included, so without a key the client's first request fails with a message that names `RENDOBAR_API_KEY`. At startup the server checks the key once and logs `invalid_api_key` to stderr if Rendobar refuses it.

If you do not need Rendobar to read files off your machine, the hosted server at `https://api.rendobar.com/mcp` signs you in through the browser and there is no key to manage. The local server exists for disk access, and the key is the price of it.

## Telemetry

Rendobar records usage server-side for every tool call that goes through this package: the tool name, whether it succeeded, how long it took, and the name and version of your MCP client and of this package. It never records your parameters, the tool results or the contents of your files. This package runs no analytics of its own. Besides your MCP messages, it sends only the bytes of files you pass to `upload_file`, to the presigned storage URL Rendobar hands out.

## Troubleshooting

<details>
<summary><strong>Common problems</strong></summary>

**Cursor on macOS can't find `npx`.** Launched from the Dock, Cursor gets the GUI PATH rather than your shell PATH. Use an absolute path: `"command": "/Users/you/.nvm/versions/node/v20.x/bin/npx"`.

**Windows can't find `npx`.** Use `"command": "npx.cmd"` if your client doesn't resolve it.

**The server connects but lists no tools, or fails with "Authentication required".** No key was found, or the key was revoked. Set `RENDOBAR_API_KEY`, pass `--api-key`, or run `rb login`. Startup logs a `no_api_key` warning to stderr when no key is set.

**A tool you expected is missing.** It is in a toolset this connection did not select. Pass `--toolsets=` with the toolsets you want, or `all`.

**Calls that used to work start failing.** Check [status.rendobar.com](https://status.rendobar.com) for an incident before changing your setup.

**The server won't start.** It writes JSON lines to stderr. Check your client's output panel for entries with `level: "error"`.
</details>

## Privacy Policy

Full policy: **[rendobar.com/privacy](https://rendobar.com/privacy/)**. What this server does specifically:

**Collected.** Your API key, read from the flag, the environment, or the credentials file. Every MCP message your client sends is forwarded to the hosted Rendobar server, and files you point `upload_file` at are uploaded to Rendobar's storage, to run the jobs you ask for. Rendobar records usage for each tool call: tool name, outcome, duration and client name, never your parameters or file contents.

**Not collected.** Nothing is read from your disk except the file paths you explicitly pass to `upload_file`.

**Storage.** Uploaded inputs and job outputs live in Rendobar's storage and are removed on the retention schedule for your plan. The server keeps nothing on your machine beyond the credentials file the CLI writes.

**Third parties.** Rendobar runs the jobs, stores the files and records the usage above. This package sends nothing to anyone else.

**Contact.** [support@rendobar.com](mailto:support@rendobar.com), or open an issue on this repo.

## Security

Reporting a vulnerability: see [SECURITY.md](./SECURITY.md).

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). For AI-assisted development, [AGENTS.md](./AGENTS.md) and [CLAUDE.md](./CLAUDE.md).

## License

MIT
