import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readdirSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Point the queue at a temp dir before importing the module under test.
// GitHub Actions sets GITHUB_ACTIONS=true ambiently, and the queue provider
// (correctly) refuses to run there - clear it for the happy-path test; the
// CI-refusal test below sets it explicitly.
delete process.env.GITHUB_ACTIONS;
const dir = mkdtempSync(join(tmpdir(), "muse-queue-"));
process.env.MUSE_QUEUE_DIR = dir;
process.env.DINNERBOARD_LLM = "muse";
const { askClaude, parseClaudeJson } = await import("../scripts/lib/claude.mjs");

test("muse queue: askClaude returns the text Muse writes back", async () => {
  const answer = (async () => {
    // Act as Muse: wait for the request file, then write the response.
    const pending = join(dir, "pending");
    for (let i = 0; i < 50; i++) {
      try {
        const f = readdirSync(pending).find((x) => x.endsWith(".json"));
        if (f) {
          const id = f.replace(/\.json$/, "");
          mkdirSync(join(dir, "responses"), { recursive: true });
          writeFileSync(join(dir, "responses", `${id}.json`), JSON.stringify({ text: '{"ok":true}' }));
          return;
        }
      } catch { /* pending dir not created yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("request never appeared");
  })();
  const text = await askClaude({ system: "s", prompt: "p", maxTokens: 10 });
  await answer;
  assert.equal(text, '{"ok":true}');
  assert.deepEqual(parseClaudeJson(text), { ok: true });
});

test("muse queue: CI fails fast instead of hanging", async () => {
  process.env.GITHUB_ACTIONS = "true";
  await assert.rejects(() => askClaude({ system: "s", prompt: "p" }), /no Muse is listening/);
  delete process.env.GITHUB_ACTIONS;
});
