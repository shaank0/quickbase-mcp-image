/**
 * Build-time contract check for entrypoint.js.
 *
 * entrypoint.js reaches into mcp-quickbase's internals by design (see its
 * header). That is a deliberate trade, and this script is the price: if a
 * version bump moves anything the entrypoint depends on, the BUILD fails here
 * rather than a production handshake failing later.
 *
 * A failure means: read the new release's dist/ before bumping the version.
 *
 * Run: node verify-contract.js <expected-sdk-version>
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const expectedSdkVersion = process.argv[2];
assert(expectedSdkVersion, "usage: node verify-contract.js <expected-sdk-version>");

// ── 1. The upstream pieces entrypoint.js imports ──────────────────────────

const mcp = require("mcp-quickbase/dist/mcp");
const tools = require("mcp-quickbase/dist/tools");
const client = require("mcp-quickbase/dist/client/quickbase");
const cache = require("mcp-quickbase/dist/utils/cache");
const base = require("mcp-quickbase/dist/tools/base");

const requiredFunctions = {
  "mcp.createMcpServer": mcp.createMcpServer,
  "mcp.registerMcpTools": mcp.registerMcpTools,
  "tools.initializeTools": tools.initializeTools,
  "client.QuickbaseClient": client.QuickbaseClient,
  "cache.CacheService": cache.CacheService,
  // codepages.js extends this and reads client.getConfig().
  "base.BaseTool": base.BaseTool,
  "QuickbaseClient.prototype.getConfig": client.QuickbaseClient.prototype.getConfig,
};

for (const [name, fn] of Object.entries(requiredFunctions)) {
  assert(typeof fn === "function", `missing export: ${name}`);
}

assert(
  tools.toolRegistry && typeof tools.toolRegistry.getToolNames === "function",
  "missing export: tools.toolRegistry.getToolNames"
);

// ── 2. The SDK ────────────────────────────────────────────────────────────

const sdk = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
assert(
  typeof sdk.StreamableHTTPServerTransport === "function",
  "missing export: StreamableHTTPServerTransport"
);

/**
 * Resolve the SDK's real package root.
 *
 * NOT via require('@modelcontextprotocol/sdk/package.json'): in this package's
 * dual CJS/ESM layout that resolves to dist/cjs/package.json, a two-line
 * {"type":"commonjs"} marker with no version field. Reading `.version` off it
 * yields undefined, which silently turns a version assertion into a check that
 * can never pass -- and, phrased the other way round, could never fail.
 * Resolve a real module instead and walk up to the directory that owns it.
 */
function packageRootOf(resolvedFile, packageName) {
  const marker = path.join("node_modules", ...packageName.split("/"));
  const idx = resolvedFile.lastIndexOf(marker);
  assert(idx !== -1, `cannot locate ${packageName} root from ${resolvedFile}`);
  return resolvedFile.slice(0, idx + marker.length);
}

const sdkRoot = packageRootOf(
  require.resolve("@modelcontextprotocol/sdk/server/streamableHttp.js"),
  "@modelcontextprotocol/sdk"
);

const sdkManifest = JSON.parse(
  fs.readFileSync(path.join(sdkRoot, "package.json"), "utf8")
);

assert(
  sdkManifest.name === "@modelcontextprotocol/sdk",
  `resolved the wrong manifest: ${sdkManifest.name}`
);
assert(
  sdkManifest.version === expectedSdkVersion,
  `SDK resolved to ${sdkManifest.version}, expected ${expectedSdkVersion}`
);

// ── 3. One SDK copy, not two ──────────────────────────────────────────────
//
// entrypoint.js constructs a transport and hands it to a server built by the
// packaged code. If npm gave mcp-quickbase its own nested SDK copy, those are
// two different classes and the handshake would fail in ways that look like a
// protocol bug rather than a packaging one.

const nestedSdkRoot = packageRootOf(
  require.resolve("@modelcontextprotocol/sdk/server/streamableHttp.js", {
    paths: [path.dirname(require.resolve("mcp-quickbase/package.json"))],
  }),
  "@modelcontextprotocol/sdk"
);

assert(
  nestedSdkRoot === sdkRoot,
  `mcp-quickbase resolves a DIFFERENT sdk copy:\n  ours:   ${sdkRoot}\n  theirs: ${nestedSdkRoot}`
);

// Deliberately does NOT print a tool count: initializeTools() has not run at
// contract-check time, so the registry is legitimately empty here. Printing
// "0 tools" would read as a failure to anyone skimming the build log. The tool
// count is asserted where it means something -- against the running container
// in the publish workflow's smoke test.
console.log(`entrypoint contract OK (sdk ${sdkManifest.version})`);
