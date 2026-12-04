/**
 * Stateless HTTP entrypoint for mcp-quickbase.
 *
 * WHY THIS FILE EXISTS
 *
 * Upstream's own HTTP entrypoint (dist/server.js) builds ONE
 * StreamableHTTPServerTransport at module load and connects it once at listen
 * time. The MCP SDK latches that transport on first use:
 *
 *   if (this._initialized && this.sessionId !== undefined)
 *     -> 400 {"code":-32600,"message":"Invalid Request: Server already initialized"}
 *
 * So the container serves exactly ONE MCP session for its entire process
 * lifetime. The first client to handshake wins; every later `initialize` is
 * rejected forever. The gateway has several independent paths that open an
 * upstream session (the connection pool, the tool-list poll, the admin Test
 * button), so in practice the backend registers and then serves no tools at
 * all -- observed in production 2026-08-16.
 *
 * We do NOT patch upstream's source to fix this. We stop using their
 * entrypoint and build our own from the pieces they already export. Their
 * dist/server.js is simply never run. That keeps the packaging property: the
 * pinned npm release is installed untouched, and a version bump stays a
 * version bump. It also means this file can never conflict with an upstream
 * change to their server -- we don't run it.
 *
 * The shape below is the SDK's documented STATELESS pattern: a fresh server
 * and transport per request, `sessionIdGenerator: undefined`. Nothing latches,
 * because nothing is retained between requests. With no session id there is no
 * session to validate, so clients may handshake as often as they like.
 *
 * The Quickbase client itself IS process-wide (one API token, one cache), so
 * it is built once at boot, exactly as upstream does.
 */

const express = require("express");
const {
  StreamableHTTPServerTransport,
} = require("@modelcontextprotocol/sdk/server/streamableHttp.js");

const { QuickbaseClient } = require("mcp-quickbase/dist/client/quickbase");
const { CacheService } = require("mcp-quickbase/dist/utils/cache");
const { initializeTools, toolRegistry } = require("mcp-quickbase/dist/tools");
const {
  createMcpServer,
  registerMcpTools,
} = require("mcp-quickbase/dist/mcp");
const { registerCodePageTools } = require("./codepages");

const PORT = parseInt(process.env.PORT || "8080", 10);

/**
 * Build the process-wide Quickbase client and register its tools.
 *
 * Mirrors upstream's initializeClient(), but throws instead of degrading into
 * a "connected: false" status. A container that cannot reach its credentials
 * is not a container we want answering handshakes: the gateway would register
 * the backend, pin zero tools, and report a healthy-looking upstream that
 * serves nothing. Failing at boot surfaces the misconfiguration in
 * `docker logs` where an operator will actually see it.
 */
function buildClient() {
  const realmHost = process.env.QUICKBASE_REALM_HOST;
  const userToken = process.env.QUICKBASE_USER_TOKEN;

  if (!realmHost) {
    throw new Error("QUICKBASE_REALM_HOST environment variable is required");
  }
  if (!userToken) {
    throw new Error("QUICKBASE_USER_TOKEN environment variable is required");
  }

  const cacheTtlStr = process.env.QUICKBASE_CACHE_TTL || "3600";
  const cacheTtl = parseInt(cacheTtlStr, 10);
  if (Number.isNaN(cacheTtl) || cacheTtl <= 0) {
    throw new Error(
      `Invalid QUICKBASE_CACHE_TTL value: ${cacheTtlStr}. Must be a positive integer.`
    );
  }

  const config = {
    realmHost,
    userToken,
    appId: process.env.QUICKBASE_APP_ID,
    cacheEnabled: process.env.QUICKBASE_CACHE_ENABLED !== "false",
    cacheTtl,
    debug: process.env.DEBUG === "true",
  };

  const client = new QuickbaseClient(config);
  const cache = new CacheService(config.cacheTtl, config.cacheEnabled);
  initializeTools(client, cache);
  // Ours, not upstream's: code-page tools over the XML API (see codepages.js).
  registerCodePageTools(client, toolRegistry);
  return config;
}

const config = buildClient();

const app = express();
app.use(express.json({ limit: "10mb" }));

/**
 * Liveness/readiness. The gateway's deploy flow polls this before declaring a
 * container up. Kept deliberately credential-free.
 */
app.get("/status", (_req, res) => {
  res.json({
    name: "Quickbase MCP Server",
    transport: "streamable-http (stateless)",
    realmHost: config.realmHost,
    tools: toolRegistry.getToolNames(),
  });
});

app.post("/mcp", async (req, res) => {
  // A fresh server+transport per request. This is the point of the file:
  // nothing survives the request, so nothing can latch.
  const server = createMcpServer();
  registerMcpTools(server);

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  // Tear down when the client disconnects, so an aborted request cannot leak
  // a server/transport pair. Both closes are best-effort: a double-close on an
  // already-finished request must not take the process down.
  res.on("close", () => {
    Promise.resolve()
      .then(() => transport.close())
      .catch(() => {});
    Promise.resolve()
      .then(() => server.close())
      .catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("[entrypoint] MCP request failed", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Unknown error",
        },
        id: req.body?.id ?? null,
      });
    }
  }
});

/**
 * Streamable HTTP defines GET /mcp for server-initiated messages. Stateless
 * mode has no session to attach a stream to, so we answer the way the SDK
 * does for a stateless server rather than holding a socket open forever:
 * tell the client this server does not offer one.
 */
app.get("/mcp", (_req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method Not Allowed: this server is stateless and has no SSE stream",
    },
    id: null,
  });
});

app.listen(PORT, () => {
  console.log(
    `[entrypoint] Quickbase MCP (stateless) listening on ${PORT} with ${
      toolRegistry.getToolNames().length
    } tools`
  );
});
