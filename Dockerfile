# syntax=docker/dockerfile:1
#
# Container image for the Rendobar MCP server (stdio transport).
# Used by Glama and other Docker-based MCP hosts to build and run a release.
#
# The server speaks JSON-RPC over stdin/stdout and logs to stderr. It needs
# RENDOBAR_API_KEY (a key starting with rb_), which is required: every message is
# forwarded to the hosted server, which checks the key on every request, tool
# listing included. Without a real key the server starts but lists no tools.
FROM node:26-alpine

# Install the published package. Pin a version at build time with
# --build-arg MCP_VERSION=x.y.z; defaults to the latest release.
ARG MCP_VERSION=latest
RUN npm install -g @rendobar/mcp@${MCP_VERSION}

ENTRYPOINT ["rendobar-mcp"]
