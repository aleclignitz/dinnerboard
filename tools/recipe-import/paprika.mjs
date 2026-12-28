// Paprika export import: maps Paprika 3 recipe JSON (the shape inside
// .paprikarecipe / .paprikarecipes files, and what Paprika shares as JSON)
// onto a DinnerBoard recipe-box row, and extracts every recipe from an
// export file's bytes — Paprika nests zips (an outer archive of per-recipe
// archives, each holding one JSON), so extraction walks recursively.
// Saved rows use source "manual" like other imports; source_uid keeps the
// Paprika uid ("paprika:<uid>") for future dedupe.
import { parseServes, parseMinutesText, ovenTemp, classify, cleanText } from "./parse-recipe.mjs";
import { unzipEntries, isZip } from "./unzip.mjs";

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return null; }
}

export function parsePaprikaJson(obj) {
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

export async function extractPaprikaRecipes(data) {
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
