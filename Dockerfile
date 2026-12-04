# Packaging image for danielbushman/MCP-Quickbase (MIT).
#
# We do NOT fork that project. We install the published npm release untouched
# and run OUR OWN entrypoint (entrypoint.js) against the pieces it exports.
#
# Upstream's HTTP entrypoint (dist/server.js) is deliberately unused, and so is
# its Dockerfile. dist/server.js builds a single StreamableHTTPServerTransport
# at module load, which the MCP SDK latches on first use -- the container then
# serves exactly ONE MCP session for its whole process lifetime and answers
# every later handshake with 400 "Server already initialized". See the header
# comment in entrypoint.js for the full story. Upstream's Dockerfile is
# unusable for a second reason: it git-clones at build time (unreproducible)
# and its CMD runs the STDIO server behind a third-party mcp-proxy.
FROM node:22-alpine

# Pinned exactly. Never `npx -y`, which re-resolves from the registry at every
# container start and would let a new upstream release land unreviewed.
ARG MCP_QUICKBASE_VERSION=2.3.0

# The SDK is pinned SEPARATELY and deliberately. mcp-quickbase depends on it as
# `^1.11.2`, so without this line every rebuild re-resolves it to whatever the
# registry offers that day -- with no change to this repo and no new release
# from upstream. The SDK is exactly where the session-latching behaviour lives,
# so silent drift there changes how this container handles handshakes. Bump it
# on purpose or not at all.
ARG MCP_SDK_VERSION=1.30.0

WORKDIR /app

# Install into a bare package root -- no package.json of our own to drift.
# Installing the SDK at the top level hoists it, so mcp-quickbase resolves the
# SAME instance our entrypoint imports. That identity matters: the transport we
# construct must be the class the packaged server was built against.
RUN npm install --omit=dev --no-package-lock \
      "mcp-quickbase@${MCP_QUICKBASE_VERSION}" \
      "@modelcontextprotocol/sdk@${MCP_SDK_VERSION}" \
 && npm cache clean --force

COPY entrypoint.js codepages.js verify-contract.js test-codepages.js /app/

# Fail the BUILD, not a production handshake, if a version bump moves anything
# entrypoint.js depends on. See verify-contract.js for what is checked and why.
RUN node /app/verify-contract.js "${MCP_SDK_VERSION}"

# Exercise the code-page tools against a local mock of Quickbase's XML API.
# Runs offline (127.0.0.1 only); a failure fails the build.
RUN node /app/test-codepages.js

RUN chown -R node:node /app

# The gateway's discovery and deploy default to port 8080; upstream defaults to
# 3536, so pin it here rather than carrying a `port` override in the catalog.
ENV PORT=8080 \
    NODE_ENV=production

USER node
EXPOSE 8080

CMD ["node", "/app/entrypoint.js"]
