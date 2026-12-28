// Generates the two deployed copies of the shared recipe parser from the
// single source of truth, tools/recipe-import/parse-recipe.mjs:
//
//   node tools/recipe-import/build-board-parser.mjs
//
//   -> docs/recipe-import.js                          (classic script: window.RecipeImport)
//   -> supabase/functions/import-recipe/parse-recipe.js  (ESM copy for Deno)
//
// Run it after editing parse-recipe.mjs and commit all three files together.
import { readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import { fileURLToPath } from "url";

const root = dirname(fileURLToPath(import.meta.url)) + "/../..";
const src = readFileSync(root + "/tools/recipe-import/parse-recipe.mjs", "utf-8");

const exported = [...src.matchAll(/^export function (\w+)/gm)].map((m) => m[1]);
if (!exported.includes("parseRecipeHtml")) throw new Error("parseRecipeHtml not found in parser source");

const header = "// GENERATED from tools/recipe-import/parse-recipe.mjs by tools/recipe-import/build-board-parser.mjs - do not edit here.\n";

writeFileSync(root + "/supabase/functions/import-recipe/parse-recipe.js", header + src);
console.log("wrote supabase/functions/import-recipe/parse-recipe.js");

const board = header +
  "(function(){\n\"use strict\";\n" +
  src.replace(/^export function /gm, "function ") +
  "\nwindow.RecipeImport = { " + exported.join(", ") + " };\n})();\n";
writeFileSync(root + "/docs/recipe-import.js", board);
console.log("wrote docs/recipe-import.js");

// Same treatment for the browse-proxy page builder (edge function only).
const proxySrc = readFileSync(root + "/tools/recipe-import/proxy-html.mjs", "utf-8");
writeFileSync(root + "/supabase/functions/import-recipe/proxy-html.js",
  "// GENERATED from tools/recipe-import/proxy-html.mjs by tools/recipe-import/build-board-parser.mjs - do not edit here.\n" + proxySrc);
console.log("wrote supabase/functions/import-recipe/proxy-html.js");

// Paprika import for the board: unzip + paprika mapping in one classic
// script. The parser helpers come from window.RecipeImport (loaded first).
const stripModule = (code) => code
  .replace(/^import .*$/gm, "")
  .replace(/^export async function /gm, "async function ")
  .replace(/^export function /gm, "function ");
const unzipSrc = readFileSync(root + "/tools/recipe-import/unzip.mjs", "utf-8");
const paprikaSrc = readFileSync(root + "/tools/recipe-import/paprika.mjs", "utf-8");
const paprikaBoard = "// GENERATED from tools/recipe-import/{unzip,paprika}.mjs by tools/recipe-import/build-board-parser.mjs - do not edit here.\n" +
  "(function(){\n\"use strict\";\n" +
  "const { parseServes, parseMinutesText, ovenTemp, classify, cleanText } = window.RecipeImport;\n" +
  stripModule(unzipSrc) + "\n" + stripModule(paprikaSrc) +
  "\nwindow.PaprikaImport = { parsePaprikaJson, extractPaprikaRecipes };\n})();\n";
writeFileSync(root + "/docs/paprika-import.js", paprikaBoard);
console.log("wrote docs/paprika-import.js");
