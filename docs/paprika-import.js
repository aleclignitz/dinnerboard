// GENERATED from tools/recipe-import/{unzip,paprika}.mjs by tools/recipe-import/build-board-parser.mjs - do not edit here.
(function(){
"use strict";
const { parseServes, parseMinutesText, ovenTemp, classify, cleanText } = window.RecipeImport;
// Minimal read-only ZIP reader for Paprika export files — just enough to
// walk .paprikarecipes / .paprikarecipe archives (which nest: an outer zip
// of per-recipe zips, each holding one JSON). Supports stored entries and,
// where the platform offers DecompressionStream (Chrome/Android, Safari
// 17+, Node 18+), deflated ones. No ZIP64 — Paprika exports are small.

function isZip(data) {
  return data && data.length > 3 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("This browser can't unpack that file (no decompression support). Try a current Chrome or Safari.");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function unzipEntries(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // End of central directory: scan the tail for its signature.
  let eocd = -1;
  const min = Math.max(0, data.length - 22 - 65536);
  for (let i = data.length - 22; i >= min; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("That file doesn't look like a ZIP archive.");
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const entries = [];
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const method = view.getUint16(off + 10, true);
    const size = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = decoder.decode(data.subarray(off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = data.subarray(start, start + size);
    entries.push({ name, data: method === 0 ? raw : method === 8 ? await inflateRaw(raw) : null });
  }
  return entries.filter((e) => e.data);
}

// Paprika export import: maps Paprika 3 recipe JSON (the shape inside
// .paprikarecipe / .paprikarecipes files, and what Paprika shares as JSON)
// onto a DinnerBoard recipe-box row, and extracts every recipe from an
// export file's bytes — Paprika nests zips (an outer archive of per-recipe
// archives, each holding one JSON), so extraction walks recursively.
// Saved rows use source "manual" like other imports; source_uid keeps the
// Paprika uid ("paprika:<uid>") for future dedupe.



function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return null; }
}

function parsePaprikaJson(obj) {
  if (!obj || typeof obj !== "object" || !obj.name || obj.ingredients == null) return null;
  const ingredients = String(obj.ingredients || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const steps = String(obj.directions || "").split(/\r?\n+/).map((s) => s.trim()).filter(Boolean);
  if (!ingredients.length) return null;
  const tags = Array.isArray(obj.categories) ? obj.categories.map((c) => cleanText(String(c))).filter(Boolean) : [];
  const { course, protein } = classify(String(obj.name), tags, ingredients, steps.length > 0);
  let total = parseMinutesText(obj.total_time);
  if (total == null) {
    const prep = parseMinutesText(obj.prep_time), cook = parseMinutesText(obj.cook_time);
    if (prep != null || cook != null) total = (prep || 0) + (cook || 0);
  }
  return {
    row: {
      source: "manual",
      source_uid: obj.uid ? "paprika:" + obj.uid : null,
      title: cleanText(obj.name),
      url: obj.source_url || null,
      description: cleanText(obj.description || "") || null,
      credit: cleanText(obj.source || "") || hostOf(obj.source_url),
      tags, course, protein,
      rating: Number(obj.rating) || null,
      rating_count: null,
      serves: parseServes(obj.servings),
      time_minutes: total,
      oven: ovenTemp(ingredients, steps),
      ingredients, steps,
      tip: cleanText(obj.notes || "")
    },
    image: null,
    confidence: "high",
    warnings: []
  };
}

async function extractPaprikaRecipes(data) {
  const found = [];
  const decoder = new TextDecoder();
  const walk = async (bytes) => {
    if (!bytes || !bytes.length) return;
    if (isZip(bytes)) {
      for (const entry of await unzipEntries(bytes)) await walk(entry.data);
      return;
    }
    const text = decoder.decode(bytes).trim();
    if (text.startsWith("{")) {
      try { const parsed = parsePaprikaJson(JSON.parse(text)); if (parsed) found.push(parsed); } catch { /* not recipe JSON */ }
    }
  };
  await walk(data);
  return found;
}

window.PaprikaImport = { parsePaprikaJson, extractPaprikaRecipes };
})();
