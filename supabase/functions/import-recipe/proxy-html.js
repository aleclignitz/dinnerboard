// GENERATED from tools/recipe-import/proxy-html.mjs by tools/recipe-import/build-board-parser.mjs - do not edit here.
// Helpers for the import-recipe function's browse mode: turns a fetched page
// into a safe, self-contained document the board can show in its in-app
// browser (the Paprika-style "browse to a recipe, tap Download" flow).
//
// - Every script/iframe/form the page shipped is stripped (nothing executes,
//   nothing can post credentials anywhere).
// - Links and images are rewritten through the proxy (via the `sign`
//   callback, which returns a signed proxy URL for a target), so navigation
//   stays inside the board's browser.
// - A small clip bar is injected at the bottom: its button posts a message
//   to the parent window (the board) asking it to import the page's URL.
//
// Pure and dependency-free so it can be unit-tested in node and bundled into
// the Deno edge function by build-board-parser.mjs.

const SKIP_TAGS = ["script", "iframe", "frame", "frameset", "object", "embed", "form", "base", "link"];

function stripTags(html, tag) {
  if (tag === "form" || tag === "frameset") {
    // Keep the contents, drop the wrapper: a stripped form's inputs become
    // inert text/fields, which is what we want for reading a recipe.
    return html
      .replace(new RegExp(`<${tag}\\b[^>]*>`, "gi"), "")
      .replace(new RegExp(`</${tag}\\s*>`, "gi"), "");
  }
  return html.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}\\s*>`, "gi"), "");
}

function stripVoidTags(html, tag) {
  return html.replace(new RegExp(`<${tag}\\b[^>]*>`, "gi"), "");
}

function stripEventHandlers(html) {
  return html.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
}

function resolveUrl(raw, pageUrl) {
  try {
    const u = new URL(raw, pageUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

function rewriteAttr(html, attr, pageUrl, sign) {
  const re = new RegExp(`(<[^>]+\\s${attr}\\s*=\\s*)("([^"]*)"|'([^']*)')`, "gi");
  return html.replace(re, (m, pre, _q, dq, sq) => {
    const raw = dq !== undefined ? dq : sq;
    const abs = resolveUrl(raw, pageUrl);
    if (!abs) return m;
    const signed = sign(abs);
    return `${pre}"${signed}"`;
  });
}

export function buildBrowsePage(html, pageUrl, sign) {
  let out = String(html || "");
  for (const tag of SKIP_TAGS) {
    if (tag === "link" || tag === "base") out = stripVoidTags(out, tag);
    else out = stripTags(out, tag);
  }
  out = stripEventHandlers(out);
  out = out.replace(/(<[^>]+)\ssrcset\s*=\s*("[^"]*"|'[^']*')/gi, "$1");
  out = rewriteAttr(out, "href", pageUrl, sign);
  out = rewriteAttr(out, "src", pageUrl, sign);

  const bar = `<div style="position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:#2e2118;color:#fff8ec;font-family:system-ui,sans-serif;padding:10px 12px;display:flex;gap:10px;align-items:center;box-shadow:0 -2px 12px rgba(0,0,0,.35)">
<span style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${pageUrl.replace(/</g, "&lt;")}</span>
<button id="db-clip" style="background:#c8502e;color:#fff;border:0;border-radius:999px;padding:10px 16px;font-size:14px;font-weight:700;cursor:pointer">Clip this recipe</button>
</div>
<div style="height:64px"></div>
<script>
document.getElementById("db-clip").addEventListener("click", function () {
  parent.postMessage({ source: "dinnerboard", type: "clip", url: ${JSON.stringify(pageUrl)} }, "*");
});
parent.postMessage({ source: "dinnerboard", type: "nav", url: ${JSON.stringify(pageUrl)} }, "*");
</script>`;
  if (/<\/body\s*>/i.test(out)) out = out.replace(/<\/body\s*>/i, bar + "</body>");
  else out += bar;
  return out;
}

export function browseErrorPage(message, pageUrl) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Couldn't load that page</title></head>
<body style="font-family:system-ui,sans-serif;background:#fff8ec;color:#2e2118;padding:24px;line-height:1.5">
<h1 style="font-size:20px">Couldn't load that page here</h1>
<p>${String(message || "").replace(/</g, "&lt;")}</p>
<p style="word-break:break-all">${String(pageUrl || "").replace(/</g, "&lt;")}</p>
<p>Some sites (NYT Cooking is one) block every server-side fetch, so no in-app browser can clip them. Those still work from a desktop browser with the DinnerBoard Clip bookmarklet.</p>
<script>parent.postMessage({ source: "dinnerboard", type: "nav", url: ${JSON.stringify(pageUrl || "")} }, "*");</script>
</body></html>`;
}
