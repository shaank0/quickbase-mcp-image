# quickbase-mcp-image

A container image for [danielbushman/MCP-Quickbase](https://github.com/danielbushman/MCP-Quickbase) (MIT), built for use with [MCP Gateway](https://github.com/shaank0/MCP_Gateway).

**This is packaging, not a fork.** No upstream source is modified or vendored. The Dockerfile installs the published npm release untouched — but it runs **our own entrypoint** against the pieces that release exports, rather than upstream's `dist/server.js`.

## Why this exists

What upstream does not provide is a published image. Its own Dockerfile is unsuitable here for two reasons: it `git clone`s at build time, so builds are not reproducible; and its `CMD` runs the **stdio** server behind a third-party `mcp-proxy`, ignoring the native HTTP mode.

### Why we don't run upstream's HTTP entrypoint either

`dist/server.js` builds **one** `StreamableHTTPServerTransport` at module load and connects it once. The MCP SDK latches that transport on first use:

```
if (this._initialized && this.sessionId !== undefined)
  -> 400 {"code":-32600,"message":"Invalid Request: Server already initialized"}
```

So the container serves exactly **one MCP session for its entire process lifetime**. The first client to handshake wins and every later `initialize` is rejected — permanently. A gateway opens upstream sessions from several independent paths (connection pool, tool-list poll, admin connection test), so in practice the backend registers and then serves **zero tools**. Observed in production 2026-08-16.

`entrypoint.js` replaces that with the SDK's documented **stateless** pattern: a fresh server and transport per request, `sessionIdGenerator: undefined`. Nothing is retained between requests, so nothing can latch, and clients may handshake as often as they like.

This is deliberately a *replacement*, not a patch. Upstream's `dist/server.js` is simply never run, so our file has no conflict surface against changes to it — the packaging property survives, and upgrading stays a version bump.

## What the image does

- Installs `mcp-quickbase` at an **exact pinned version** (`MCP_QUICKBASE_VERSION` build arg). Never `npx -y`, which re-resolves from the registry on every container start and would let a new upstream release land unreviewed.
- Pins `@modelcontextprotocol/sdk` **separately** (`MCP_SDK_VERSION`). Upstream depends on it as `^1.11.2`, so without an explicit pin every rebuild re-resolves it — no change to this repo, no new upstream release, different session semantics. The SDK is exactly where the latching behaviour above lives.
- Runs `entrypoint.js` (stateless HTTP) instead of upstream's `dist/server.js`.
- Verifies the entrypoint's contract at **build** time (`verify-contract.js`): the upstream exports it reaches for still exist, the SDK is the pinned version, and `mcp-quickbase` resolves the *same* SDK copy we do.
- Sets `PORT=8080` to match the gateway's discovery and deploy defaults (upstream defaults to 3536).
- Runs as the non-root `node` user.
- Serves MCP at `POST /mcp` and a health endpoint at `GET /status`.

## Configuration

| Variable | Required | Purpose |
|---|---|---|
| `QUICKBASE_REALM_HOST` | yes | e.g. `yourco.quickbase.com` |
| `QUICKBASE_USER_TOKEN` | yes | Quickbase user token |
| `QUICKBASE_APP_ID` | no | default application id |

> A Quickbase user token carries the permissions of the user who minted it. Gateway RBAC can restrict which **tools** a role may call, but it cannot stop a permitted tool from reaching any app that user can see. Mint the token as a purpose-made Quickbase user scoped to the apps you intend to expose.

## Upgrading

Bump `MCP_QUICKBASE_VERSION` in the Dockerfile and push. There is no rebase burden because no upstream source is carried here — but `entrypoint.js` does import upstream internals, so `verify-contract.js` runs during the build and fails it if those exports moved. A failure there means: read the new release's `dist/` before bumping.

CI builds the image, then runs **three independent handshakes** against it, each followed by `tools/list`, and only then pushes the exact artifact it tested.

The repetition is the point. The earlier version of this workflow ran a single handshake and passed against an image that could only ever serve one session — one handshake cannot tell a working server from a latched one. Round 2 catches a re-latched transport; round 3 guards against a server that survives exactly two.

The tool-count assertion is also intentional: if a new upstream version changes the surface, the build fails rather than silently shipping tools the gateway's role allow lists don't cover.

## Tools

26 tools: 24 from upstream (its README advertises 25 — `check_configuration` is documented but never registered) plus 2 of ours.

**Ours — code pages** (`codepages.js`): `list_code_pages` and `get_code_page`. Upstream only uses the JSON REST API, which has no code-page endpoint, so these call the legacy XML API (`API_ListDBPages`, `API_GetDBPage`) with the same realm and user token. Read-only; no page is ever written. Like `entrypoint.js`, they extend upstream's exported `BaseTool` and register in its `toolRegistry` — upstream's package is still installed untouched. `test-codepages.js` runs them against a local mock of the XML API during `docker build`.

Read-ish: `list_code_pages`, `get_code_page`, `test_connection`, `list_tables`, `get_table_fields`, `get_field`, `get_relationships`, `query_records`, `run_report`, `download_file`.

Write: `create_*`, `update_*`, `bulk_*`, `upload_file`, and `delete_field` / `delete_relationship` — the last two are destructive to data and app structure, not just records.

## License

The Dockerfile, workflow and scripts here are MIT. The packaged software is MCP-Quickbase, MIT, © its authors.
