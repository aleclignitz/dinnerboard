# Automation under Muse (no Anthropic API)

Since Dec 27, 2026, DinnerBoard's weekly cycle — plan draft, grocery list,
meal replacements — runs **locally under Muse (Merlin)**, the household's
Muse agent, instead of GitHub Actions calling the Anthropic API. Same
scripts, same prompts, same Supabase data; only the model answering the
prompts changed, from a metered API key to the Muse subscription the
household already has. There is no `ANTHROPIC_API_KEY` in any workflow
anymore.

## How it works

```
Board button ──► documents: settings/museRequest {kind, status:"pending"}
                        │
        Muse cron (every 15 min, 06:00–22:30 CT) sees it
                        ▼
        Muse runs the script locally:  node --env-file=.env scripts/<job>.mjs
                        │
        script needs the model ──► .muse-queue/pending/<id>.json
                        │            (system + prompt, exactly as before)
        Muse answers as itself ──► .muse-queue/responses/<id>.json
                        ▼
        script writes the plan / list / replacement to Supabase,
        board updates live; Muse marks the request done
```

- **Transport:** `scripts/lib/claude.mjs` is now a provider switch.
  `DINNERBOARD_LLM=muse` (default) is the file queue above
  (`MUSE_QUEUE_DIR`, default `.muse-queue/` in the repo, gitignored;
  `MUSE_QUEUE_TIMEOUT_MS`, default 30 min). `DINNERBOARD_LLM=anthropic`
  keeps the old direct API path as an opt-in fallback and is the only mode
  that reads `ANTHROPIC_API_KEY`. In GitHub Actions the muse provider fails
  fast — no Muse is listening there — so a stray manual dispatch can't hang
  or spend.
- **Schedules (Muse crons, America/Chicago):**
  - `dinnerboard-plan-draft` — daily ~7:05 AM: runs `scripts/plan-draft.mjs`
    (promotes a due draft; drafts a new one only on the board's plan day).
  - `dinnerboard-grocery-list` — daily ~11:40 PM: runs
    `scripts/grocery-list.mjs` (builds only on the night before delivery).
  - `dinnerboard-muse-requests` — every 15 min, 06:00–22:30: picks up board
    requests (`settings/museRequest`) and draft meals marked for replacement.
  - The scripts still self-gate on the board's **Settings → Automation**
    switch and the plan/delivery days, exactly as before. Automation off =
    every run skips.
- **The weekly ad is unchanged in kind:** `fetch-weekly-ad.yml` still runs
  on GitHub (Wed 6:00 AM) because the Flipp fetch is deterministic — but
  with `FLIPP_CLAUDE=0`, so coupon cleanup is keyword-only and no Anthropic
  call happens there either. The Playwright fallback scraper needs a model
  to structure deal text; in GitHub it now fails fast, and the plan simply
  runs without sale bias (the documented failure mode). Run
  `scripts/fetch-weekly-ad.mjs` locally under Muse if the fallback is ever
  really needed.
- **Retired workflows:** `plan-draft.yml`, `grocery-list.yml` and
  `replace-meal.yml` keep `workflow_dispatch` for reference but have **no
  schedules** and no Anthropic secret. The board no longer calls the
  `dispatch-workflow` edge function; that function stays deployed but unused.
- **Board buttons** ("Manually fetch weekly recipes", "Confirm plan & build
  list now", "Replace this meal") now write `settings/museRequest` instead
  of dispatching GitHub. Expect minutes, not seconds: the request watcher
  polls every 15 minutes during the day.

## Running a job by hand

```bash
cd ~/workspace/projects/dinnerboard   # Muse's clone; .env lives here (gitignored)
node --env-file=.env scripts/plan-draft.mjs      # or grocery-list.mjs / replace-meal.mjs
# ...then answer any .muse-queue/pending/*.json by writing
# {"text": "<answer>"} to .muse-queue/responses/<id>.json
```

## Cost note

The old setup spent Anthropic API tokens on ~5–10 model calls a week (plan
skeleton, recipe reviews, pantry trim, coupon cleanup). Those calls now ride
on the Muse subscription. The trade-off is latency and locality: jobs run
when Muse is up and on the household's own schedule, not on GitHub's
always-on runners — which is why board-triggered jobs are "within ~15
minutes" rather than "within a minute or two".

## Feature requests (the board's Muse tab)

The board's Muse tab has a **Feature requests** box: anyone signed in
(built for Shelby) describes a change, and it lands in the Supabase
`requests` collection with `status: "new"`. A Muse cron
(`dinnerboard-feature-requests`, every 30 min, 06:00–22:30 CT) works the
box: small, clear changes to this repo are implemented, tested
(`npm test` + board syntax check), committed, pushed through the desktop
deploy path, verified live on GitHub Pages, and answered on the board
itself (`status: "done"` + a plain-words `reply`). Ambiguous, destructive,
schema/auth, or out-of-repo asks are never guessed at: they get
`status: "question"` with the question in `reply`, and Alec is asked in
chat. Every shipped change is also reported to Alec in chat, one line
each.
