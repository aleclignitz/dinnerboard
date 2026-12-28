// LLM transport for the automation scripts.
//
// DINNERBOARD_LLM=muse (the default): no Anthropic API. Each "ask" is written
// as a request file into a queue directory (.muse-queue/pending/) and the
// script waits for Muse (Merlin) — the household's Muse agent — to answer it
// with a response file (.muse-queue/responses/). Muse runs these scripts
// locally and answers the queue as the jobs proceed; see
// docs/muse-automation.md for the whole arrangement. This keeps every prompt
// and all the deterministic logic in the scripts unchanged: only the model
// behind askClaude changed, from a metered API call to the Muse subscription
// the household already has.
//
// DINNERBOARD_LLM=anthropic: the original direct Claude Messages API path,
// kept as an opt-in fallback. Requires ANTHROPIC_API_KEY. Never used by the
// GitHub Actions workflows anymore (their schedules are retired); in CI the
// muse provider fails fast instead of hanging, because no Muse is listening.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const PROVIDER = (process.env.DINNERBOARD_LLM || "muse").toLowerCase();
const QUEUE_DIR = process.env.MUSE_QUEUE_DIR || join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".muse-queue");
const QUEUE_TIMEOUT_MS = Number(process.env.MUSE_QUEUE_TIMEOUT_MS || 30 * 60 * 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function askViaMuseQueue({ system, prompt, maxTokens = 4000 }) {
  if (process.env.GITHUB_ACTIONS) {
    throw new Error("DINNERBOARD_LLM=muse: no Muse is listening in GitHub Actions. These jobs run locally under Muse now (see docs/muse-automation.md).");
  }
  const pendingDir = join(QUEUE_DIR, "pending");
  const responseDir = join(QUEUE_DIR, "responses");
  mkdirSync(pendingDir, { recursive: true });
  mkdirSync(responseDir, { recursive: true });
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const reqPath = join(pendingDir, `${id}.json`);
  const resPath = join(responseDir, `${id}.json`);
  writeFileSync(reqPath, JSON.stringify({ id, createdAt: new Date().toISOString(), system, prompt, maxTokens }, null, 2));
  console.log(`[muse-queue] waiting for Muse to answer ${id} (queue: ${QUEUE_DIR})`);
  const deadline = Date.now() + QUEUE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(resPath)) {
      const res = JSON.parse(readFileSync(resPath, "utf-8"));
      rmSync(resPath, { force: true });
      rmSync(reqPath, { force: true });
      if (res.error) throw new Error(`Muse queue answer failed: ${res.error}`);
      return res.text || "";
    }
    await sleep(2000);
  }
  rmSync(reqPath, { force: true });
  throw new Error(`Muse queue timed out after ${Math.round(QUEUE_TIMEOUT_MS / 60000)} minutes waiting for an answer to ${id}. Is Muse running this job?`);
}

async function askAnthropic({ system, prompt, maxTokens = 4000 }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("Missing ANTHROPIC_API_KEY");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: prompt }]
    })
  });
  if (!res.ok) throw new Error(`Claude API error ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.stop_reason === "max_tokens") {
    console.warn("Claude reply was cut off by max_tokens - response is likely truncated/incomplete.");
  }
  return json.content.map((block) => block.text || "").join("");
}

export async function askClaude(args) {
  return PROVIDER === "anthropic" ? askAnthropic(args) : askViaMuseQueue(args);
}

// Claude sometimes wraps JSON replies in ```/```json fences despite being
// told not to - strip those before parsing instead of failing on them.
// A closing fence may be missing if the reply got cut off by max_tokens.
export function parseClaudeJson(raw) {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) return JSON.parse(fenced[1]);
  const opened = raw.match(/```(?:json)?\s*([\s\S]*)/i);
  const text = opened ? opened[1] : raw;
  try {
    return JSON.parse(text);
  } catch (err) {
    return repairTruncatedJson(text);
  }
}

// Best-effort recovery for a reply cut off mid-element by max_tokens: walk
// the text tracking string/nesting state, find the last point where a value
// was fully complete, truncate there, and close any still-open brackets -
// using the bracket stack as it stood AT that point, not at end of text.
function repairTruncatedJson(text) {
  const stack = [];
  let inString = false;
  let escape = false;
  let lastSafeIndex = -1;
  let lastSafeStack = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') {
        inString = false;
        lastSafeIndex = i;
        lastSafeStack = stack.slice();
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      stack.push(ch);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
      lastSafeIndex = i;
      lastSafeStack = stack.slice();
    } else if (ch === ",") {
      lastSafeIndex = i - 1;
      lastSafeStack = stack.slice();
    }
  }
  if (lastSafeIndex < 0 || !lastSafeStack || lastSafeStack.length === 0) {
    throw new Error("Could not repair truncated JSON reply");
  }
  let truncated = text.slice(0, lastSafeIndex + 1);
  for (let i = lastSafeStack.length - 1; i >= 0; i--) {
    truncated += lastSafeStack[i] === "{" ? "}" : "]";
  }
  return JSON.parse(truncated);
}
