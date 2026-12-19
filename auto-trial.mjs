// Re-post the user's best-performing reels as Instagram TRIAL reels, one per run.
// Ranks own reels by views (then shares), skips ones already re-posted (posted.json),
// walks down from most viral to less successful.
// Usage:
//   node auto-trial.mjs --list        -> show ranking, publish nothing
//   node auto-trial.mjs --next        -> show what the next run would post, publish nothing
//   node auto-trial.mjs --yes         -> publish the next one as a trial reel
// Env: IG_TOKEN, IG_USER_ID (from .env locally, or from CI secrets)
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

const V = "v27.0";
const here = dirname(fileURLToPath(import.meta.url));
const envPath = join(here, ".env");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const { IG_TOKEN, IG_USER_ID } = process.env;
if (!IG_TOKEN || !IG_USER_ID) throw new Error("IG_TOKEN / IG_USER_ID missing");
const mode = process.argv[2] || "--next";
const statePath = join(here, "posted.json");
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { posted: [] };
const done = new Set(state.posted.map(p => p.source_id));
const ours = new Set(state.posted.map(p => p.new_id));

async function graph(path, params = {}, method = "GET") {
  const url = new URL(path.startsWith("http") ? path : `https://graph.facebook.com/${V}/${path}`);
  const body = new URLSearchParams({ ...params, access_token: IG_TOKEN });
  const res = method === "GET" ? await fetch(url + (url.search ? "&" : "?") + body) : await fetch(url, { method, body });
  const json = await res.json();
  if (json.error) throw new Error(JSON.stringify(json.error));
  return json;
}

// 1. all own reels
let reels = [];
let page = await graph(`${IG_USER_ID}/media`, {
  fields: "id,caption,media_product_type,media_url,permalink,timestamp,like_count,comments_count",
  limit: "100",
});
for (;;) {
  reels.push(...page.data.filter(m => m.media_product_type === "REELS" && !ours.has(m.id)));
  if (!page.paging?.next) break;
  const r = await fetch(page.paging.next); page = await r.json();
  if (page.error) throw new Error(JSON.stringify(page.error));
}

// 2. rank by engagement (token has no insights permission): likes + 3x comments
for (const r of reels) r.score = (r.like_count || 0) + 3 * (r.comments_count || 0);
reels.sort((a, b) => b.score - a.score);
const skip = new Set(state.skip || []);
const queue = reels.filter(r => !done.has(r.id) && !skip.has(r.permalink));

const short = s => (s || "").replace(/\s+/g, " ").slice(0, 50);
if (mode === "--list") {
  reels.forEach((r, i) => console.log(
    `${String(i + 1).padStart(3)}. ${done.has(r.id) ? "[done] " : ""}score=${r.score} likes=${r.like_count ?? 0} ${r.timestamp?.slice(0, 10)} ${short(r.caption)}`));
  console.log(`\nTotal reels: ${reels.length}, left to trial: ${queue.length}`);
  process.exit(0);
}
const next = queue[0];
if (!next) { console.log("Nothing left to post."); process.exit(0); }
console.log(`Next: score=${next.score} likes=${next.like_count} ${next.permalink}\nCaption: ${short(next.caption)}...`);
if (mode !== "--yes") { console.log("\nNot published. Use --yes."); process.exit(0); }

// Post 3 trials a day (Instagram API trial cap ~3/day): triggers fire every 10-20 min;
// skip unless the last trial is at least MIN_GAP_MIN (default 475) minutes old.
const GAP = Number(process.env.MIN_GAP_MIN || 475);
const last = state.posted.map(p => Date.parse(p.at)).filter(Boolean).sort((a, b) => b - a)[0];
if (last && Date.now() - last < GAP * 60 * 1000 && !process.argv.includes("--force")) {
  console.log(`Skip: last trial posted ${Math.round((Date.now() - last) / 60000)} min ago.`);
  process.exit(0);
}
// Instagram trial-reel cap (subcode 2207078): wait before trying again.
if (state.blocked_until && Date.now() < Date.parse(state.blocked_until) && !process.argv.includes("--force")) {
  console.log(`Skip: Instagram trial-reel limit, retry after ${state.blocked_until}.`);
  process.exit(0);
}

// 3. download original, fix audio (AAC-LC 48k) + faststart, host temporarily on a
// GitHub release, create trial container from that public URL, publish, delete asset.
// (resumable upload ignores trial_params; IG can't fetch its own CDN url)
const REPO = process.env.HOST_REPO || "aviaperetz/ig-trial-reels";
const name = `r${next.id}.mp4`;
const tmpIn = join(tmpdir(), "in.mp4"), tmpOut = join(tmpdir(), name);
writeFileSync(tmpIn, Buffer.from(await (await fetch(next.media_url)).arrayBuffer()));
const sh = (cmd, a) => execFileSync(cmd, a, { stdio: ["ignore", "pipe", "inherit"] });
sh("ffmpeg", ["-y", "-v", "error", "-i", tmpIn, "-c:v", "copy", "-c:a", "aac", "-profile:a", "aac_low",
  "-b:a", "128k", "-ar", "48000", "-movflags", "+faststart", tmpOut]);
try { sh("gh", ["release", "view", "tmp", "-R", REPO]); }
catch { sh("gh", ["release", "create", "tmp", "-R", REPO, "--target", "main", "-t", "tmp", "-n", "temp video hosting"]); }
sh("gh", ["release", "upload", "tmp", tmpOut, "-R", REPO, "--clobber"]);
const videoUrl = `https://github.com/${REPO}/releases/download/tmp/${name}`;
let p;
try {
  const cr = await fetch(`https://graph.facebook.com/${V}/${IG_USER_ID}/media`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${IG_TOKEN}` },
    body: JSON.stringify({
      media_type: "REELS", video_url: videoUrl, caption: next.caption || "",
      trial_params: { graduation_strategy: "SS_PERFORMANCE" },
    }),
  });
  const c = await cr.json();
  if (c.error) throw new Error(JSON.stringify(c.error));
  let ok = false;
  for (let i = 0; i < 60; i++) {
    const s = await graph(c.id, { fields: "status_code,status" });
    if (s.status_code === "FINISHED") { ok = true; break; }
    if (s.status_code === "ERROR") throw new Error("Processing error: " + s.status);
    await new Promise(r => setTimeout(r, 10000));
  }
  if (!ok) throw new Error("Processing timed out");
  p = await graph(`${IG_USER_ID}/media_publish`, { creation_id: c.id }, "POST");
} catch (e) {
  if (String(e.message).includes("2207078")) {
    state.blocked_until = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
    writeFileSync(statePath, JSON.stringify(state, null, 2));
    console.log(`Instagram trial-reel limit reached; pausing until ${state.blocked_until}.`);
    process.exitCode = 0;
  } else throw e;
} finally {
  try { sh("gh", ["release", "delete-asset", "tmp", name, "-R", REPO, "-y"]); } catch {}
}
if (!p) process.exit(0);
delete state.blocked_until;
const info = await graph(p.id, { fields: "permalink" });
state.posted.push({ source_id: next.id, new_id: p.id, at: new Date().toISOString(), permalink: info.permalink });
writeFileSync(statePath, JSON.stringify(state, null, 2));
console.log("Published trial:", info.permalink);



