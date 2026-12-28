// ==UserScript==
// @name         DinnerBoard Clip
// @namespace    https://aleclignitz.github.io/dinnerboard
// @version      1.0
// @description  Clip the recipe on this page into DinnerBoard. The Android answer to the bookmarklet: runs in your own logged-in browser (NYT Cooking included), reads the page's recipe data, and hands it to your board. No cookies or credentials ever leave the page.
// @match        *://*/*
// @run-at       document-idle
// @noframes
// @grant        GM_registerMenuCommand
// ==/UserScript==
// DinnerBoard Clip as a userscript — same payload logic as
// tools/recipe-import/bookmarklet.js (keep the two in sync). Install via
// Tampermonkey or Violentmonkey in a script-capable Android browser
// (Firefox for Android, Kiwi, Lemur): open this file's URL and the manager
// offers to install it. A "Clip to DinnerBoard" button then appears on any
// page that carries recipe data; it's also in the manager's menu.
(function () {
  "use strict";
  const BOARD = "https://aleclignitz.github.io/dinnerboard/#box-import";

  const find = (node) => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) { for (const n of node) { const r = find(n); if (r) return r; } return null; }
    const t = [].concat(node["@type"] || []).map((x) => String(x).toLowerCase());
    if (t.includes("recipe")) return node;
    for (const k of ["@graph", "mainEntity", "itemListElement"]) { const r = find(node[k]); if (r) return r; }
    return null;
  };

  const pageRecipe = () => {
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { const r = find(JSON.parse(s.textContent)); if (r) return r; } catch { /* keep looking */ }
    }
    return null;
  };

  const clip = () => {
    const recipe = pageRecipe();
    const payload = JSON.stringify({ v: 1, kind: "dinnerboard-recipe", url: location.href, recipe, html: recipe ? undefined : document.documentElement.outerHTML.slice(0, 400000) });
    const encoded = btoa(unescape(encodeURIComponent(payload))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (encoded.length < 6000) { location.href = BOARD + "=" + encoded; return; }
    const done = () => { alert("Recipe copied — DinnerBoard is open, paste it into the Recipe Box link field and it'll import."); window.open(BOARD, "_blank"); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText("dinnerboard-recipe:" + payload).then(done, done);
    else { prompt("Copy this, then paste it into DinnerBoard's Recipe Box:", "dinnerboard-recipe:" + payload); window.open(BOARD, "_blank"); }
  };

  const addButton = () => {
    if (document.getElementById("db-clip-btn") || !pageRecipe()) return;
    const b = document.createElement("button");
    b.id = "db-clip-btn";
    b.textContent = "Clip to DinnerBoard";
    b.setAttribute("style", "position:fixed;right:14px;bottom:14px;z-index:2147483647;background:#B5322A;color:#FFF8F0;border:0;border-radius:999px;padding:12px 18px;font:700 15px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.35);cursor:pointer");
    b.addEventListener("click", clip);
    document.body.appendChild(b);
  };

  addButton();
  setTimeout(addButton, 2500); // some pages inject their recipe data late
  if (typeof GM_registerMenuCommand === "function") GM_registerMenuCommand("Clip to DinnerBoard", clip);
})();
