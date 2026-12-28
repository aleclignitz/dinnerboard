// GENERATED from tools/recipe-import/parse-recipe.mjs by tools/recipe-import/build-board-parser.mjs - do not edit here.
(function(){
"use strict";
// DinnerBoard web recipe importer — shared parser (PROTOTYPE, see docs/import-tool/DESIGN.md)
//
// One pure, zero-dependency module used in three places:
//   1. In the board (docs/index.html) to parse pasted / bookmarklet-clipped recipes
//   2. In the Supabase Edge Function (Deno) to parse a page it fetched server-side
//   3. In Node tests (test/recipeImport.test.mjs)
//
// Input: raw page HTML (or a parsed JSON-LD object). Output: a row in the exact
// shape of the Supabase `recipes` table (see sql/schema.sql + the Recipe Box
// migration), plus import metadata (confidence + warnings) for the preview UI.
//
// Strategy, in order — the same order Paprika uses:
//   1. schema.org/Recipe JSON-LD  (what WordPress recipe plugins, Serious Eats,
//      NYT Cooking, BBC Good Food, etc. embed for Google — by far the most reliable)
//   2. schema.org microdata (itemprop=...) — older sites
//   3. Heuristic DOM scrape (h1 + the longest plausible ingredient/instruction lists)
//      — always flagged low-confidence so the preview UI asks the user to check it.

// ---------------------------------------------------------------- durations / numbers

/** "PT1H30M" / "PT45M" / "P0DT2H" -> minutes, or null. */
function parseIsoDuration(text) {
  if (!text || typeof text !== "string") return null;
  const m = text.match(/^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if (!m) return null;
  const mins = (parseFloat(m[1] || 0) * 1440) + (parseFloat(m[2] || 0) * 60) + parseFloat(m[3] || 0) + (parseFloat(m[4] || 0) / 60);
  return mins ? Math.round(mins) : null;
}

/** "1 hour 30 minutes" / "45 min" / "60-70 minutes" -> minutes (mirrors import_paprika.py). */
function parseMinutesText(text) {
  if (!text) return null;
  if (typeof text === "number") return Math.round(text) || null;
  const iso = parseIsoDuration(String(text).trim());
  if (iso) return iso;
  const t = String(text).toLowerCase();
  const hours = t.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/);
  const mins = t.match(/(\d+)(?:\s*-\s*(\d+))?\s*(?:m|min|mins|minute|minutes)\b/);
  if (hours || mins) {
    let total = hours ? parseFloat(hours[1]) * 60 : 0;
    if (mins) total += parseInt(mins[2] || mins[1], 10);
    return Math.round(total) || null;
  }
  const bare = t.match(/^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/);
  return bare ? (parseInt(bare[2] || bare[1], 10) || null) : null;
}

/** "4 servings" / ["4", "4 portions"] / 4 -> 4, or null.
 *  A yield that names a vessel ("1 pot", "2 loaves") is not a serving count. */
function parseServes(yieldValue) {
  const first = Array.isArray(yieldValue) ? yieldValue[0] : yieldValue;
  if (first == null) return null;
  if (typeof first === "number") return Math.round(first) || null;
  const s = String(first).trim();
  if (!/^\d+(?:\s*-\s*\d+)?$/.test(s) && !/\b(serv\w*|yield|portions?|people|persons?|makes)\b/i.test(s)) return null;
  const m = s.match(/\d+/);
  return m ? parseInt(m[0], 10) || null : null;
}

// ---------------------------------------------------------------- text helpers

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": " " };
function cleanText(s) {
  if (s == null) return "";
  let t = String(s)
    .replace(/<[^>]*>/g, " ")                       // strip any embedded tags
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&[a-z#0-9]+;/gi, (e) => ENTITIES[e.toLowerCase()] ?? e)
    .replace(/\s+/g, " ")
    .trim();
  return t;
}
const dedupe = (items) => { const seen = new Set(), out = []; for (const i of items) { const k = i.toLowerCase(); if (i && !seen.has(k)) { seen.add(k); out.push(i); } } return out; };

// ---------------------------------------------------------------- JSON-LD extraction

function* walkJsonLd(node) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const n of node) yield* walkJsonLd(n); return; }
  const types = [].concat(node["@type"] || []).map((t) => String(t).toLowerCase());
  if (types.includes("recipe")) yield node;
  for (const key of ["@graph", "mainEntity", "itemListElement"]) if (node[key]) yield* walkJsonLd(node[key]);
}

