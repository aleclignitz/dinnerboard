// DinnerBoard Clip — bookmarklet source (unminified; see DESIGN.md §4.2)
// Install: the board's Recipe Box shows a "DinnerBoard Clip" link — drag it to
// the bookmarks bar. Clicking it on any recipe page:
//   1. extracts the page's schema.org/Recipe JSON-LD right there in the tab
//      (so paywalled / bot-walled pages the server fetcher can't read still work,
//       because *you* already loaded the page)
//   2. opens DinnerBoard with the recipe in the URL fragment when it's small,
//      or on the clipboard (with a paste prompt) when it isn't
// DinnerBoard never sees a cookie or credential: the bookmarklet only reads
// the recipe JSON that's already in the page and hands it to your own board.
(() => {
  const BOARD = "https://aleclignitz.github.io/dinnerboard/#box-import";
  const find = (node) => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) { for (const n of node) { const r = find(n); if (r) return r; } return null; }
    const t = [].concat(node["@type"] || []).map((x) => String(x).toLowerCase());
    if (t.includes("recipe")) return node;
    for (const k of ["@graph", "mainEntity", "itemListElement"]) { const r = find(node[k]); if (r) return r; }
    return null;
  };
  let recipe = null;
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { recipe = find(JSON.parse(s.textContent)); } catch { /* keep looking */ }
    if (recipe) break;
  }
  const payload = JSON.stringify({ v: 1, kind: "dinnerboard-recipe", url: location.href, recipe, html: recipe ? undefined : document.documentElement.outerHTML.slice(0, 400000) });
  const encoded = btoa(unescape(encodeURIComponent(payload))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (encoded.length < 6000) { location.href = BOARD + "=" + encoded; return; }
  // Too big for a URL: clipboard hand-off, board listens for the paste.
  const done = () => { alert("Recipe copied — DinnerBoard is open, just paste (Ctrl/Cmd+V) and it'll import."); window.open(BOARD, "_blank"); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText("dinnerboard-recipe:" + payload).then(done, done);
  else { prompt("Copy this, then paste it into DinnerBoard's Recipe Box:", "dinnerboard-recipe:" + payload); window.open(BOARD, "_blank"); }
})();
