# Dinnerboard

A self-hosted fork of [Supper Board](https://github.com/weezerhunter/Supper-Board): a shared kitchen board for a household's meal plan, grocery list, and freezer/staples tracking. Each week, GitHub Actions fetch Tom Thumb's sale ad, draft a one-week dinner plan biased toward sale proteins, and build the grocery list.

The original project runs entirely inside a Claude artifact. This version uses infrastructure you control:

| Piece | Original | Here |
|---|---|---|
| Shared database | Claude artifact `db` | [Supabase](https://supabase.com) Postgres |
| Hosting | Claude artifact link | GitHub Pages (`docs/`) |
| Weekly automation | Claude scheduled tasks | Muse crons running the scripts locally (ad fetch stays on GitHub Actions) |
| Plan/recipe writing | Claude, in-artifact | Muse (Merlin), running the scripts locally — no Anthropic API (see [docs/muse-automation.md](docs/muse-automation.md)) |
| Sign-in / sharing | Claude account | Supabase Auth (magic link) |
| Shopping hand-off | Copy list button | Unchanged |

**Status: basic.** There is no Gmail order-check or Google Doc export; the grocery list is saved to the board behind **Copy list**.

## Weekly workflow

Two board **Settings** control the weekly cadence: **Plan day** (default Wednesday) is the day Muse drafts next week's plan, and **Delivery day** (default Thursday) is the day groceries arrive. The grocery list is always built the night before delivery, and the plan's first cook night is always the day after delivery (so there's time to put things away before cooking). The Tom Thumb ad fetch stays fixed to Wednesday morning regardless of these settings, since that's when the ad actually publishes. The plan and grocery jobs now run **locally under Muse** (the household's Muse agent), not in GitHub Actions: Muse crons run the same scripts daily, check these settings themselves, and Muse answers the scripts' model calls itself through a local file queue — **nothing calls the Anthropic API anymore** (see [docs/muse-automation.md](docs/muse-automation.md)). Changing either day only requires editing Settings on the board. Every job first checks `settings/automation.enabled` in Supabase, which the **Settings** tab's automation switch sets. It is **off by default**, and when off no job runs at all.

| Time (CDT) | Runner | What happens | Model calls |
|---|---|---|---|
| 6:00 AM Wed | GitHub Actions (`fetch-weekly-ad.yml`) | Fetches this week's Tom Thumb ad and writes it to `ads/current` | None — coupon cleanup is keyword-only (`FLIPP_CLAUDE=0`) |
| ~7:00 AM daily | Muse cron | Promotes a due draft every day; on the configured **plan day** also writes next week's plan (delivery day + 1 through 6 days later) with sale-biased protein picks | Muse answers: 1 plan call, then 1 to 3 review calls per cook night |
| ~11:40 PM daily | Muse cron | On the night before the configured **delivery day**, applies swaps, merges ingredients, and builds the grocery list and coupons-to-clip (or builds it earlier when you press **Confirm plan & build list now**) | Muse answers: 1 pantry-trim call, plus 1 to 3 review calls per swapped meal |
| Every 15 min, 6 AM–10:30 PM | Muse cron | Picks up board requests left in `settings/museRequest` (manual draft, build-list-now, meal replacements) and runs the matching job | Muse answers, as above |

For example, to plan on Friday with delivery on Saturday (and cooking starting Sunday), set **Plan day** to Friday and **Delivery day** to Saturday on the Settings tab.

### 1. Weekly ad (6:00 AM)

```
Flipp JSON ──► normalize ──► ads/current  (coupon cleanup is keyword-only; no model call)
   │ fails (no flyer, expired, blocked, bad shape)
   ▼
Playwright scraper ──► [Muse: structure deal text, local runs only] ──► ads/current
   │ fails
   ▼
ads/current = { ok: false, error }   (job fails; the plan still runs without sale bias)
```

- **Primary: Flipp** ([scripts/fetch-flipp-ad.mjs](scripts/fetch-flipp-ad.mjs), [scripts/lib/flipp.mjs](scripts/lib/flipp.mjs)). Plain HTTP to Flipp's undocumented `backflipp.wishabi.com` endpoints, with no browser and no login. It picks the Tom Thumb "Weekly Ad" flyer for `TOM_THUMB_ZIP` that is current (or starts within 3 days) and rejects expired flyers. It then reads each item's details (price, "member price", "lb"/"ea", "2 for", limits), dedupes them, and sorts them by protein using keywords (no Claude).
- **Coupons:** keyword-based only. An optional model cleanup pass exists in the code but the workflow sets `FLIPP_CLAUDE=0`, so the ad fetch makes no model calls at all.
- **Fallback: Playwright** ([scripts/fetch-weekly-ad.mjs](scripts/fetch-weekly-ad.mjs)). It runs only if Flipp fails (Chromium is installed only then). It opens tomthumb.com with a saved session, reads the ad tiles, and has the model turn the raw text into structured JSON in batches of 60 — under the Muse setup this fallback only completes on a local Muse run (in GitHub Actions it fails fast, and the plan runs without sale bias). See [Fallback scraper](#fallback-scraper-playwright).
- **Safeguards:** a newer Flipp flyer is never replaced by an older one. If a fetch fails and the existing `ads/current` is still unexpired, it is kept. Otherwise `ok: false` is written, so expired deals are never used silently.

### 2. Plan draft (7:00 AM, plan day) - [scripts/plan-draft.mjs](scripts/plan-draft.mjs)

1. **Muse** drafts the one-week skeleton starting the day after delivery: dates, night type, and a target protein per cook night (using sale proteins from `ads/current` when `ok`). The default rhythm is cook every other night with leftovers between, and a flexible last night. Plans are one week because the weekly ad's fresh produce and sales don't last longer; guidelines can override the rhythm. Meals Muse dates outside the week are dropped.
2. For each cook night, [scripts/lib/recipePicker.mjs](scripts/lib/recipePicker.mjs) picks a recipe (see [How recipes get picked](#how-recipes-get-picked)): a deterministic Supabase query, then a **Muse** review of the shortlist.
3. The plan is saved as a draft on the board for review.

### 3. Review window and grocery list - [scripts/grocery-list.mjs](scripts/grocery-list.mjs)

The draft appears at about 7:00 AM on the configured plan day, so you have until about 11:40 PM the night before delivery to review it, replace meals you don't want (optionally with a note like "no fish"; the replacement is picked up by Muse's request watcher, usually within about 15 minutes during the day, and you can replace it again), and add quick-add groceries. The list is then built automatically. (GitHub cron only speaks UTC, so two runs are scheduled to cover daylight saving time; the one outside the 11 PM Chicago hour skips itself, and a second run never rebuilds a finished list.) Approval is not required: an unapproved plan is still built, with a note.

To build it sooner, press **Confirm plan & build list now** on the Plan or Tonight tab. That approves the plan and leaves Muse a request to build the list (usually within about 15 minutes during the day, ready for **Copy list for Muse**). **Rebuild list** does the same again if you change something afterwards. These buttons leave a request for Muse in `settings/museRequest` (picked up within about 15 minutes, 6 AM–10:30 PM) and need automation turned on.

What the list job does:

1. Finalizes any meal still marked for replacement (normally already done by the **Replace** button, which leaves Muse a request to run the replace-meal job). Replacements go through the same picker and Muse review.
2. Merges all recipe ingredients, then **Muse** trims the list against your staples and freezer so you only buy what's missing.
3. Adds quick adds, low staples and coupons-to-clip from `ads/current`, then saves the list to the board.

### Model usage summary

Every model call goes through [scripts/lib/claude.mjs](scripts/lib/claude.mjs), which is a provider switch: by default (`DINNERBOARD_LLM=muse`) each call is a file in a local queue that **Muse answers itself** — no Anthropic API, no per-token cost. (`DINNERBOARD_LLM=anthropic` restores the old direct-API path as an opt-in fallback; it's the only mode that reads `ANTHROPIC_API_KEY`.)

| Where | Purpose | Max tokens (per answer) |
|---|---|---|
| `fetch-weekly-ad.mjs` | Structure scraped ad text (fallback only, local runs) | 4000 per batch |
| `plan-draft.mjs` | Write the one-week plan skeleton | 8000 |
| `recipePicker.mjs` | Accept or reject a recipe shortlist, add thaw notes | 1000 |
| `recipePicker.mjs` | Free-form recipe, only when no dataset match is accepted | 2000 |
| `grocery-list.mjs` | Trim ingredients against pantry and freezer | 1500 |

## Repo layout

```
docs/                       The board, served as-is by GitHub Pages (no build step)
  index.html                  UI: markup, styles and script in one file
  config.js                   Supabase URL + publishable key
  supabase-adapter.js         Board <-> Supabase bridge, sign-in gate, realtime
  recipe-import.js            GENERATED web-import parser for the board (see tools/recipe-import/)
sql/schema.sql              `documents` + `recipes` tables, Row Level Security, realtime
sql/migrations/             Schema changes to run after schema.sql, in name order (e.g. the Recipe Box)
supabase/functions/dispatch-workflow/  RETIRED edge function (was: board -> GitHub Actions dispatch; the board leaves Muse requests in Supabase now)
supabase/functions/import-recipe/      Edge function that fetches + parses a recipe page for web imports
scripts/                    One entry script per job (all run by GitHub Actions unless noted)
  fetch-flipp-ad.mjs          Primary ad source: Flipp JSON -> ads/current
  fetch-weekly-ad.mjs         Fallback ad source: Playwright scraper + model (local Muse runs only)
  plan-draft.mjs              Promotes a due draft; drafts the next one-week plan
  replace-meal.mjs            Swaps in new recipes for meals marked Replace
  grocery-list.mjs            Finalizes swaps and builds the grocery list
  capture-tomthumb-session.mjs  Local: saves a Tom Thumb browser session for the fallback
  load-recipes.mjs            Local: loads a recipe staging file (NYT or Paprika) into Supabase
  rebuild-grocery-list.mjs    Local recovery: rebuilds the list for the active plan
  dev-test-picker.mjs         Local smoke test for the recipe picker
  dev-test-import.mjs         Local smoke test for the web recipe importer (fetch + parse, no writes)
scripts/lib/                Shared logic, one owner per concern:
  supabaseClient.mjs          Document reads/writes (same path model as the board)
  settings.mjs                Board Settings > env var > default; the automation switch
  planWindow.mjs              Dates, time zone, plan week and schedule windows
  recipePicker.mjs            Dataset query + Muse review, free-form fallback (pickRecipe)
  replaceMeals.mjs            Replacing meals marked swapOut
  groceryList.mjs             Pantry trim + order text (buildOrder)
  flipp.mjs                   Flipp client and ad normalizer
  claude.mjs                  LLM transport: Muse file queue (default) or Anthropic API (opt-in) + JSON parsing
tools/import_recipes.py     Converts an nyt-cooking-parser sqlite export into staging JSON
tools/import_paprika.py     Converts a Paprika .paprikarecipes export into staging JSON
tools/recipe-import/        Web importer: parse-recipe.mjs (source of truth), the DinnerBoard Clip bookmarklet, and the generator for its board/edge-function copies
test/                       Unit tests (Node's built-in runner, no network)
.github/workflows/          Scheduled jobs, replace-meal, and Tests (runs on every push)
```

### Design notes

- **One data model everywhere.** Every board document is a row in `documents` keyed by a `collection/id` path. The board (through the adapter) and the scripts (through `supabaseClient.mjs`) read and write the same paths, so there is no separate API layer.
- **The board is a single static page.** `docs/index.html` is edited directly. It keeps the original Supper Board's `window.claude.use("db")` interface, which `supabase-adapter.js` implements on Supabase. The adapter keeps one realtime channel and only refetches the document or collection that actually changed.
- **Scripts are thin.** Each entry script decides *whether* to run (automation switch, schedule window, plan status) and delegates the work to `scripts/lib`. Shared rules live in exactly one place: settings precedence and the automation gate (`settings.mjs`), dates and time zone (`planWindow.mjs`), recipe choice (`pickRecipe`), and the order list (`buildOrder`).
- **Settings live on the board.** Actions variables are only fallbacks, and secrets never live in Supabase documents.

## Setup

1. **Supabase:** create a project, run [sql/schema.sql](sql/schema.sql) in the SQL editor, then every file in [sql/migrations/](sql/migrations/) in name order, and enable realtime for `documents` (Database → Replication).
2. **Keys:** put the project URL and **publishable key** (`sb_publishable_...`) in [docs/config.js](docs/config.js); it is safe to commit because RLS restricts it. Keep the **secret key** (`sb_secret_...`) out of the repo; it goes only in Actions secrets (for the ad fetch) and the local `.env` Muse runs the jobs from.
3. **GitHub Pages:** Settings → Pages → Deploy from branch → `main` / `docs`. The site has no build step: edit `docs/` and commit.
4. **Actions secrets** (Settings → Secrets and variables → Actions): `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, and `TOM_THUMB_STORAGE_STATE` (fallback scraper only). No Anthropic key — nothing in Actions calls a model anymore. The plan/grocery jobs run from Muse's local clone, whose gitignored `.env` holds `SUPABASE_URL` + `SUPABASE_SECRET_KEY`.
5. **Settings are on the board, not in GitHub.** Planning guidelines, cook-time limit, store, order method, pickup window, substitutions, ZIP, store address, the plan day, the delivery day and the first-plan start date are edited from the board's **Settings** tab (see below). The optional Actions variables `PLAN_GUIDELINES`, `PLAN_MAX_COOK_MINUTES`, `STORE_NAME`, `ORDER_METHOD`, `PICKUP_WINDOW`, `SUBSTITUTION_RULES`, `TOM_THUMB_ZIP`, `TOM_THUMB_STORE_ADDRESS`, `PLAN_DAY` and `DELIVERY_DAY` still work as defaults; anything saved on the board wins.
6. **Board buttons run through Muse.** "Manually fetch weekly recipes from recipe box", "Replace this meal" and "Confirm plan & build list now" write a request to `settings/museRequest` in Supabase; Muse's request watcher (every 15 min, 6 AM–10:30 PM CT) runs the matching job locally and the board updates live. No function deployment is needed for them. (The old `dispatch-workflow` edge function, which started GitHub workflows from the board, is retired and unused; see [docs/muse-automation.md](docs/muse-automation.md).)
7. **Sign in** once on the deployed board via the magic-link prompt.
8. **Open the Settings tab** and follow **Get started** (below). No database seeding is needed.
9. **Test manually:** **Weekly ad fetch** in Actions has a **Dry run** checkbox that fetches from Flipp and writes nothing. For the plan/grocery jobs, ask Muse to run one, or run the script locally and answer its `.muse-queue` requests (see [docs/muse-automation.md](docs/muse-automation.md)).

## Feature requests (Muse tab)

The **Muse** tab has a live **Feature requests** box, built so anyone in the household (especially Shelby) can ask for changes to the board itself. A request lands in the Supabase `requests` collection; Muse checks the box every 30 minutes during the day (6 AM–10:30 PM CT), implements small, clear changes, tests them, pushes to `main` (GitHub Pages redeploys), and answers on the board with a status — **Requested / Muse is on it / Done / Needs a decision / Not doing** — plus a short reply saying what changed. Big or unclear asks are flagged as *Needs a decision* rather than guessed at, and every shipped change is reported to Alec. See [docs/muse-automation.md](docs/muse-automation.md).

## First use and the Settings tab

The board's **Settings** tab replaces manual database seeding:

1. **Load your recipes:** the automation never writes to the `recipes` table. Load the NYT dataset and/or a Paprika export once (or add more later) with the tools under **Recipe dataset** below; you can also add recipes one at a time on the **Recipe Box** tab. The Settings tab shows how many recipes are loaded, and **Manually fetch weekly recipes from recipe box** lets you draft this week's plan from them on demand instead of waiting for the plan day.
2. **Pick a start date:** nothing is planned before it. Leave it blank to start tomorrow. It only affects the first plan.
3. **Turn on automation:** off by default, so nothing runs until you switch it on. Automation is Muse's cue to run the weekly jobs; it no longer gates any API spending, because there is none.

Below the checklist are **Requests for the next plan** (meals to try, things to skip; Muse reads them before writing the next week) and **Cook-night ratings**. Then you can edit planning guidelines, longest cook time, grocery store, order method (delivery or pickup), pickup window, substitution rules, Tom Thumb ZIP and store address. Saved values apply to the next weekly run. **Clear all planned meals** (here, and at the bottom of the Plan tab) removes every planned meal; past meals and ratings are kept and the next weekly run drafts a fresh plan.

On the Shopping tab, **Add many at once** under Staples takes a pasted comma- or line-separated list and skips items already listed.

Staples and freezer items are managed on the Shopping tab; there is no need to insert them by hand.

## Recipe Box tab

- **Search** every recipe (NYT Cooking, your Paprika recipes and recipes you've added) by name, ingredient, tag or cookbook; filter by where it came from. Every word you type must match somewhere. Your own recipes are listed first.
- **Add to the plan:** open a recipe and pick a night, from tonight through the end of the next plan. That night's meal is replaced with the recipe (a night off becomes a cook night), and it shows a **Your pick** chip on the Plan tab. Picks in the next plan go on that plan's grocery list; if the list is already built, press **Rebuild list**. The current week's groceries are already bought, so add anything missing to the next order.
- **Add a recipe by hand:** name and ingredients are required; link, kind of dish, main protein, servings, time, steps, notes and tags are optional. Main dishes can also be picked by the weekly planner. Recipes added here can be deleted from their recipe sheet; imported recipes can't be changed from the board.
- **Import from the web (Paprika-style):** paste a recipe link into **Import from the web** at the top of the tab. The `import-recipe` Supabase Edge Function fetches the page server-side (recipe sites block browser fetches with CORS) and the shared parser (`tools/recipe-import/parse-recipe.mjs`) extracts the schema.org/Recipe data — title, ingredients, steps, time, servings, rating — falling back to microdata, then a best-guess scrape flagged as such. You always get an editable preview before anything is saved, with a duplicate check, and **Save & add to plan** drops the recipe straight onto a night. If a site blocks the server fetch (paywalls and bot walls do — NYT Cooking returns 403 to it), open the recipe in your browser and click the **DinnerBoard Clip** bookmarklet in the import section: it reads the recipe out of the page you're already viewing and hands it to the board. Imports save as `manual` recipes, so no migration is needed and the weekly planner treats them as your own recipes. Design notes: [docs/import-tool/DESIGN.md](docs/import-tool/DESIGN.md).

Search and manual adds need [sql/migrations/2026-11-16-recipe-box.sql](sql/migrations/2026-11-16-recipe-box.sql). Web imports by link also need the `import-recipe` edge function deployed (from a Supabase-logged-in machine: `npx supabase functions deploy import-recipe --no-verify-jwt --project-ref <ref>`); the bookmarklet works without it.

**Import from Paprika.** The Recipe Box takes Paprika export files directly: pick a `.paprikarecipes` / `.paprikarecipe` / `.json` file and the board unpacks it in the browser (Paprika nests zips — an outer archive of per-recipe archives, each holding one JSON; `tools/recipe-import/unzip.mjs` is a minimal reader, deflated entries via `DecompressionStream`), maps each recipe onto a box row (`tools/recipe-import/paprika.mjs`, reusing the shared parser's serves/time/oven/classify helpers, `source_uid` = `paprika:<uid>`), and either opens the preview (single recipe) or bulk-imports with a title/URL duplicate skip (several). Pasting a recipe's Paprika JSON into the link box works too.

**Browse & clip (the phone-friendly door, Paprika-style).** The Recipe Box also has an in-board browser: type a search or a site link and the page opens *inside* the board (full-screen overlay). The `import-recipe` function returns each page as JSON — sanitized (scripts/forms stripped) with links rewritten to board-navigated anchors — and the board renders it in a `srcdoc` iframe, fetching the next page on every tap. (v1 served the proxied HTML directly from the function; Supabase's gateway flattens function HTML responses to `text/plain` with a sandbox CSP, so pages showed as raw markup. JSON + srcdoc is the workaround.) Navigate to the recipe and tap **Clip this recipe** (the board's button, or the bar injected at the bottom of the page) and the page imports through the normal preview. Because the fetch is server-side, sites that block server fetches (NYT Cooking) get an explanation page instead — a web page can't carry a NYT sign-in the way Paprika's native app browser can, so NYT on a phone stays un-clippable in-board; those work via the desktop bookmarklet, or by sending the link to Muse, which can pull the recipe into the box with a real browser. For **NYT Cooking on Android** there is a third door: the **DinnerBoard Clip userscript** (`docs/dinnerboard-clip.user.js`, served from the board itself). Chrome for Android can't run bookmarklets, but script-capable browsers (Firefox for Android, Kiwi, Lemur) with Tampermonkey/Violentmonkey can run the same clip logic as a userscript — in the user's own signed-in browser, so NYT works exactly like Paprika's in-app browser. A Clip button appears on pages carrying recipe data; the hand-off to the board is the bookmarklet's hash/clipboard payload. Two more Android doors: a **Paste a link from the clipboard** button (one tap after copying a link in Chrome), and a **Web Share Target** — `docs/manifest.webmanifest` registers the board so Chrome's Share sheet offers DinnerBoard (add the board to the home screen first); the shared link lands in the same import flow.

## Plan tab

**List / Calendar toggle.** The Plan tab opens as the classic week-by-week list, or as a **Calendar**: a scrollable grid from six weeks back through eight weeks ahead that opens scrolled to the current week. Past weeks show what was actually cooked (history included), so looking back is easy; missed or travel weeks are just weeks with gaps. Tap any day for its panel — open the meal, or add an entry:

- **Inside the current or next plan**, adding a household night writes a real `simple` meal (below).
- **Further out**, the night is **pinned** (a doc in the `pins` collection, shown on the calendar with a gold dot). When Muse drafts that week, a pin on a date becomes that night's meal verbatim — kind `simple`, with its title/details/thaw — and the pin is consumed. Pins never block or corrupt a draft, and a pinned travel night ("sandwiches on the road") survives a skipped week.


- **Move a meal:** open any meal from today onward — including meals in the proposed next plan — and use **Move this meal**: nudge it a day earlier or later, or pick a night to move it to. If that night already has a meal, the two trade places; a night left empty by a push-back is a plain move. Thaw reminders travel with each meal. **Push back** still slides a meal and everything after it by 1–2 days.
- **Add a household night:** a simple named meal with no recipe behind it — taco night, frozen ribs reheat, pizza night. Give it a night, a name, and optionally one line of details ("ribs from the freezer, 300°F for 25 minutes") and a thaw note. It sits in the plan with a **Household** chip, can be moved and rated like any meal, and adds nothing to the grocery list. Muse's plan drafts can also propose `simple` nights (at most one a week).
### Local commands

```
npm test                              # unit tests (Node's built-in runner)
FLIPP_DRY_RUN=1 npm run fetch-flipp-ad   # fetch and summarize, no Supabase write
node --env-file=.env scripts/replace-meal.mjs <draft-meal-id>   # preview a new pick for one draft meal
node --env-file=.env scripts/rebuild-grocery-list.mjs           # recover the list for the active plan
```

On PowerShell, set the variable first: `$env:FLIPP_DRY_RUN='1'`. Other switches: `FLIPP_ENRICH=0` skips per-item detail requests, and `FLIPP_CLAUDE=0` skips the coupon cleanup.

## Flipp ad source

Flipp is an **undocumented third-party interface**, not an official API, so it could change or block requests without notice. That is why the Playwright scraper stays as an automatic fallback.

- **Location:** Flipp returns flyers per ZIP, not per store. To change location, set `TOM_THUMB_ZIP`. There is no nearest-store search; if the ZIP has no Tom Thumb flyer, the job fails over to the scraper.
- **Provenance:** `ads/current` records `source`, `zip`, `flyerId`, `validFrom`, `validTo` and `fetchedAt`.
- **Known limits:** some offers have no price (BOGO and mix-and-match deals) and appear as coupon-style entries with their terms. Some item names bundle several products. Protein sorting is keyword-based, so a few items may land in the wrong group. A small share of missed deals is acceptable here.
- **Checked:** a spot check of about 35 products against the official PDF found matching prices and dates. Access from a GitHub-hosted runner has not been verified; run the manual workflow to confirm.

## Fallback scraper (Playwright)

[scripts/fetch-weekly-ad.mjs](scripts/fetch-weekly-ad.mjs) scrapes tomthumb.com/weeklyad and writes the same `ads/current` shape. tomthumb.com's store picker blocks automated clicks, so you select the store **once by hand** and the saved session (cookies and localStorage) is reused headlessly.

**Capturing or refreshing the session:**

```
npm run capture-tomthumb-session
```

A real browser opens. In it: dismiss the cookie banner, open the top-left menu, click the store address, enter your ZIP, choose **In Store** if needed, click **Select** on your store, then press Enter in the terminal. The session is saved to `scripts/_tomthumb-storageState.json` (gitignored; never commit it). Copy its contents into the `TOM_THUMB_STORAGE_STATE` secret. Locally the scraper reads that file automatically.

**When to re-run it:** sessions expire. If the scraper writes `ok: false` with *"Saved session didn't land on the expected store"* or *"No Tom Thumb session found"*, capture again and update the secret. A failed ad is never a hard blocker: the plan and grocery list still run, just without sale bias.

## Recipe dataset

Recipes live in the Supabase `recipes` table. `source` says where each came from: `nyt` (ported from the sqlite db produced by the separate nyt-cooking-parser project), `paprika` (a Paprika app export) or `manual` (added on the Recipe Box tab). Each row has `title`, `url`, `description`, `credit` (cookbook or site, for Paprika), `tags`, `rating`, `rating_count`, a derived `course` (`entree` / `side` / `other`) and `protein` (`chicken` / `beef` / `pork` / `turkey` / `lamb` / `fish` / `vegetarian` / `null`), plus the board's recipe shape (`serves`, `time_minutes`, `oven`, `ingredients`, `steps`, `tip`). NYT rows keep their NYT ids; everything else gets ids from 2,000,000,000 up.

> If your `recipes` table predates `course`/`protein`, add them:
> ```sql
> alter table recipes add column if not exists course text not null default 'other';
> alter table recipes add column if not exists protein text;
> ```

To load or refresh the NYT dataset (re-running is safe; it upserts by `id`):

```
python tools/import_recipes.py <path-to-recipes.db> .recipes-staging.json
node --env-file=.env scripts/load-recipes.mjs .recipes-staging.json
```

To load or refresh a Paprika export (in Paprika: select recipes → Export → Paprika Recipe Format). Re-running is safe: rows match on Paprika's recipe uid, so edited recipes update in place. Paprika categories are sparse, so `course` and `protein` are inferred from categories, title and ingredients:

```
python tools/import_paprika.py "<export>.paprikarecipes" .paprika-staging.json
node --env-file=.env scripts/load-recipes.mjs .paprika-staging.json
```

Staging files and `.paprikarecipes` exports are gitignored (exports can contain cookbook recipes, so keep them out of a public repo). On a network that inspects TLS (Node errors with `unable to get local issuer certificate`), add `--use-system-ca` after `node`.

## How recipes get picked

For every cook night, [scripts/lib/recipePicker.mjs](scripts/lib/recipePicker.mjs) runs:

1. Muse drafts the plan skeleton with a target protein per cook night.
2. `pickCandidates` queries Supabase for up to 10 entrees matching the protein and `time_minutes <= PLAN_MAX_COOK_MINUTES`, excluding recipes used recently or earlier in the draft. Up to 3 slots go to your own recipes (Paprika and manual, no rating floor since they're mostly unrated); the rest are NYT recipes with `rating >= 4`. The order is deterministic (rating desc, id asc). If nothing matches, it relaxes the rating floor, then the time cap, then the protein.
3. Muse reviews the shortlist against guidelines, history, freezer and staples, preferring your own recipes when they fit equally well. It either accepts one (writing `details` and `thaw` instructions) or rejects the batch with a reason. On rejection those ids are excluded and it retries, up to 3 rounds.
4. If nothing is accepted, `generateFreeformRecipe` has Muse write a recipe from scratch, so a meal is never left without one.

`sourceRecipeId` is saved on each meal so future runs can exclude recipes already used.

## Credit

Design, data model, and the original planning workflow are from [Supper Board](https://github.com/weezerhunter/Supper-Board) by weezerhunter, MIT licensed. This repo re-implements its automation on different infrastructure; the board's look and data shape are unchanged.
