// Supabase Edge Function: fetches a recipe page server-side (the board can't —
// recipe sites don't send CORS headers) and returns the parsed recipe for the
// board's preview sheet. It never writes to the database: the board saves
// through its normal RLS-checked addRecipe() after the user confirms.
//
// Body: { url: "https://..." }  or  { html: "<page html>", url: "https://..." }
// Returns: { row, image, confidence, warnings }  (see tools/recipe-import/parse-recipe.mjs)
//
// Deploy (from a machine logged in to Supabase, e.g. the household desktop):
//   npx supabase functions deploy import-recipe --no-verify-jwt --project-ref <ref>
// JWT is verified in-code below, exactly like dispatch-workflow.
import { createClient } from "npm:@supabase/supabase-js@2";
// @ts-ignore: plain-JS sibling generated from tools/recipe-import/parse-recipe.mjs
import { parseRecipeHtml } from "./parse-recipe.js";
// @ts-ignore: plain-JS sibling generated from tools/recipe-import/proxy-html.mjs
import { buildBrowsePage, browseErrorPage } from "./proxy-html.js";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const MAX_BYTES = 2_500_000;
const TIMEOUT_MS = 10_000;

// SSRF guard: only public http(s) pages. Hostnames that are IP literals are
// checked against private/loopback/link-local ranges; every redirect hop is
// re-validated. (DNS-rebinding via a public hostname is out of scope for a
// household tool whose callers must already hold a valid session token.)
function blockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224) return true;
  }
  if (h.includes(":")) { // IPv6 literal
    if (h === "::1" || h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb") || h.startsWith("fc") || h.startsWith("fd")) return true;
  }
  return false;
}

function checkUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("That doesn't look like a valid link."); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only http(s) links can be imported.");
  if (u.port && u.port !== "80" && u.port !== "443") throw new Error("That link uses an unusual port, so it can't be imported.");
  if (blockedHost(u.hostname)) throw new Error("That link points at a private address, so it can't be imported.");
  return u;
}

async function fetchPage(start: URL): Promise<string> {
  let url = start;
  for (let hop = 0; hop <= 5; hop++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, {
        redirect: "manual",
        signal: ctrl.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9"
        }
      });
    } catch (e) {
      clearTimeout(timer);
      throw new Error((e as Error).name === "AbortError" ? "That site took too long to answer." : "Couldn't reach that site.");
    }
    clearTimeout(timer);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc || hop === 5) throw new Error("That link redirects too many times.");
      url = checkUrl(new URL(loc, url).toString());
      continue;
    }
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      throw new Error("That site blocked the import (it may need you signed in). Open the recipe in your browser and use the DinnerBoard Clip bookmarklet on the Recipe Box tab instead.");
    }
    if (!res.ok) throw new Error(`That site answered with an error (${res.status}).`);
    const type = res.headers.get("content-type") || "";
    if (!/text\/html|application\/xhtml/i.test(type)) throw new Error("That link isn't a web page.");
    const html = await res.text();
    if (html.length > MAX_BYTES) throw new Error("That page is unusually large, so it can't be imported this way — try the DinnerBoard Clip bookmarklet instead.");
    return html;
  }
  throw new Error("That link redirects too many times.");
}

