# @rendobar/mcp

> Local stdio MCP server. Single ESM bundle. Public, MIT.
> A thin proxy of the hosted server (`<apiBase>/mcp`) plus two local tools: `upload_file`, `save_output`.

## CRITICAL RULES

### 1. NEVER write to stdout

stdout is reserved for JSON-RPC framing. Any byte kills the connection.

- `console.log`, `process.stdout.write`, `print` — banned.
- Pipe subprocess stdout to stderr or `/dev/null`.
- The boot-time global `console.*` patch redirects to stderr (see `src/logger.ts`). Don't disable it.

`--help` and `--version` are the ONLY commands that write to stdout. Both exit before the MCP transport is wired.

### 2. NEVER silence Zod-version overload errors with `as any`

`@modelcontextprotocol/sdk` 1.x uses `zod/v4` internally. Two Zod copies break `registerTool` overloads.
Fix: `pnpm why zod` shows one version. `pnpm.overrides.zod` pinned. Don't reach for `as any`.

### 3. Hosted tools are proxied, never re-implemented

Every tool except `upload_file` and `save_output` comes from the hosted server and is
listed and forwarded unchanged (`src/remote.ts`). Don't add a local copy of a hosted tool:
change it in the monorepo (`apps/api/src/mcp/tools.ts`). A new local tool must need the
local disk. The server uses low-level `tools/list` and `tools/call` handlers, because the
hosted schemas arrive as JSON Schema.

### 4. Tool errors via `isError: true`, not throws

Recoverable failures (bad credits, rate limit, not found) → `{ isError: true, content: [...] }`.
Programmer bugs → throw, surface in stderr as `-32603 InternalError`.

The `withErrorMapping` wrapper in `src/errors.ts` handles this. Use it for every tool.

### 5. Cold-start budget < 2 s

CI asserts `time node dist/bin.js --version < 2000ms`. No network calls at module load or
startup. The remote connection opens on the first `tools/list` or hosted `tools/call`.

### 6. Bundle budget < 100 KB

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
├── bin.ts          # entry: parse args, init logger + sdk, connect StdioServerTransport
├── server.ts       # createRendobarMcpServer: tools/list + tools/call handlers
├── remote.ts       # lazy Streamable HTTP client to <apiBase>/mcp (Bearer + X-Rendobar-Client)
├── oauth.ts        # rb login token refresh
├── config.ts       # parseConfig: --flag → env → creds.json → fail
├── context.ts      # RendobarContext type
├── logger.ts       # JSON to stderr
├── errors.ts       # withErrorMapping using ApiError from @rendobar/sdk
├── paths.ts        # resolveSafe, resolveSaveTarget (realpath + roots + secret denylist)
├── instructions.ts # SERVER_INSTRUCTIONS string
├── version.ts      # built-time injected
└── tools/
    ├── index.ts    # LOCAL_TOOLS
    ├── util.ts     # defineTool, toolListing, callLocalTool
    ├── uploads.ts  # upload_file
    └── outputs.ts  # save_output
```

## Auth chain

`--api-key` flag → `RENDOBAR_API_KEY` env → `~/.config/rendobar/credentials.json` (CLI-written: API key
or OAuth session, refreshed before each call) → keyless (only the two local tools listed).

API base: `--api-base` → `RENDOBAR_API_BASE` → creds file `apiBase` → `https://api.rendobar.com`.

## Conventions

- Conventional commits — release-please reads them.
- TDD — test before implementation for new tools.
- One tool file per resource. Tools are pure objects via `defineTool()`.
- Honest annotations — destructive tools must declare `destructiveHint: true`.
- Trust Zod-validated inputs. Don't double-validate inside handlers.
- Local tool errors flow through `callLocalTool` (`withErrorMapping` + isError). Never `try/catch` and swallow.
- Hosted results pass through untouched: no reshaping, no outputSchema validation in the proxy.

## Don't

- Don't reach for `pino` if it blows the bundle budget. Use the 30-line custom logger.
- Don't add `--debug-stdio`, `--toolsets`, `--read-only` flags. Those are deferred until customers ask.
- Don't add OAuth flow. The CLI handles auth (`rb login` writes the creds file).
- Don't bundle MCPB (`.mcpb`) in v1. Deferred to v1.1.
- Don't open PRs without running `pnpm typecheck && pnpm test && pnpm build` clean locally.