/** Pull every <script type="application/ld+json"> block out of raw HTML and parse it. */
function extractJsonLdRecipes(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    try { for (const r of walkJsonLd(JSON.parse(m[1].trim()))) out.push(r); } catch { /* one bad block must not sink the rest */ }
  }
  return out;
}

// ---------------------------------------------------------------- normalization

/** HowToStep / HowToSection / plain strings / single string -> flat step strings. */
function flattenInstructions(instructions) {
  if (!instructions) return [];
  if (typeof instructions === "string") {
    return dedupe(instructions.split(/\r?\n+/).map(cleanText).filter(Boolean).map((s) => s.replace(/^(?:step\s*)?\d+\s*[.):]\s*/i, "")));
  }
  const out = [];
  for (const item of [].concat(instructions)) {
    if (typeof item === "string") out.push(cleanText(item));
    else if (item && typeof item === "object") {
      if (Array.isArray(item.itemListElement)) out.push(...flattenInstructions(item.itemListElement)); // HowToSection
      else if (item.text) out.push(cleanText(item.text));
      else if (item.name && item.itemListElement) out.push(...flattenInstructions(item.itemListElement));
    }
  }
  return dedupe(out.map((s) => s.replace(/^(?:step\s*)?\d+\s*[.):]\s*/i, "")).filter(Boolean));
}

function imageUrl(image) {
  const first = Array.isArray(image) ? image[0] : image;
  if (!first) return null;
  if (typeof first === "string") return first;
  return first.url || first.contentUrl || null;
}

function authorName(author) {
  const first = Array.isArray(author) ? author[0] : author;
  if (!first) return "";
  return typeof first === "string" ? first : (first.name || "");
}

/** schema.org Recipe object -> DinnerBoard `recipes` row (+ image, kept aside until the image migration lands). */
function normalizeJsonLdRecipe(raw, pageUrl) {
  const ingredients = dedupe([].concat(raw.recipeIngredient || []).map(cleanText).filter(Boolean));
  const steps = flattenInstructions(raw.recipeInstructions);
  const total = parseMinutesText(raw.totalTime) ?? (() => {
    const p = parseMinutesText(raw.prepTime), c = parseMinutesText(raw.cookTime);
    return (p || c) ? (p || 0) + (c || 0) : null;
  })();
  const keywords = dedupe(String(raw.keywords || "").split(",").map(cleanText).filter(Boolean));
  const categories = dedupe([].concat(raw.recipeCategory || []).map(cleanText).filter(Boolean));
  const tags = dedupe([...categories, ...keywords]).slice(0, 12);
  const title = cleanText(raw.name) || "Untitled recipe";
  const { course, protein } = classify(title, tags, ingredients, steps.length > 0);
  const rating = raw.aggregateRating ? Number(raw.aggregateRating.ratingValue) || null : null;
  return {
    row: {
      source: "manual",               // v1: no migration needed — RLS already allows 'manual'. v2: 'web'.
      source_uid: null,               // v2: 'web:' + sha256(normalized URL) for dedupe/upsert
      title,
      url: pageUrl || cleanText(raw.url) || null,
      description: cleanText(raw.description) || null,
      credit: authorName(raw.author) || hostOf(pageUrl) || null,
      tags, course, protein,
      rating, rating_count: raw.aggregateRating ? Number(raw.aggregateRating.ratingCount) || null : null,
      serves: parseServes(raw.recipeYield),
      time_minutes: total,
      oven: ovenTemp(ingredients, steps),
      ingredients, steps,
      tip: ""
    },
    image: imageUrl(raw.image)
  };
}

function hostOf(url) { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } }

/** "425°F" / "200°C" in steps -> the board's free-text oven field, else "". */
function ovenTemp(ingredients, steps) {
  const m = [...steps, ...ingredients].join(" ").match(/\b(\d{3})\s?°\s?([FC])\b/);
  return m ? `${m[1]}°${m[2]}` : "";
}

// ---------------------------------------------------------------- classification
// Ported (trimmed) from tools/import_paprika.py so web imports are picked by the
// weekly planner exactly like Paprika imports: course + protein are inferred
// from categories/tags, then title, then ingredients.

