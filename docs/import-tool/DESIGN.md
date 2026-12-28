# DinnerBoard Web Recipe Importer — Design

**Status:** Built (Dec 27, 2026) — board UI, shared parser, bookmarklet and the `import-recipe` Edge Function are implemented as designed below (Phases 1 + 2). Phase 3 (image column, `source='web'`, Android share target) remains future work. Live test results are in the repo commit message / README.
**Repo:** https://github.com/aleclignitz/dinnerboard · **Board:** https://aleclignitz.github.io/dinnerboard/
**Goal:** Paprika-style clipping — see a recipe on any website, get it into the Recipe Box in two taps, and from there onto a night in the weekly plan — without hand-typing the current “Add a recipe by hand” form.

---

## 1. What Paprika actually does (and what we copy)

Paprika’s importer isn’t magic scraping. In order, it:

1. Reads the page’s **schema.org/Recipe JSON-LD** — the structured block almost every modern recipe site embeds for Google (WordPress recipe plugins, Serious Eats, NYT Cooking, BBC Good Food, King Arthur, etc.). That block already contains title, ingredients, steps, times, servings, rating, image and source URL, cleanly separated.
2. Falls back to **microdata / a heuristic scrape** when there’s no JSON-LD.
3. Shows a **preview you can edit before saving** — nothing goes straight into the book unchecked.
4. Offers three entry points for the same import: an in-app browser, a **bookmarklet / share extension** for pages you’re already viewing, and paste-a-URL.

We copy all four ideas, sized to DinnerBoard’s stack: a static GitHub Pages page + Supabase, no build step, no app to install.

## 2. Where DinnerBoard stands today (audit)

| Piece | Today | Consequence for this design |
|---|---|---|
| Recipe storage | Supabase `recipes` table: `title, url, description, credit, tags, course, protein, rating, rating_count, serves, time_minutes, oven, ingredients[], steps[], tip` | The importer’s output shape already exists — a normalized JSON-LD recipe maps onto it almost 1:1 (table in §5) |
| Board adds | Recipe Box → “Add a recipe by hand” form; `window.dinnerboard.addRecipe()` inserts with `source='manual'` | **RLS only permits board inserts/deletes where `source='manual'`** — so a v1 importer needs *no migration at all* if it saves as `manual` |
| Planner | `recipePicker.mjs` reserves 3 of 10 shortlist slots for non-NYT (“your own”) recipes, no rating floor | Web imports saved as `manual` automatically get planner preference — no picker changes needed |
| Bulk import | `tools/import_paprika.py` → staging JSON → `scripts/load-recipes.mjs` (secret key, local only) | Its `course`/`protein` inference is the house logic — the web parser **ports it** instead of inventing a second classifier |
| Server code | One Supabase Edge Function (`dispatch-workflow`) that verifies the user’s session token, then acts | The URL fetcher follows this exact pattern (§7) |
| Plan placement | Recipe Box search → open recipe → pick a night (`placeRecipe()`) | Import preview ends with the same sheet, so “Save & add to plan” is a reuse, not new code |
| Images | `recipes` has **no image column**; the board is text-only | v1 drops the photo (keeps the URL in the prototype row for later); images are a Phase 3 migration, not a blocker |

## 3. Recommendation at a glance

**One parser, three doors in.** All three entry points feed the same parser and the same editable preview, and all save through the existing `addRecipe()` path:

```
  ┌─ Door A: Paste a URL ─────► Supabase Edge Function ─┐
  │   (in the Recipe Box)       fetches + parses server- │  parsed recipe
  │                             side (no CORS problem)   │  (row + confidence
  ├─ Door B: Bookmarklet ─────► parses JSON-LD in your ──┤  + warnings)
  │   “DinnerBoard Clip”        tab, hands it to the     │
  │                             board via #fragment /    ▼
  │                             clipboard          ┌──────────────┐   save    ┌────────────┐
  └─ Door C: Paste a recipe ──► board parses it ──►│ Preview sheet │ ────────► │  recipes   │
      (board paste listener)    locally            │  (edit all)   │           │  table     │
                                                   └──────────────┘           └─────┬──────┘
                                                    “Save & add to plan” ─────────┘
                                                     opens the existing night picker
```

Why this shape:

