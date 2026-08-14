# Packaging image for danielbushman/MCP-Quickbase (MIT).
#
# We do NOT fork that project. It already serves MCP over the official SDK's
# StreamableHTTPServerTransport at /mcp (its `start:http` entrypoint,
# dist/server.js), which is exactly what the gateway speaks. This image only
# installs the published npm release at a pinned version and runs that
# entrypoint, so upgrading is a one-line version bump with no rebase burden.
#
# Upstream's own Dockerfile is deliberately unused: it git-clones at build time
# (unreproducible) and its CMD runs the STDIO server behind a third-party
# mcp-proxy, ignoring the native HTTP mode.
FROM node:22-alpine

# Pinned exactly. Never `npx -y`, which re-resolves from the registry at every
# container start and would let a new upstream release land unreviewed.
ARG MCP_QUICKBASE_VERSION=2.3.0

WORKDIR /app

# Install into a bare package root — no package.json of our own to drift.
RUN npm install --omit=dev --no-package-lock "mcp-quickbase@${MCP_QUICKBASE_VERSION}" \
 && npm cache clean --force \
 && chown -R node:node /app

# The gateway's discovery and deploy default to port 8080; upstream defaults to
# 3536, so pin it here rather than carrying a `port` override in the catalog.
ENV PORT=8080 \
    NODE_ENV=production

USER node
EXPOSE 8080

# dist/server.js is the HTTP entrypoint (`npm run start:http`). dist/mcp-stdio-server.js
# is the stdio one and is NOT what we want — the gateway speaks HTTP.
CMD ["node", "node_modules/mcp-quickbase/dist/server.js"]
