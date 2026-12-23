// Publishes maintenance mode and announcements for HrazCode by updating notices.json in HrazHub/HrazCode.
//
// HrazCode reads https://raw.githubusercontent.com/HrazHub/HrazCode/main/notices.json every 5 minutes.
// Run from the repo root:
//   node tools\publish_notices.mjs status
//   node tools\publish_notices.mjs on block --title "HrazCode is under maintenance" --message "We are updating the app. OpenCode keeps working."
//   node tools\publish_notices.mjs on block_soft --title "..." --message "..." --title-es "..." --message-es "..." --until 2026-12-24T12:00:00Z
//   node tools\publish_notices.mjs on notice --title "..." --message "..."
//   node tools\publish_notices.mjs off
//
// Modes:
//   notice      popup when the app opens + a banner; nothing is paused
//   block_soft  full maintenance screen with "continue anyway" (remembered for this maintenance only) and IP rotation paused until then
//   block       full maintenance screen and IP rotation paused until maintenance is turned off
// "until" is shown/recorded for users and keeps "continue anyway" choices separate per maintenance; it does not turn
// maintenance off by itself, so run `off` when maintenance ends.
//
// Add --local to edit the notices.json in this folder instead of GitHub (works offline, no token):
//   node tools\publish_notices.mjs on block --title "..." --message "..." --local
// Add --dry-run to print the JSON without saving anywhere.
//
// GitHub token: GITHUB_TOKEN / GH_TOKEN or --token-file <path>; it is never printed.
// Other options: --repo owner/name (default HrazHub/HrazCode), --branch main, --file <path> (with --local),
//   --title-es, --message-es, --link https://..., --min-version x.y.z, --max-version x.y.z, --next-check <secs 300-3600>.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_FILE = path.join(ROOT, "notices.json");
const MODES = ["notice", "block_soft", "block"];
const VERSION_RE = /^\d{1,4}(\.\d{1,4}){0,3}$/;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const command = String(args._[0] || "status").toLowerCase();
const local = !!args.local;
const dryRun = !!args["dry-run"];
const repo = String(args.repo || "HrazHub/HrazCode");
const branch = String(args.branch || "main");
const localFile = path.resolve(String(args.file || DEFAULT_FILE));
const [owner, name] = repo.split("/");
if (!owner || !name) fail("--repo must look like owner/name");

function fail(msg) { console.error(`error: ${msg}`); process.exit(1); }
function step(msg) { console.log(`• ${msg}`); }
function ok(msg) { console.log(`  ${msg}`); }

function defaultDoc() {
  return {
    v: 1,
    updated: Math.floor(Date.now() / 1000),
    next_check_s: 300,
    maintenance: { mode: "off" },
    notices: [],
  };
}

function normalizeDoc(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("notices.json is not a JSON object");
  if (raw.v !== 1) fail("notices.json must have \"v\": 1");
  const doc = {
    v: 1,
    updated: Number.isFinite(Number(raw.updated)) ? Math.max(0, Math.trunc(Number(raw.updated))) : 0,
    next_check_s: 300,
    maintenance: raw.maintenance && typeof raw.maintenance === "object" && !Array.isArray(raw.maintenance) ? { ...raw.maintenance } : { mode: "off" },
    notices: Array.isArray(raw.notices) ? raw.notices : [],
  };
  const n = Math.trunc(Number(raw.next_check_s));
  if (Number.isFinite(n) && n >= 300 && n <= 3600) doc.next_check_s = n;
  if (!MODES.includes(doc.maintenance.mode) && doc.maintenance.mode !== "off") doc.maintenance.mode = "off";
  return doc;
}

function parseUntil(value) {
  if (value === undefined || value === true || value === "" || value === "0" || value === "none") return 0;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) return Number(s);
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) fail(`--until must be an ISO date like 2026-12-24T12:00:00Z or epoch seconds (got "${s}")`);
  return Math.floor(ms / 1000);
}

function cleanText(value, limit, what) {
  if (value === undefined || value === true) return "";
  const s = String(value).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
  if (s.length > limit) fail(`${what} is too long (max ${limit} characters)`);
  return s;
}