- **Paste-a-URL can’t work from the board alone.** Recipe sites don’t send CORS headers, so `fetch()` from `aleclignitz.github.io` is blocked for most of them. Paprika solves this with a native app; we solve it with a tiny Edge Function — the same infrastructure pattern as `dispatch-workflow`, deployed on the Supabase project DinnerBoard already has. No new accounts, no third-party CORS proxy (those are unreliable and would see every URL).
- **The bookmarklet covers what the fetcher can’t:** paywalled, Cloudflare-walled or login-only pages (NYT Cooking is the obvious one) — your browser already loaded the page, so the bookmarklet reads the JSON-LD straight out of the tab. Zero credentials are touched; it only reads the recipe block.
- **Door C is the universal fallback** and costs almost nothing: the board already needs the parser for Door B, so accepting a paste of `dinnerboard-recipe:…` (from the bookmarklet’s clipboard path) or of raw page JSON-LD gives a manual escape hatch for weird sites and for phones.

**Prototype status:** the shared parser is written and tested — `tools/recipe-import/parse-recipe.mjs`, tests in `test/recipeImport.test.mjs` (5/5 passing: `@graph` JSON-LD, HowToSection flattening, ISO-8601 durations, prep+cook fallback, heuristic fallback, non-recipe rejection). The bookmarklet source is at `tools/recipe-import/bookmarklet.js`. What remains is wiring (§9 phases).

## 4. The three doors, in detail

### 4.1 Door A — Paste a URL (Recipe Box)

New first section on the Recipe Box tab, above Search:

```
┌ Import from the web ─────────────────────────────────┐
│ [ Paste a recipe link…                    ] [Import] │
│  Works on most recipe sites. Or drag this to your    │
│  bookmarks bar: [ DinnerBoard Clip ]                 │
└──────────────────────────────────────────────────────┘
```

Flow: paste URL → board calls `window.dinnerboard.importFromUrl(url)` (new adapter method → Edge Function) → preview sheet opens (§6). Errors are specific, never generic: *“That site blocked the fetch — open the recipe and use DinnerBoard Clip instead”* (403/Cloudflare), *“No recipe found on that page”* (parsed, no JSON-LD/heuristic hit), *“That link doesn’t look like a web page”* (validation).

### 4.2 Door B — “DinnerBoard Clip” bookmarklet

Source: `tools/recipe-import/bookmarklet.js` (kept unminified in the repo; the board serves a minified `javascript:` version as a draggable link — generated at build-by-hand time and pasted into `index.html`, since there’s no build step).

- Finds the first schema.org/Recipe JSON-LD in the page (handles `@graph`).
- Small payload (< ~6 KB encoded): opens `…/dinnerboard/#box-import=<base64url>` — the board decodes it on load and opens the preview.
- Large payload: copies `dinnerboard-recipe:{…}` to the clipboard and opens `#box-import`; the board’s paste listener (§4.3) picks it up on Ctrl/Cmd+V, and the import section prompts “Recipe copied — paste it here.”
- If a page has no JSON-LD, the bookmarklet sends a capped slice of the page HTML instead, and the board runs the microdata/heuristic fallbacks locally. Confidence is shown in the preview either way.

### 4.3 Door C — Paste listener + Android share (later)

- A `paste` handler on the Recipe Box import input: if the pasted text starts with `dinnerboard-recipe:`, or parses as JSON-LD/a URL, route it to import instead of treating it as a URL string.
- **Phase 3, Android share target:** add a PWA `manifest.webmanifest` with a `share_target` (GET, `url`/`text` params) pointing at `#box-import`. On Android — your usual device — that makes DinnerBoard appear in Chrome’s Share sheet, which is Paprika’s mobile flow exactly. Caveat to verify at build time: Chrome requires an installable PWA (icons + a service worker) before the share target registers; the service worker can be a 10-line pass-through, but it’s the one genuinely new moving part, which is why this is Phase 3, not Phase 1.

## 5. Parser design (`parse-recipe.mjs`)

Pure JS, zero dependencies, no DOM — so the identical file runs in the board, in Deno (Edge Function) and in Node tests. Extraction order, with the confidence the preview displays:

