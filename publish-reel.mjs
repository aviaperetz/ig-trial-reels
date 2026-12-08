// Publish an Instagram Reel from a local video file via the Instagram Graph API.
// Usage:
//   node publish-reel.mjs "C:\path\video.mp4" "caption text"          -> dry run (checks only)
//   node publish-reel.mjs "C:\path\video.mp4" "caption text" --yes    -> uploads and publishes
// Needs .env next to this file with:
//   IG_TOKEN=...            (token with instagram_basic + instagram_content_publish)
//   IG_USER_ID=17841474439041228
import { readFileSync, statSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const V = "v23.0";
const here = dirname(fileURLToPath(import.meta.url));
const envPath = join(here, ".env");
if (!existsSync(envPath)) throw new Error("Missing .env next to the script");
for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
  if (m) process.env[m[1]] = m[2];
}
const { IG_TOKEN, IG_USER_ID } = process.env;
if (!IG_TOKEN || !IG_USER_ID) throw new Error("IG_TOKEN / IG_USER_ID missing in .env");

const args = process.argv.slice(2);
const trial = args.includes("--trial");
const [video, caption = "", flag] = args.filter(a => a !== "--trial");
if (!video || !existsSync(video)) throw new Error("Video file not found: " + video);
const size = statSync(video).size;

async function graph(path, params = {}, method = "POST") {
  const url = new URL(`https://graph.facebook.com/${V}/${path}`);
  const body = new URLSearchParams({ ...params, access_token: IG_TOKEN });
  const res = method === "GET"
    ? await fetch(url + "?" + body)
    : await fetch(url, { method, body });
  const json = await res.json();
  if (json.error) throw new Error(JSON.stringify(json.error));
  return json;
}

const me = await graph(IG_USER_ID, { fields: "username" }, "GET");
console.log(`Account: @${me.username}`);
console.log(`Video:   ${video} (${(size / 1048576).toFixed(1)} MB)`);
console.log(`Caption: ${caption}`);
console.log(`Mode:    ${trial ? "TRIAL reel (non-followers first)" : "regular reel"}`);
if (flag !== "--yes") {
  console.log("\nDry run OK. Add --yes to publish.");
  process.exit(0);
}

// 1. create resumable container
const c = await graph(`${IG_USER_ID}/media`, {
  media_type: "REELS", upload_type: "resumable", caption, share_to_feed: "true",
  ...(trial ? { trial_params: JSON.stringify({ graduation_strategy: "MANUAL" }) } : {}),
});
console.log("Container:", c.id);

// 2. upload bytes
const up = await fetch(`https://rupload.facebook.com/ig-api-upload/${V}/${c.id}`, {
  method: "POST",
  headers: { Authorization: `OAuth ${IG_TOKEN}`, offset: "0", file_size: String(size) },
  body: readFileSync(video),
});
const upJson = await up.json();
if (!upJson.success) throw new Error("Upload failed: " + JSON.stringify(upJson));
console.log("Uploaded.");

// 3. wait for processing
for (let i = 0; i < 60; i++) {
  const s = await graph(c.id, { fields: "status_code,status" }, "GET");
  console.log("Status:", s.status_code);
  if (s.status_code === "FINISHED") break;
  if (s.status_code === "ERROR") throw new Error("Processing error: " + s.status);
  await new Promise(r => setTimeout(r, 10000));
}

// 4. publish
const p = await graph(`${IG_USER_ID}/media_publish`, { creation_id: c.id });
const info = await graph(p.id, { fields: "permalink" }, "GET");
console.log("Published:", info.permalink);
