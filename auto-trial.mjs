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

const V = "v23.0";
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
const queue = reels.filter(r => !done.has(r.id));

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

// 3. download original, upload as trial
const vid = Buffer.from(await (await fetch(next.media_url)).arrayBuffer());
const c = await graph(`${IG_USER_ID}/media`, {
  media_type: "REELS", upload_type: "resumable", caption: next.caption || "",
  trial_params: JSON.stringify({ graduation_strategy: "MANUAL" }),
}, "POST");
const up = await fetch(`https://rupload.facebook.com/ig-api-upload/${V}/${c.id}`, {
  method: "POST",
  headers: { Authorization: `OAuth ${IG_TOKEN}`, offset: "0", file_size: String(vid.length) },
  body: vid,
});
const upJson = await up.json();
if (!upJson.success) throw new Error("Upload failed: " + JSON.stringify(upJson));
for (let i = 0; i < 60; i++) {
  const s = await graph(c.id, { fields: "status_code,status" });
  if (s.status_code === "FINISHED") break;
  if (s.status_code === "ERROR") throw new Error("Processing error: " + s.status);
  await new Promise(r => setTimeout(r, 10000));
}
const p = await graph(`${IG_USER_ID}/media_publish`, { creation_id: c.id }, "POST");
const info = await graph(p.id, { fields: "permalink" });
state.posted.push({ source_id: next.id, new_id: p.id, at: new Date().toISOString(), permalink: info.permalink });
writeFileSync(statePath, JSON.stringify(state, null, 2));
console.log("Published trial:", info.permalink);