| Tier | Source | Confidence | Notes |
|---|---|---|---|
| 1 | JSON-LD `@type: Recipe` (incl. `@graph`, `mainEntity`) | **High** | The normal case on modern sites |
| 2 | Microdata (`itemprop=name/recipeIngredient/…`) | Medium | Older/plugin-less sites |
| 3 | Heuristic: first `<h1>` + longest ingredient-like/step-like lists | **Low** | Preview banner: “best-guess scrape — check every field” |

Normalization to the existing `recipes` row:

| schema.org | `recipes` column | Rule |
|---|---|---|
| `name` | `title` | tags stripped, whitespace collapsed |
| page URL | `url` | the URL you imported from, not the canonical in the JSON |
| `description` | `description` | first value, plain text |
| `author` / site host | `credit` | author name if present, else hostname (e.g. `seriouseats.com`) |
| `recipeCategory` + `keywords` | `tags` | merged, deduped, capped at 12 |
| `recipeIngredient[]` | `ingredients[]` | verbatim strings, deduped — **never re-parsed**, so grocery-list merging keeps working as it does for Paprika rows |
| `recipeInstructions` | `steps[]` | HowToStep/HowToSection flattened, leading “1.” numbering stripped |
| `totalTime`, else `prepTime+cookTime` | `time_minutes` | ISO-8601 (`PT1H30M`) and text (“60-70 minutes”) both handled |
| `recipeYield` | `serves` | first integer found |
| `aggregateRating` | `rating`, `rating_count` | straight copy |
| first `NNN°F/C` in steps | `oven` | matches the board’s existing free-text oven field |
| *(inferred)* | `course`, `protein` | **Ported from `tools/import_paprika.py`**: fish-first protein word order, “fish sauce / chicken stock” exclusions, entree/side/other title rules — so a web import is classified identically to a Paprika import of the same dish |
| `image` | — (Phase 3: `image_url`) | parser returns it alongside the row today; v1 discards it on save |

Warnings travel with the result (e.g. “Page had 3 recipes; imported the first”, “No ingredients in the structured data”) and render in the preview — silent partial imports are the main way tools like this lose trust.

## 6. Preview sheet (the part that makes it feel like Paprika)

Reuses the existing recipe-sheet styling and the `boardRecipe()` shape. Opens automatically after any door delivers a recipe:

- Header: title (editable), source site + link, confidence chip (Structured data ✓ / Best-guess scrape ⚠) and any warnings.
- Facts row, all editable: course (auto-guessed, dropdown), protein (auto-guessed, dropdown), serves, total minutes.
- Ingredients and steps as editable line lists (add/remove/retype) — same one-per-line convention as the hand form, so no new editing model to learn.
- **Duplicate guard:** before saving, check `recipes` for the same normalized `url`, then for a near-identical title. On a hit: “You already have *Chicken Marbella* (added Nov 3) — [Open it] [Save anyway]”. v1 checks client-side against search results; Phase 3 makes it exact via `source_uid`.
- Buttons: **[Save to Recipe Box]** and **[Save & add to plan ▾]** — the second saves, then opens the existing night picker (`placeRecipe()`), ending with the board’s current guidance (rebuild the list if it’s already built, etc.). That’s the whole “on the fly … and weekly design” loop in one flow: *see recipe → clip → it’s on Thursday*.

## 7. Edge Function: `supabase/functions/import-recipe/`

Only needed for Door A. Modeled line-for-line on `dispatch-workflow`:

- `POST { url }` or `POST { html }` (the latter reserved for a future clipper that sends page HTML; v1 is URL-only).
- **Auth first:** verify the caller’s Supabase session token exactly as `dispatch-workflow` does; reject anonymous calls. This is what stops the function becoming a free public proxy.
- **Fetch guards (SSRF):** `http/https` only; reject private/loopback/link-local hosts and non-standard ports; max 5 redirects, re-validating each hop; 10 s timeout; 2 MB body cap; `Content-Type` must be HTML; a plain browser User-Agent (some sites 403 obvious bots — and the error message routes the user to the bookmarklet when that happens).
- **No writes, no storage:** it parses with the same `parse-recipe.mjs` logic (copied into the function folder at deploy time — Deno can’t import from `tools/`, and with no build step a checked-in copy + a test that the two files match is the honest pattern) and returns `{ row, image, confidence, warnings }`. The **board** does the saving after the user confirms the preview, through the existing RLS-checked `addRecipe()`. The function never sees the service-role key.
- Deploy: `supabase functions deploy import-recipe --no-verify-jwt` (JWT is verified in-code, same as the existing function). No new secrets.