const PROTEIN_WORDS = [
  ["fish", ["fish", "seafood", "salmon", "tuna", "cod", "halibut", "trout", "snapper", "branzino", "swordfish", "tilapia", "mackerel", "sardines?", "shrimp", "prawns?", "scallops?", "clams?", "mussels?", "crab", "lobster", "squid", "calamari", "octopus"]],
  ["chicken", ["chicken", "drumsticks?", "wings?"]],
  ["turkey", ["turkey"]],
  ["lamb", ["lamb", "merguez"]],
  ["pork", ["pork", "bacon", "pancetta", "prosciutto", "guanciale", "ham", "sausages?", "chorizo", "kielbasa", "andouille", "pepperoni", "salami"]],
  ["beef", ["beef", "steaks?", "flank", "skirt steak", "brisket", "short ribs?", "sirloin", "rib-?eye", "chuck", "burgers?", "meatballs?", "meat ?loaf", "bolognese", "ground meat"]]
];
const NOT_A_PROTEIN = /\b(fish sauce|(chicken|beef|fish|bone|turkey) (stock|broth|bouillon)|bacon fat|chicken fat|schmaltz|(cauliflower|cabbage|celery|mushroom|portobello|tofu|squash|eggplant)\s+steaks?)\b/i;
const wordRe = (words) => new RegExp("\\b(" + words.join("|") + ")\\b", "i");
const PROTEIN_RES = PROTEIN_WORDS.map(([name, words]) => [name, wordRe(words)]);
const ENTREE_TITLE = /\b(pasta|noodles?|ramen|udon|soba|spaghetti|rigatoni|linguine|lasagna|orecchiette|bucatini|gnocchi|risotto|curry|stew|chili|soup|pozole|tacos?|tostadas?|burritos?|enchiladas?|quesadillas?|bowls?|stir[- ]fry|fried rice|pizza|pot ?pie|sandwich(es)?|burgers?|frittata|casserole|skewers?|kebabs?|dumplings?)\b/i;
const SWEET_TITLE = /\b(cookies?|cakes?|brownies?|muffins?|scones?|pie|tart|pudding|ice cream|granola|pancakes?|waffles?|smoothie|cocktail|syrup|cobbler|crisp)\b/i;
const SIDE_TITLE = /\b(salad|slaw|potatoes|fries|rice|beans|greens|veggies|vegetables)\b/i;

function proteinIn(text) { const t = String(text).replace(new RegExp(NOT_A_PROTEIN, "gi"), ""); for (const [name, rx] of PROTEIN_RES) if (rx.test(t)) return name; return null; }

function classify(title, tags, ingredients, hasSteps) {
  const cats = tags.map((t) => t.toLowerCase());
  if (cats.some((c) => c === "vegetarian" || c === "vegan")) return { course: courseFor(title, cats, "vegetarian", hasSteps), protein: "vegetarian" };
  let protein = null;
  for (const c of cats) { const hit = PROTEIN_RES.find(([n]) => n === c || (c === "seafood" && n === "fish")); if (hit) { protein = hit[0]; break; } }
  protein = protein || proteinIn(title) || ingredients.map(proteinIn).find(Boolean) || null;
  if (!protein && !ingredients.some((l) => /\b(anchov\w*|fish sauce|oyster sauce|(chicken|beef|fish|bone|turkey) (stock|broth|bouillon)|gelatin|lard|worcestershire)\b/i.test(l))) protein = ingredients.length ? "vegetarian" : null;
  return { course: courseFor(title, cats, protein, hasSteps), protein };
}
function courseFor(title, cats, protein, hasSteps) {
  if (!hasSteps) return "other";
  if (cats.some((c) => ["dessert", "desserts", "baking", "breakfast", "appetizer", "appetizers", "snacks", "drinks", "sauces"].includes(c))) return "other";
  if (ENTREE_TITLE.test(title)) return "entree";
  if (protein && protein !== "vegetarian") return "entree";
  if (SWEET_TITLE.test(title)) return "other";
  if (cats.some((c) => c.includes("side") || c === "salad" || c === "salads") || SIDE_TITLE.test(title)) return "side";
  return "other";
}

// ---------------------------------------------------------------- microdata + heuristic fallbacks

