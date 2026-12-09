# @rendobar/mcp

> Local stdio MCP server that forwards every message to the hosted server (`https://api.rendobar.com/mcp`)
> and adds one local tool, `upload_file`. Single ESM bundle. Public, MIT.

## CRITICAL RULES

### 1. NEVER write to stdout

stdout is reserved for JSON-RPC framing. Any byte kills the connection.

- `console.log`, `process.stdout.write`, `print` — banned.
- Pipe subprocess stdout to stderr or `/dev/null`.
- The boot-time global `console.*` patch redirects to stderr (see `src/logger.ts`). Don't disable it.

`--help` and `--version` are the ONLY commands that write to stdout. Both exit before the MCP transport is wired.

### 2. Never define a hosted tool here

Every tool but `upload_file` lives on the hosted server (`apps/api/src/mcp/` in the monorepo) and reaches
clients through the proxy. A second definition here would drift from it. Change tools there.

### 3. Tool errors via `isError: true`, not throws

`upload_file` returns every failure as `{ isError: true, content: [...] }` with the hosted server's error
envelope (`{ error: { code, message, retryable } }`), and passes the hosted server's own tool errors through.
An HTTP-level refusal from the hosted server becomes a JSON-RPC error carrying its message.

### 4. Cold-start budget < 2 s

CI asserts `time node dist/bin.js --version < 2000ms`. No network calls at module load.
The remote connection opens on the first message from the client, not at boot.

### 5. Bundle budget < 100 KB

CI asserts `dist/bin.js < 100KB`. If pino blows the budget, swap to the 30-line custom logger.

## Build & test

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm inspector   # interactive MCP testing
```

## Layout

```
src/
├── bin.ts          # entry: parse args, build the HTTP transport, start the proxy
├── proxy.ts        # stdio <-> Streamable HTTP pipe; adds upload_file to tools/list, runs it locally
├── upload.ts       # upload_file: roots + path checks, then the SDK's uploads.create on a file-backed Blob
├── sdk.ts          # the one @rendobar/sdk client (https-only, no-redirect storage fetch) + startup key check
├── config.ts       # parseConfig: --flag → env → creds.json; remote URL and ?toolsets=
├── logger.ts       # JSON to stderr
├── paths.ts        # resolveSafe (realpath + roots check)
└── version.ts      # built-time injected
```

## Auth chain

`--api-key` flag → `RENDOBAR_API_KEY` env → `~/.config/rendobar/credentials.json` (CLI-written).
Sent to the hosted server as `Authorization: Bearer rb_...`. Never sent to presigned storage URLs.

## Conventions

- Conventional commits — release-please reads them.
- TDD — test before implementation.
- Forward messages unchanged. The proxy only reads the replies it must (initialize, tools/list).

## Don't

- Don't reach for `pino` if it blows the bundle budget. Use the 30-line custom logger.
- Don't add `--debug-stdio`, `--read-only` flags. Those are deferred until customers ask.
- Don't add OAuth flow. The CLI handles auth (`rb login` writes the creds file).
- Don't bundle MCPB (`.mcpb`) in v1. Deferred to v1.1.
- Don't open PRs without running `pnpm typecheck && pnpm test && pnpm build` clean locally.
