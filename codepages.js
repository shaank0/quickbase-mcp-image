/**
 * Code-page tools: list_code_pages + get_code_page.
 *
 * WHY THIS FILE EXISTS
 *
 * mcp-quickbase only speaks Quickbase's JSON REST API (api.quickbase.com/v1),
 * and that API has no endpoint for an app's code pages (the HTML/JS/CSS pages
 * stored in an app). The legacy XML API does: API_ListDBPages lists them and
 * API_GetDBPage returns one page's raw source. So these two tools call the XML
 * API directly, with the SAME user token and realm the rest of the container
 * uses -- no new credential, no new env var.
 *
 * Like entrypoint.js, this adds to the packaged release without patching it:
 * the tools extend upstream's exported BaseTool and go into upstream's
 * toolRegistry, so registerMcpTools() serves them alongside the 24 upstream
 * tools with identical validation and error handling.
 *
 * Both are READ-ONLY. Neither tool name nor anything in this file writes a
 * page (API_AddReplaceDBPage is deliberately not exposed). Names start with
 * list_/get_ so the gateway's classifier files them under `read`.
 *
 * Reach is bounded exactly like every other tool: the user token's app
 * assignments (docs/QUICKBASE_BACKEND.md §1 in the gateway repo).
 */

const { BaseTool } = require("mcp-quickbase/dist/tools/base");

// Quickbase dbids are short lowercase alphanumerics (e.g. "bq8x7abcd"). Strict
// so an app_id can never smuggle a path segment or query string into the URL.
const DBID_RE = /^[a-z0-9]{1,32}$/;

// Code pages are text; anything this large is not something a model should be
// handed whole. 5 MB is far above any real code page.
const MAX_PAGE_BYTES = 5 * 1024 * 1024;

const TIMEOUT_MS = 30000;

// Live realms report the type as a word ("Text", "Home Page"); older docs
// show numbers. Map numbers, pass words through.
const PAGE_TYPES = {
  1: "xsl_stylesheet_or_html",
  2: "exact_form",
  3: "uploaded_page",
};

function pageType(raw) {
  if (raw === undefined) return "unknown";
  return /^\d+$/.test(raw) ? PAGE_TYPES[Number(raw)] || `type_${raw}` : raw;
}

/**
 * A live API_GetDBPage answers with an envelope, not the bare page:
 *   <qdbapi>...<errcode>0</errcode>...<pagebody>ESCAPED SOURCE</pagebody></qdbapi>
 * where the source is entity-escaped and Quickbase inserts "<BR/>" before
 * every newline (observed 2026-12-04: 2189 of 2191 newlines, the other two
 * being the envelope's own). A literal "<BR/>" in the page itself arrives
 * escaped as &lt;BR/&gt;, so every unescaped <BR/> is Quickbase's and is
 * safe to drop. Returns undefined when there is no <pagebody>.
 */
