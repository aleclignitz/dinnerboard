// Local smoke test for the web recipe importer: fetches a recipe page the
// same way the import-recipe edge function does (browser UA, no cookies) and
// prints what the shared parser makes of it. No Supabase writes.
//
//   node scripts/dev-test-import.mjs https://www.eatingthaifood.com/thai-green-curry-recipe/
//   node scripts/dev-test-import.mjs https://cooking.nytimes.com/recipes/... --full
import { parseRecipeHtml } from "../tools/recipe-import/parse-recipe.mjs";

const url = process.argv[2];
const full = process.argv.includes("--full");
if (!url) { console.error("Usage: node scripts/dev-test-import.mjs <recipe-url> [--full]"); process.exit(1); }

const res = await fetch(url, {
  redirect: "follow",
  headers: {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml",
    "Accept-Language": "en-US,en;q=0.9"
  }
});
console.log(`HTTP ${res.status} ${res.statusText}  final-url: ${res.url}`);
const html = await res.text();
console.log(`page: ${(html.length / 1024).toFixed(0)} KB`);

const parsed = parseRecipeHtml(html, res.url || url);
if (!parsed) { console.log("RESULT: no recipe found on this page"); process.exit(2); }
const r = parsed.row;
console.log(`RESULT: confidence=${parsed.confidence} title="${r.title}"`);
console.log(`  course=${r.course} protein=${r.protein} serves=${r.serves} time=${r.time_minutes} rating=${r.rating} credit=${r.credit}`);
console.log(`  ingredients=${r.ingredients.length} steps=${r.steps.length} tags=[${r.tags.join(", ")}] image=${parsed.image ? "yes" : "no"}`);
for (const w of parsed.warnings) console.log(`  warning: ${w}`);
console.log(`  first ingredients: ${r.ingredients.slice(0, 3).join(" | ")}`);
console.log(`  first step: ${r.steps[0] || "(none)"}`);
if (full) console.log(JSON.stringify(parsed, null, 2));