// ---- Browse mode (Paprika-style in-board browser) ----
// The board POSTs { mode: "browse", url } with its session token and gets
// back a signed URL it can load in an iframe. Iframe navigations can't carry
// the session header, so browse URLs are HMAC-signed (key: the service role
// key, which never leaves the server) with a 30-minute expiry; every link
// inside a proxied page is re-signed for its own target. The proxy strips
// all scripts/forms, so nothing on a proxied page can run or post anywhere.
const BROWSE_TTL_MS = 30 * 60 * 1000;
const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function browseKey(): Promise<CryptoKey> {
  const secret = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "dinnerboard-browse";
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function signBrowseUrl(fnUrl: string, target: string): Promise<string> {
  const exp = Date.now() + BROWSE_TTL_MS;
  const sig = await crypto.subtle.sign("HMAC", await browseKey(), new TextEncoder().encode(`${target}|${exp}`));
  return `${fnUrl}?u=${encodeURIComponent(target)}&e=${exp}&t=${b64url(sig)}`;
}
async function verifyBrowse(reqUrl: URL): Promise<string | null> {
  const target = reqUrl.searchParams.get("u") || "";
  const exp = Number(reqUrl.searchParams.get("e") || 0);
  const sig = (reqUrl.searchParams.get("t") || "").replace(/-/g, "+").replace(/_/g, "/");
  if (!target || !exp || Date.now() > exp || !sig) return null;
  try {
    const bytes = Uint8Array.from(atob(sig.padEnd(Math.ceil(sig.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
    const ok = await crypto.subtle.verify("HMAC", await browseKey(), bytes, new TextEncoder().encode(`${target}|${exp}`));
    return ok ? target : null;
  } catch { return null; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  // Browse navigation (iframe): authenticated by the signed URL instead.
  if (req.method === "GET") {
    const target = await verifyBrowse(new URL(req.url));
    // Framing is allowed only from the board itself (X-Frame-Options can't
    // express a cross-origin allowance, so CSP frame-ancestors does it).
    const htmlHeaders = { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "frame-ancestors https://aleclignitz.github.io" };
    if (!target) return new Response(browseErrorPage("That browsing link has expired. Close this and open the browser again from the Recipe Box.", ""), { status: 401, headers: htmlHeaders });
    let page: string;
    try {
      page = await fetchPage(checkUrl(target));
    } catch (e) {
      return new Response(browseErrorPage((e as Error).message, target), { status: 200, headers: htmlHeaders });
    }
    const fnUrl = (Deno.env.get("SUPABASE_URL") || "") + "/functions/v1/import-recipe"; // public URL - req.url inside the function is the internal route
    // buildBrowsePage's sign callback is sync while HMAC signing is async,
    // so links are first rewritten to marker tokens, then each marker is
    // swapped for its signed proxy URL.
    const markers = new Map<string, string>();
    let n = 0;
    const out = buildBrowsePage(page, target, (u: string) => { const id = `__DBPROXY_${n++}__`; markers.set(id, u); return id; });
    let finalHtml = out;
    for (const [id, u] of markers) finalHtml = finalHtml.split(id).join(await signBrowseUrl(fnUrl, u));
    return new Response(finalHtml, { status: 200, headers: htmlHeaders });
  }

  if (req.method !== "POST") return json(405, { error: "POST only" });

  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return json(401, { error: "Sign in first" });
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_ANON_KEY")!);
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return json(401, { error: "Invalid session" });

  let url = "", html = "", mode = "";
  try { const body = await req.json(); url = String(body.url || ""); html = String(body.html || ""); mode = String(body.mode || ""); } catch { /* fall through */ }

  if (mode === "browse") {
    try {
      const target = checkUrl(url).toString();
      const fnUrl = (Deno.env.get("SUPABASE_URL") || "") + "/functions/v1/import-recipe"; // public URL - req.url inside the function is the internal route
      return json(200, { browseUrl: await signBrowseUrl(fnUrl, target) });
    } catch (e) {
      return json(422, { error: (e as Error).message || "Can't browse that link." });
    }
  }

  try {
    let pageUrl = "";
    if (html) {
      if (html.length > MAX_BYTES) return json(413, { error: "That page is too large to import." });
      pageUrl = url ? checkUrl(url).toString() : "";
    } else if (url) {
      pageUrl = checkUrl(url).toString();
      html = await fetchPage(new URL(pageUrl));
    } else {
      return json(400, { error: "Give me a recipe link to import." });
    }
    const parsed = parseRecipeHtml(html, pageUrl);
    if (!parsed) return json(422, { error: "No recipe found on that page. If the recipe is visible in your browser, use the DinnerBoard Clip bookmarklet on the Recipe Box tab instead." });
    return json(200, parsed);
  } catch (e) {
    return json(422, { error: (e as Error).message || "Import failed." });
  }
});
