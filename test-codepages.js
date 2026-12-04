/**
 * Build-time test for codepages.js, against a local mock of Quickbase's XML
 * API on 127.0.0.1. No network, no real token. Run: node test-codepages.js
 */

const assert = require("assert");
const http = require("http");

const PAGE_SRC = `<html><script>\nconst qb = "a & b"; if (1 < 2) {}\nconst lit = "<BR/>";\n</script></html>`;
const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Exactly how a live realm answered (2026-12-04): envelope, escaped body,
// "<BR/>" before every newline, CRLF + tab around the closing tag.
const envelope = (src) =>
  `<?xml version="1.0" ?>\r\n<qdbapi>\r\n\t<action>API_GetDBPage</action>\r\n\t<errcode>0</errcode>\r\n\t<errtext>No error</errtext>\r\n\t<pagebody>\n` +
  esc(src).replace(/\n/g, "<BR/>\n") +
  `\r\n\t</pagebody>\r\n</qdbapi>\r\n`;
const seen = [];

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const action = req.headers["quickbase-action"];
    seen.push({ url: req.url, action, body });
    res.setHeader("Content-Type", "text/xml");
    if (!body.includes("<usertoken>tok&amp;en</usertoken>")) {
      return res.end(
        "<?xml version=\"1.0\" ?><qdbapi><action>x</action><errcode>4</errcode><errtext>Bad ticket</errtext></qdbapi>"
      );
    }
    if (action === "API_ListDBPages") {
      return res.end(
        `<?xml version="1.0" ?>
<qdbapi><action>API_ListDBPages</action><errcode>0</errcode><errtext>No error</errtext>
<pages>
  <page id="2" type="1">default.html</page>
  <page id="6" type="Text">My &amp; Page.js</page>
  <page id="101" type="Home Page">Default Dashboard</page>
</pages></qdbapi>`
      );
    }
    if (action === "API_GetDBPage") {
      if (body.includes("<pageID>99</pageID>")) {
        return res.end(
          `<?xml version="1.0" ?><qdbapi><action>API_GetDBPage</action><errcode>24</errcode><errtext>No such page</errtext><errdetail>Page 99 not found</errdetail></qdbapi>`
        );
      }
      if (body.includes("<pageID>bare</pageID>")) {
        res.setHeader("Content-Type", "text/html");
        return res.end(PAGE_SRC);
      }
      return res.end(envelope(PAGE_SRC));
    }
    res.statusCode = 400;
    res.end("bad action");
  });
});

async function main() {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.QUICKBASE_XML_API_BASE = `http://127.0.0.1:${server.address().port}`;

  const { ListCodePagesTool, GetCodePageTool } = require("./codepages");
  const mkClient = (cfg) => ({ getConfig: () => ({ ...cfg }) });
  const client = mkClient({ realmHost: "x.quickbase.com", userToken: "tok&en", appId: "bdefault1" });

  // list: default app id, entity decoding, type mapping
  const list = await new ListCodePagesTool(client).execute({});
  assert.strictEqual(list.success, true, JSON.stringify(list));
  assert.deepStrictEqual(list.data, {
    app_id: "bdefault1",
    count: 3,
    pages: [
      { id: 2, name: "default.html", type: "xsl_stylesheet_or_html" },
      { id: 6, name: "My & Page.js", type: "Text" },
      { id: 101, name: "Default Dashboard", type: "Home Page" },
    ],
  });
  assert.strictEqual(seen.at(-1).url, "/db/bdefault1");

  // get: explicit app id; raw page content returned verbatim
  const got = await new GetCodePageTool(client).execute({ app_id: "bother22", page_id: "6" });
  assert.strictEqual(got.success, true, JSON.stringify(got));
  assert.strictEqual(got.data.content, PAGE_SRC);
  assert.strictEqual(got.data.app_id, "bother22");
  assert.strictEqual(seen.at(-1).url, "/db/bother22");
  assert(seen.at(-1).body.includes("<pageID>6</pageID>"));

  // a bare (non-envelope) page is still returned verbatim
  const bare = await new GetCodePageTool(client).execute({ page_id: "bare" });
  assert.strictEqual(bare.data.content, PAGE_SRC);

  // get by NAME is escaped into the XML body
  await new GetCodePageTool(client).execute({ page_id: "a<b>.js" });
  assert(seen.at(-1).body.includes("<pageID>a&lt;b&gt;.js</pageID>"));

  // XML error envelope surfaces as a tool error
  const missing = await new GetCodePageTool(client).execute({ page_id: "99" });
  assert.strictEqual(missing.success, false);
  assert.match(missing.error.message, /API_GetDBPage error 24: No such page \(Page 99 not found\)/);

  const badTok = await new ListCodePagesTool(mkClient({ realmHost: "x", userToken: "nope", appId: "bdefault1" })).execute({});
  assert.strictEqual(badTok.success, false);
  assert.match(badTok.error.message, /error 4: Bad ticket/);

  // app_id validation: no path/query smuggling, and none configured
  const before = seen.length;
  const bad = await new ListCodePagesTool(client).execute({ app_id: "../x?a=1" });
  assert.strictEqual(bad.success, false);
  assert.match(bad.error.message, /Invalid app_id/);
  const none = await new ListCodePagesTool(mkClient({ realmHost: "x", userToken: "t" })).execute({});
  assert.strictEqual(none.success, false);
  assert.match(none.error.message, /app_id is required/);
  assert.strictEqual(seen.length, before, "invalid app_id must not reach the network");

  // the token never appears in a URL
  assert(seen.every((s) => !s.url.includes("tok")), "token leaked into URL");

  server.close();
  console.log("codepages tests OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
