# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in `@rendobar/mcp`, please report it
privately. **Do not open a public GitHub issue for security problems.**

- Email: **security@rendobar.com**
- Or use GitHub's [private vulnerability reporting](https://github.com/rendobar/mcp/security/advisories/new).

Please include steps to reproduce, affected versions, and any relevant logs.
We aim to acknowledge reports within 2 business days and to ship a fix or
mitigation as quickly as the severity warrants.

## Supported Versions

The latest published `@rendobar/mcp` release on npm receives security updates.
Please upgrade before reporting an issue to confirm it still reproduces.

## Handling of Credentials

This server reads a Rendobar API key from `--api-key`, the `RENDOBAR_API_KEY`
environment variable, or a local credentials file. The key is never logged and
is sent only to the hosted Rendobar MCP server (`https://api.rendobar.com/mcp`
by default) over HTTPS. The server refuses a non-https MCP URL or API base,
except for localhost. Files passed to `upload_file` go to the presigned https
storage URL the hosted server returns, without the key, and redirects are
refused. When the MCP client declares roots, `upload_file` reads only files
inside them.
