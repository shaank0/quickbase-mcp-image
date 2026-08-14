# quickbase-mcp-image

A container image for [danielbushman/MCP-Quickbase](https://github.com/danielbushman/MCP-Quickbase) (MIT), built for use with [MCP Gateway](https://github.com/shaank0/MCP_Gateway).

**This is packaging, not a fork.** No upstream source is modified or vendored. The Dockerfile installs the published npm release at a pinned version and runs its existing HTTP entrypoint.

## Why this exists

Upstream already serves MCP over the official SDK's `StreamableHTTPServerTransport` at `/mcp` — its `start:http` script, `dist/server.js`. That is exactly what the gateway speaks, so no code changes are needed.

What upstream does not provide is a published image. Its own Dockerfile is unsuitable here for two reasons: it `git clone`s at build time, so builds are not reproducible; and its `CMD` runs the **stdio** server behind a third-party `mcp-proxy`, ignoring the native HTTP mode.

## What the image does

- Installs `mcp-quickbase` at an **exact pinned version** (`MCP_QUICKBASE_VERSION` build arg). Never `npx -y`, which re-resolves from the registry on every container start and would let a new upstream release land unreviewed.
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

Bump `MCP_QUICKBASE_VERSION` in the Dockerfile and push. There is no rebase burden because no upstream source is carried here.

CI builds the image, runs a real MCP handshake against it (`initialize` → `notifications/initialized` → `tools/list`), asserts the tool count, and only then pushes the exact artifact it tested. The tool-count assertion is intentional: if a new upstream version changes the surface, the build fails rather than silently shipping tools the gateway's role allow lists don't cover.

## Tools

24 tools. Note upstream's README advertises 25 — `check_configuration` is documented but never registered.

Read-ish: `test_connection`, `list_tables`, `get_table_fields`, `get_field`, `get_relationships`, `query_records`, `run_report`, `download_file`.

Write: `create_*`, `update_*`, `bulk_*`, `upload_file`, and `delete_field` / `delete_relationship` — the last two are destructive to data and app structure, not just records.

## License

The Dockerfile and workflow here are MIT. The packaged software is MCP-Quickbase, MIT, © its authors.