## 8. Data changes

**v1: none.** Imported recipes save as `source='manual'`, `credit=<site/author>`. Search filters label them “Added by you”, which is true enough, and the planner already prefers them.

**Phase 3 migration** (`sql/migrations/2026-12-27-web-imports.sql`, draft):

```sql
alter table recipes add column if not exists image_url text;
-- 'web' becomes a first-class source alongside 'manual'
-- (insert/delete policies extended to source in ('manual','web'),
--  search_recipes ordering already prefers non-nyt rows)
-- dedupe: source_uid = 'web:' || sha256(normalized_url) with the existing
-- unique index on source_uid doing the work; re-importing a URL updates
-- the row in place, like Paprika re-imports do via load-recipes.mjs
```

Board changes riding along: `SRC` gains `web: "From the web"`, a “From the web” search filter chip, and `addRecipe()` gains a source parameter.

## 9. Build order

**Phase 1 — Clip without a server (no migration, no deploy beyond Pages)**
1. Land `tools/recipe-import/parse-recipe.mjs` + tests (done in prototype).
2. Board: import section on Recipe Box (URL box present but wired to Door C messaging), paste listener, `#box-import=` fragment handler, preview sheet, duplicate check, save + save-and-place.
3. Board: draggable “DinnerBoard Clip” bookmarklet link in the import section.
→ *Result: full Paprika flow for any page you can open in a browser, desktop and phone.*

**Phase 2 — Paste-a-URL (one Edge Function)**
4. `supabase/functions/import-recipe/` (parser copy + match test), adapter method `importFromUrl()`, wire the URL box, specific error routing to the bookmarklet.
→ *Result: paste a link, done — for the ~majority of sites that don’t bot-wall server fetches.*

**Phase 3 — Polish**
5. Migration above (`source='web'`, `image_url`, URL dedupe), recipe photos in search results/sheet.
6. PWA manifest + minimal service worker + Android share target.
7. Optional: “Import” field also accepts a Paprika share link / NYT Cooking collection URL as a plain URL (no special-casing expected — they’re just pages with JSON-LD; verify at build time).

## 10. Failure modes & how the design answers them

| Failure | Answer |
|---|---|
| Site blocks the server fetch (403 / Cloudflare / paywall) | Error names the fix: use DinnerBoard Clip on the page you can already see |
| Page has no structured data | Heuristic tier, low-confidence banner, fully editable preview — never a silent bad save |
| Page contains several recipes (roundups) | Import the first, warn, link the original — a roundup picker is explicitly out of scope for v1 |
| Recipe already in the box | Duplicate guard (§6) before save |
| Huge/ hostile page | Size cap, timeout, text-only rendering — the board already escapes everything (`esc()`); imported HTML is never rendered as HTML |
| Imported recipe is junk | It’s a normal `manual` recipe: deletable from its sheet today, same as hand-added ones |
| Copyright | Personal household use of a recipe you opened, stored in your own database with the source link credited — same posture as the existing Paprika/NYT imports; staging exports already stay out of the public repo for this reason |

## 11. Decisions for Alec

1. **Photos:** skip in v1 (board is text-only today) or jump straight to the Phase 3 image column? *Recommendation: skip — keeps v1 migration-free.*
2. **Re-importing the same URL:** warn-and-stop (v1) vs. update-in-place (needs Phase 3 `source_uid`). *Recommendation: warn in v1, update-in-place in Phase 3.*
3. **First build slice:** Phase 1 (bookmarklet + paste, works everywhere incl. paywalls) or Phase 2 first (paste-a-URL, less new UI on the phone)? *Recommendation: Phase 1 — it’s the only door that works on NYT Cooking and on your phone browser with no server deploy.*

---

### Prototype files in this change

- `tools/recipe-import/parse-recipe.mjs` — the shared parser (§5), working
- `tools/recipe-import/bookmarklet.js` — DinnerBoard Clip source (§4.2), working logic, needs the board-side fragment handler to land
- `test/recipeImport.test.mjs` — parser tests, 5/5 passing (`npm test` picks them up with the rest)