function extractPageBody(xml) {
  const m = /<pagebody>([\s\S]*?)<\/pagebody>/.exec(xml);
  if (!m) return undefined;
  const body = m[1]
    .replace(/^\r?\n/, "")
    .replace(/\r?\n\t*$/, "")
    .replace(/<BR\/>(\r?\n)/g, "$1")
    .replace(/<BR\/>/g, "\n");
  return xmlUnescape(body);
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

function tag(xml, name) {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? xmlUnescape(m[1].trim()) : undefined;
}

/**
 * Resolve which app to target: the explicit argument, else the container's
 * default QUICKBASE_APP_ID -- the same fallback upstream's tools use.
 */
function resolveAppId(client, appId) {
  const id = appId || client.getConfig().appId;
  if (!id) {
    throw new Error(
      "app_id is required (no default QUICKBASE_APP_ID is configured for this backend)"
    );
  }
  if (!DBID_RE.test(id)) {
    throw new Error(`Invalid app_id: ${JSON.stringify(id)}`);
  }
  return id;
}

/**
 * POST one XML API action. Returns the raw response text.
 *
 * The user token travels in the request BODY (<usertoken>), never the URL, so
 * it cannot land in an access log.
 */
async function xmlApi(client, appId, action, params) {
  const { realmHost, userToken } = client.getConfig();
  const body =
    "<qdbapi>" +
    `<usertoken>${xmlEscape(userToken)}</usertoken>` +
    Object.entries(params)
      .map(([k, v]) => `<${k}>${xmlEscape(v)}</${k}>`)
      .join("") +
    "</qdbapi>";

  const base = process.env.QUICKBASE_XML_API_BASE || `https://${realmHost}`;
  const res = await fetch(`${base}/db/${appId}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/xml",
      "QUICKBASE-ACTION": action,
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_PAGE_BYTES) {
    throw new Error(`${action} response too large (${declared} bytes)`);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > MAX_PAGE_BYTES) {
    throw new Error(`${action} response too large`);
  }
  if (!res.ok) {
    throw new Error(`${action} failed: HTTP ${res.status}`);
  }
  return text;
}

/**
 * The XML API answers errors with HTTP 200 and an <errcode> envelope. A
 * successful API_GetDBPage returns the page itself, NOT an envelope -- so only
 * treat the body as an envelope when it actually is one.
 */
function throwIfXmlError(action, text) {
  const head = text.slice(0, 512);
  if (!/^\s*(<\?xml[^>]*>\s*)?<qdbapi>/.test(head)) return;
  const code = tag(text, "errcode");
  if (code !== undefined && code !== "0") {
    const msg = tag(text, "errtext") || "Unknown error";
    const detail = tag(text, "errdetail");
    throw new Error(
      `${action} error ${code}: ${msg}${detail ? ` (${detail})` : ""}`
    );
  }
}

class ListCodePagesTool extends BaseTool {
  constructor(client) {
    super(client);
    this.name = "list_code_pages";
    this.description =
      "List the code pages (stored HTML/JS/CSS pages) in a Quickbase app. " +
      "Returns each page's id, name and type. Read-only. Uses the XML API " +
      "(API_ListDBPages). Fetch a page's source with get_code_page.";
    this.paramSchema = {
      type: "object",
      properties: {
        app_id: {
          type: "string",
          description:
            "The app's dbid. Optional when the backend has a default app configured.",
        },
      },
      required: [],
    };
  }

  async run(params) {
    const appId = resolveAppId(this.client, params.app_id);
    const xml = await xmlApi(this.client, appId, "API_ListDBPages", {});
    throwIfXmlError("API_ListDBPages", xml);

    const pages = [];
    const re = /<page\b([^>]*)>([\s\S]*?)<\/page>/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
      const attrs = {};
      for (const a of m[1].matchAll(/(\w+)="([^"]*)"/g)) {
        attrs[a[1]] = xmlUnescape(a[2]);
      }
      pages.push({
        id: Number(attrs.id),
        name: xmlUnescape(m[2].trim()),
        type: pageType(attrs.type),
      });
    }
    return { app_id: appId, count: pages.length, pages };
  }
}

class GetCodePageTool extends BaseTool {
  constructor(client) {
    super(client);
    this.name = "get_code_page";
    this.description =
      "Get the full source (HTML/JS/CSS) of one Quickbase code page, by page id " +
      "or page name. Read-only. Uses the XML API (API_GetDBPage). Find page " +
      "ids with list_code_pages.";
    this.paramSchema = {
      type: "object",
      properties: {
        app_id: {
          type: "string",
          description:
            "The app's dbid. Optional when the backend has a default app configured.",
        },
        page_id: {
          type: "string",
          description: "The page's numeric id (from list_code_pages) or its exact name.",
        },
      },
      required: ["page_id"],
    };
  }

  async run(params) {
    const appId = resolveAppId(this.client, params.app_id);
    const pageId = String(params.page_id ?? "").trim();
    if (!pageId) throw new Error("page_id is required");

    const raw = await xmlApi(this.client, appId, "API_GetDBPage", {
      pageID: pageId,
    });
    throwIfXmlError("API_GetDBPage", raw);
    // Envelope (what live realms send) or, defensively, the bare page.
    const content = extractPageBody(raw) ?? raw;
    return {
      app_id: appId,
      page_id: pageId,
      bytes: Buffer.byteLength(content, "utf8"),
      content,
    };
  }
}

/** Register both tools. Call AFTER upstream's initializeTools(). */
function registerCodePageTools(client, toolRegistry) {
  toolRegistry.registerTool(new ListCodePagesTool(client));
  toolRegistry.registerTool(new GetCodePageTool(client));
}

module.exports = {
  registerCodePageTools,
  ListCodePagesTool,
  GetCodePageTool,
  // exported for tests
  _internal: { xmlEscape, xmlUnescape, throwIfXmlError, extractPageBody, pageType, DBID_RE },
};