function readToken() {
  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  if (args["token-file"]) {
    const file = path.resolve(String(args["token-file"]));
    if (!fs.existsSync(file)) fail(`token file not found: ${file}`);
    const raw = fs.readFileSync(file, "utf8");
    const line = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !s.startsWith("#")) || "";
    const val = line.includes("=") ? line.slice(line.indexOf("=") + 1).trim() : line;
    return val.replace(/^["']|["']$/g, "");
  }
  fail("no GitHub token: set GITHUB_TOKEN (or GH_TOKEN), pass --token-file <path>, or use --local");
}

let token = "";
const apiBase = "https://api.github.com";
async function api(method, urlPath, body, { allow404 = false } = {}) {
  const headers = {
    "Authorization": `Bearer ${token}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "HrazCode-notices-publisher",
  };
  let payload;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await fetch(apiBase + urlPath, { method, headers, body: payload });
  if (allow404 && res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) fail(`GitHub ${method} ${urlPath} -> HTTP ${res.status}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

async function loadRemote() {
  const existing = await api("GET", `/repos/${repo}/contents/notices.json?ref=${encodeURIComponent(branch)}`, undefined, { allow404: true });
  if (!existing) {
    ok(`notices.json not found in ${repo}@${branch}; starting from the default file`);
    return { doc: defaultDoc(), sha: null };
  }
  const text = Buffer.from(existing.content || "", "base64").toString("utf8");
  let raw;
  try { raw = JSON.parse(text); } catch { fail(`notices.json in ${repo}@${branch} is not valid JSON`); }
  return { doc: normalizeDoc(raw), sha: existing.sha || null };
}

function printStatus(source, doc) {
  const m = doc.maintenance || {};
  ok(`source: ${source}`);
  ok(`mode: ${m.mode || "off"}${m.title ? ` — ${m.title}` : ""}`);
  if (m.message) ok(`message: ${m.message}`);
  if (m.title_es || m.message_es) ok(`es: ${m.title_es || ""}${m.message_es ? ` — ${m.message_es}` : ""}`);
  if (m.until) ok(`until: ${new Date(Number(m.until) * 1000).toISOString()}`);
  if (m.link) ok(`link: ${m.link}`);
  if (m.min_version || m.max_version) ok(`versions: ${m.min_version || "*"} .. ${m.max_version || "*"}`);
  ok(`announcements: ${doc.notices.length}`);
  ok(`next check: ${doc.next_check_s}s`);
  ok(`updated: ${doc.updated ? new Date(doc.updated * 1000).toISOString() : "(never)"}`);
}

function buildOn(mode) {
  if (!MODES.includes(mode)) fail(`mode must be one of: ${MODES.join(", ")} (got "${mode || ""}")`);
  const title = cleanText(args.title, 120, "--title");
  const message = cleanText(args.message, 600, "--message");
  if (!title) fail("--title is required when turning maintenance on");
  if (!message) fail("--message is required when turning maintenance on");
  const m = {
    mode,
    title,
    message,
    title_es: cleanText(args["title-es"], 120, "--title-es"),
    message_es: cleanText(args["message-es"], 600, "--message-es"),
    until: parseUntil(args.until),
    link: cleanText(args.link, 300, "--link"),
    min_version: cleanText(args["min-version"], 20, "--min-version"),
    max_version: cleanText(args["max-version"], 20, "--max-version"),
  };
  if (m.link && !/^https:\/\/[^\s"'<>\\`]+$/.test(m.link)) fail("--link must be an https:// URL without spaces");
  if (m.min_version && !VERSION_RE.test(m.min_version)) fail("--min-version must look like 3.2.0");
  if (m.max_version && !VERSION_RE.test(m.max_version)) fail("--max-version must look like 3.2.9");
  return m;
}

async function main() {
  let doc, sha = null, source;
  if (command === "status") {
    if (local) {
      if (!fs.existsSync(localFile)) fail(`local notices file not found: ${localFile}`);
      doc = normalizeDoc(JSON.parse(fs.readFileSync(localFile, "utf8")));
      source = localFile;
    } else {
      token = readToken();
      const r = await loadRemote();
      doc = r.doc; sha = r.sha; source = `${repo}@${branch}:notices.json`;
    }
    printStatus(source, doc);
    return;
  }

  if (command !== "on" && command !== "off") fail("usage: publish_notices.mjs status | on <notice|block_soft|block> [options] | off [--local]");

  if (local) {
    source = localFile;
    if (fs.existsSync(localFile)) {
      let raw;
      try { raw = JSON.parse(fs.readFileSync(localFile, "utf8")); } catch { fail(`local notices file is not valid JSON: ${localFile}`); }
      doc = normalizeDoc(raw);
    } else {
      doc = defaultDoc();
    }
  } else if (dryRun) {
    // Dry run against GitHub still reads the current file (public raw URL, no token needed).
    try {
      const res = await fetch(`https://raw.githubusercontent.com/${repo}/${branch}/notices.json?t=${Date.now()}`);
      if (res.ok) doc = normalizeDoc(await res.json()); else doc = defaultDoc();
    } catch { doc = defaultDoc(); }
    source = `https://raw.githubusercontent.com/${repo}/${branch}/notices.json (dry run)`;
  } else {
    token = readToken();
    const r = await loadRemote();
    doc = r.doc; sha = r.sha; source = `${repo}@${branch}:notices.json`;
  }

  const when = Math.floor(Date.now() / 1000);
  if (command === "off") {
    doc.maintenance = { mode: "off" };
    doc.updated = when;
  } else {
    doc.maintenance = buildOn(String(args._[1] || "").toLowerCase());
    doc.updated = when;
    if (args["next-check"] !== undefined) {
      const n = Math.trunc(Number(args["next-check"]));
      if (!Number.isFinite(n) || n < 300 || n > 3600) fail("--next-check must be between 300 and 3600 seconds");
      doc.next_check_s = n;
    }
  }

  const text = JSON.stringify(doc, null, 2) + "\n";
  console.log(JSON.stringify(doc, null, 2));

  if (dryRun) {
    step("dry run: not saved");
    return;
  }
  if (local) {
    fs.writeFileSync(localFile, text, "utf8");
    step(`written ${localFile}`);
    step("local mode only: upload it to GitHub (or rerun without --local) so HrazCode picks it up");
    return;
  }
  const res = await api("PUT", `/repos/${repo}/contents/notices.json`, {
    message: command === "off" ? "Notices: maintenance off" : `Notices: maintenance ${args._[1]} on`,
    content: Buffer.from(text, "utf8").toString("base64"),
    branch,
    ...(sha ? { sha } : {}),
  });
  step(`committed to ${repo}@${branch}: ${res.commit && res.commit.sha ? res.commit.sha.slice(0, 12) : "(ok)"}`);
  step(`raw: https://raw.githubusercontent.com/${repo}/${branch}/notices.json`);
  step("HrazCode checks every 5 minutes; it shows up on the next check.");
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