/** Very small microdata scrape: itemprop spans in document order. Good enough for the preview; flagged medium confidence. */
function extractMicrodataRecipe(html, pageUrl) {
  // Prefer a machine-readable datetime/content attribute over the display text
  // ("PT2H30M" beats "2 hours 30 mins" - both parse, but the attribute is exact).
  const grab = (prop) => [...html.matchAll(new RegExp(`<[^>]+itemprop=["']${prop}["']([^>]*)>([\\s\\S]*?)</`, "gi"))].map((m) => {
    const dt = (m[1].match(/datetime=["']([^"']+)["']/) || m[1].match(/content=["']([^"']+)["']/) || [])[1];
    return dt || cleanText(m[2]);
  }).filter(Boolean);
  const title = grab("name")[0];
  if (!title) return null;
  const ingredients = dedupe([...grab("recipeIngredient"), ...grab("ingredients")]);
  const steps = dedupe(grab("recipeInstructions"));
  if (!ingredients.length) return null;
  const { course, protein } = classify(title, grab("recipeCategory"), ingredients, steps.length > 0);
  return { row: { source: "manual", source_uid: null, title, url: pageUrl || null, description: grab("description")[0] || null, credit: hostOf(pageUrl) || null, tags: dedupe(grab("recipeCategory")), course, protein, rating: null, rating_count: null, serves: parseServes(grab("recipeYield")[0]), time_minutes: parseMinutesText(grab("totalTime")[0]), oven: ovenTemp(ingredients, steps), ingredients, steps, tip: "" }, image: null };
}

/** Last resort: first <h1> + the two longest list blocks. Low confidence by design. */
function extractHeuristicRecipe(html, pageUrl) {
  const title = cleanText((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || "");
  const lists = [...html.matchAll(/<(?:ul|ol)[^>]*>([\s\S]*?)<\/(?:ul|ol)>/gi)]
    .map((m) => [...m[1].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((li) => cleanText(li[1])).filter(Boolean))
    .filter((items) => items.length >= 3)
    .sort((a, b) => b.join(" ").length - a.join(" ").length);
  if (!title || lists.length < 1) return null;
  const looksLikeIngredients = (items) => items.filter((i) => /^[\d¼½¾⅓⅔]/.test(i) || /\b(cup|tbsp|tsp|oz|lb|g|ml|can|cloves?)\b/i.test(i)).length >= items.length / 2;
  const ingList = lists.find(looksLikeIngredients) || lists[0];
  const stepList = lists.find((l) => l !== ingList) || [];
  const { course, protein } = classify(title, [], ingList, stepList.length > 0);
  return { row: { source: "manual", source_uid: null, title, url: pageUrl || null, description: null, credit: hostOf(pageUrl) || null, tags: [], course, protein, rating: null, rating_count: null, serves: null, time_minutes: null, oven: ovenTemp(ingList, stepList), ingredients: ingList, steps: stepList, tip: "" }, image: null };
}

// ---------------------------------------------------------------- entry point

/**
 * Parse a full recipe page. Returns { row, image, confidence, warnings } or null
 * when nothing recipe-like was found. `confidence`: high = JSON-LD, medium =
 * microdata, low = heuristic — the preview UI shows low-confidence imports with
 * every field editable and a "check this one carefully" banner.
 */
function parseRecipeHtml(html, pageUrl) {
  if (!html || typeof html !== "string") return null;
  const warnings = [];
  const jsonLd = extractJsonLdRecipes(html);
  if (jsonLd.length) {
    const { row, image } = normalizeJsonLdRecipe(jsonLd[0], pageUrl);
    if (!row.ingredients.length) warnings.push("No ingredients in the page's structured data — add them in the preview.");
    if (!row.steps.length) warnings.push("No steps in the page's structured data — add them in the preview.");
    if (jsonLd.length > 1) warnings.push(`Page had ${jsonLd.length} recipes; imported the first (“${row.title}”).`);
    return { row, image, confidence: "high", warnings };
  }
  const micro = extractMicrodataRecipe(html, pageUrl);
  if (micro) return { ...micro, confidence: "medium", warnings: ["Parsed from page microdata, not structured recipe data — check amounts and steps."] };
  const heur = extractHeuristicRecipe(html, pageUrl);
  if (heur) return { ...heur, confidence: "low", warnings: ["No structured recipe data on this page — this is a best-guess scrape. Check every field."] };
  return null;
}

window.RecipeImport = { parseIsoDuration, parseMinutesText, parseServes, cleanText, extractJsonLdRecipes, flattenInstructions, normalizeJsonLdRecipe, ovenTemp, classify, extractMicrodataRecipe, extractHeuristicRecipe, parseRecipeHtml };
})();
