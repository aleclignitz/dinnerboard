import test from "node:test";
import assert from "node:assert/strict";
import { parseRecipeHtml, parseIsoDuration, parseMinutesText, parseServes, flattenInstructions } from "../tools/recipe-import/parse-recipe.mjs";

const ld = (obj) => `<html><head><script type="application/ld+json">${JSON.stringify(obj)}</script></head><body><h1>x</h1></body></html>`;

test("JSON-LD in @graph: full recipe normalizes to a recipes-table row", () => {
  const html = ld({ "@context": "https://schema.org", "@graph": [
    { "@type": "WebPage", name: "ignore me" },
    { "@type": "Recipe", name: "Weeknight Chicken Thighs", description: "Crispy & easy.",
      author: { "@type": "Person", name: "Test Cook" }, image: ["https://example.com/a.jpg"],
      recipeYield: "4 servings", totalTime: "PT50M", prepTime: "PT10M", cookTime: "PT40M",
      recipeCategory: ["Dinner"], keywords: "weeknight, sheet pan",
      aggregateRating: { ratingValue: "4.7", ratingCount: 231 },
      recipeIngredient: ["1 1/2 lb chicken thighs", "2 garlic cloves, minced", "1 tsp paprika"],
      recipeInstructions: [
        { "@type": "HowToSection", name: "Cook", itemListElement: [
          { "@type": "HowToStep", text: "Heat oven to 425°F." },
          { "@type": "HowToStep", text: "Roast 40 minutes." } ] } ] }
  ]});
  const got = parseRecipeHtml(html, "https://example.com/chicken");
  assert.equal(got.confidence, "high");
  assert.equal(got.row.title, "Weeknight Chicken Thighs");
  assert.equal(got.row.protein, "chicken");
  assert.equal(got.row.course, "entree");
  assert.equal(got.row.serves, 4);
  assert.equal(got.row.time_minutes, 50);
  assert.equal(got.row.rating, 4.7);
  assert.equal(got.row.rating_count, 231);
  assert.equal(got.row.credit, "Test Cook");
  assert.equal(got.row.oven, "425°F");
  assert.deepEqual(got.row.steps, ["Heat oven to 425°F.", "Roast 40 minutes."]);
  assert.equal(got.image, "https://example.com/a.jpg");
});

test("string instructions + totalTime fallback to prep+cook", () => {
  const html = ld({ "@type": "Recipe", name: "Tomato Soup", prepTime: "PT15M", cookTime: "PT30M",
    recipeIngredient: ["1 can tomatoes", "1 onion"], recipeInstructions: "Chop onion.\nSimmer everything." });
  const got = parseRecipeHtml(html, "https://example.com/soup");
  assert.equal(got.row.time_minutes, 45);
  assert.deepEqual(got.row.steps, ["Chop onion.", "Simmer everything."]);
  assert.equal(got.row.protein, "vegetarian");
});

test("durations, serves and instruction flattening", () => {
  assert.equal(parseIsoDuration("PT1H30M"), 90);
  assert.equal(parseIsoDuration("P0DT0H20M0S"), 20);
  assert.equal(parseMinutesText("1 hour 15 minutes"), 75);
  assert.equal(parseMinutesText("60-70 minutes"), 70);
  assert.equal(parseServes(["Serves 6", "6"]), 6);
  assert.deepEqual(flattenInstructions([{ "@type": "HowToStep", text: "1. Mix." }, "Bake."]), ["Mix.", "Bake."]);
});

test("heuristic fallback is low confidence when there is no structured data", () => {
  const html = `<html><body><h1>Grandma Beans</h1>
    <ul><li>2 cups beans</li><li>1 tsp salt</li><li>4 cups water</li></ul>
    <ol><li>Soak overnight.</li><li>Simmer 2 hours.</li><li>Season and serve.</li></ol></body></html>`;
  const got = parseRecipeHtml(html, "https://example.com/beans");
  assert.equal(got.confidence, "low");
  assert.equal(got.row.title, "Grandma Beans");
  assert.equal(got.row.ingredients.length, 3);
});

test("non-recipe page returns null", () => {
  assert.equal(parseRecipeHtml("<html><body><p>hello</p></body></html>", "https://example.com"), null);
});

import { buildBrowsePage, browseErrorPage } from "../tools/recipe-import/proxy-html.mjs";

test("browse page: strips scripts/forms, turns links into board-navigated anchors, injects the clip bar", () => {
  const html = `<html><head><script src="https://x.example/app.js"></script><link rel="stylesheet" href="/s.css"></head>
<body><form action="/login"><input type="password"></form>
<a href="/recipes/soup" onclick="steal()">Soup</a>
<a href="https://other.example/cake">Cake</a>
<a href="#local">Jump</a>
<img src="img/soup.jpg" srcset="img/soup@2x.jpg 2x">
<script>track()</script><p>Boil water.</p></body></html>`;
  const out = buildBrowsePage(html, "https://blog.example/post");
  assert.ok(!/<script src=/.test(out), "external script stripped");
  assert.ok(!/track\(\)/.test(out), "inline script stripped");
  assert.ok(!/<form/.test(out), "form wrapper stripped");
  assert.ok(!/onclick/.test(out), "event handlers stripped");
  assert.ok(out.includes('data-dburl="https://blog.example/recipes/soup"'), "relative link becomes a board-navigated anchor");
  assert.ok(out.includes('data-dburl="https://other.example/cake"'), "absolute link becomes a board-navigated anchor");
  assert.ok(out.includes('href="#local"'), "in-page anchors are left alone");
  assert.ok(out.includes('src="https://blog.example/img/soup.jpg"'), "images point at their original absolute URL");
  assert.ok(!/srcset/.test(out), "srcset dropped");
  assert.ok(out.includes('id="db-clip"'), "clip bar injected");
  assert.ok(out.includes('"clip"') && out.includes('"goto"') && out.includes('"ready"'), "bar posts clip/goto/ready messages to the board");
});

test("browse error page explains the block and names the URL", () => {
  const out = browseErrorPage("HTTP 403", "https://cooking.nytimes.com/recipes/1");
  assert.ok(out.includes("cooking.nytimes.com"));
  assert.ok(out.includes("HTTP 403"));
});
