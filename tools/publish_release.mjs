// Signs latest.json, creates/updates the GitHub release for the current HrazCode version, uploads the
// exe + installer assets, and commits latest.json to main.
//
// Run from the repo root after building HrazCode.exe and HrazCode-Setup.exe:
//   node tools\publish_release.mjs --dry-run          # sign + write latest.json locally, no network, no token
//   node tools\publish_release.mjs                    # release + upload + commit latest.json (needs a token)
//   node tools\publish_release.mjs --token-file C:\path\to\token.txt
//
// The token is read from GITHUB_TOKEN / GH_TOKEN or --token-file, only sent to api.github.com, and never printed.
// The release-signing private key stays outside the repo (%USERPROFILE%\.hrazcode-keys\update-primary.pem);
// only the signature it produces is published. Signing uses the exact same bytes as src/updater.py.
//
// Options:
//   --dry-run          sign and write latest.json only (no token, no GitHub calls)
//   --skip-release     do not create/upload the GitHub release (only commit latest.json)
//   --skip-commit      do not commit latest.json to GitHub (only release + upload)
//   --exe <path>       default: HrazCode.exe
//   --setup <path>     default: HrazCode-Setup.exe (or dist-setup\HrazCode-Setup.exe)
//   --version <x.y.z>  default: VERSION from src\ouc_common.py
//   --key <pem>        default: %USERPROFILE%\.hrazcode-keys\update-primary.pem
//   --token-file <p>   read the GitHub token from a file
//   --repo <owner/name> default: HrazHub/HrazCode
//   --branch <name>    default: main
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_REPO = "HrazHub/HrazCode";
const DEFAULT_BRANCH = "main";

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
const dryRun = !!args["dry-run"];
const skipRelease = !!args["skip-release"];
const skipCommit = !!args["skip-commit"];
const repo = String(args.repo || DEFAULT_REPO);
const branch = String(args.branch || DEFAULT_BRANCH);
const [owner, name] = repo.split("/");
if (!owner || !name) fail("--repo must look like owner/name");

function fail(msg) { console.error(`error: ${msg}`); process.exit(1); }
function step(msg) { console.log(`• ${msg}`); }
function ok(msg) { console.log(`  ${msg}`); }

function readVersion() {
  if (args.version) return String(args.version).replace(/^v/, "");
  const text = fs.readFileSync(path.join(ROOT, "src", "ouc_common.py"), "utf8");
  const m = text.match(/^VERSION\s*=\s*"([^"]+)"/m);
  if (!m) fail("could not read VERSION from src/ouc_common.py");
  return m[1];
}

function findSetup() {
  if (args.setup) return path.resolve(String(args.setup));
  for (const p of [path.join(ROOT, "dist-setup", "HrazCode-Setup.exe"), path.join(ROOT, "HrazCode-Setup.exe")]) {
    if (fs.existsSync(p)) return p;
  }
  fail("HrazCode-Setup.exe not found (looked in dist-setup\\ and the repo root; pass --setup)");
}

function readToken() {
  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  if (args["token-file"]) {
    const file = path.resolve(String(args["token-file"]));
    if (!fs.existsSync(file)) fail(`token file not found: ${file}`);
    const raw = fs.readFileSync(file, "utf8");
    // Accept either a bare token or a single KEY=value line.
    const line = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !s.startsWith("#")) || "";
    const val = line.includes("=") ? line.slice(line.indexOf("=") + 1).trim() : line;
    return val.replace(/^["']|["']$/g, "");
  }
  fail("no GitHub token: set GITHUB_TOKEN (or GH_TOKEN), pass --token-file <path>, or use --dry-run first");
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const s = fs.createReadStream(file);
    s.on("error", reject);
    s.on("data", (b) => h.update(b));
    s.on("end", () => resolve(h.digest("hex")));
  });
}

function signedMessage(version, sha, size, url) {
  // Keep in sync with updater.signed_message() in src/updater.py.
  return Buffer.from(`hrazcode-update|1|${version}|${sha}|${size}|${url}`, "utf8");
}

function loadSigningKey() {
  const keyPath = path.resolve(String(args.key || path.join(process.env.HRAZCODE_KEYS_DIR || path.join(os.homedir(), ".hrazcode-keys"), "update-primary.pem")));
  if (!fs.existsSync(keyPath)) fail(`signing key not found: ${keyPath} (run tools\\make_update_keys.mjs first, or pass --key)`);
  const priv = crypto.createPrivateKey(fs.readFileSync(keyPath));
  const spki = crypto.createPublicKey(priv).export({ type: "spki", format: "der" });
  const pubHex = spki.subarray(spki.length - 32).toString("hex");
  const updater = fs.readFileSync(path.join(ROOT, "src", "updater.py"), "utf8");
  const block = updater.match(/UPDATE_KEYS\s*=\s*\(([\s\S]*?)\)/);
  const allowed = block ? [...block[1].matchAll(/"([0-9a-f]{64})"/g)].map((m) => m[1]) : [];
  if (!allowed.includes(pubHex)) fail(`signing key ${keyPath} does not match any public key in src/updater.py UPDATE_KEYS`);
  ok(`signing key matches UPDATE_KEYS (${pubHex.slice(0, 12)}…)`);
  return priv;
}

function changelogBody(version) {
  try {
    const text = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8").replace(/\r\n/g, "\n");
    const start = text.search(new RegExp(`^## ${version.replace(/\./g, "\\.")}\\b`, "m"));
    if (start < 0) return "";
    const rest = text.slice(start);
    const next = rest.slice(3).search(/^## /m);
    const section = (next < 0 ? rest : rest.slice(0, next + 3)).trim();
    return section.replace(/^## /, "## HrazCode ");
  } catch { return ""; }
}

async function main() {
  const version = readVersion();
  const tag = `v${version}`;
  const exePath = path.resolve(String(args.exe || path.join(ROOT, "HrazCode.exe")));
  const setupPath = findSetup();
  if (!fs.existsSync(exePath)) fail(`exe not found: ${exePath} (build it first with build.ps1, or pass --exe)`);
  if (!fs.existsSync(setupPath)) fail(`installer not found: ${setupPath} (build it first with setup.iss, or pass --setup)`);

  const exeSize = fs.statSync(exePath).size;
  const exeSha = await sha256File(exePath);
  const setupSize = fs.statSync(setupPath).size;
  const setupSha = await sha256File(setupPath);
  const url = `https://github.com/${repo}/releases/download/${tag}/HrazCode.exe`;
  ok(`version ${version} (${tag})`);
  ok(`HrazCode.exe ${exeSize} bytes  sha256 ${exeSha}`);
  ok(`HrazCode-Setup.exe ${setupSize} bytes  sha256 ${setupSha}`);

  // Sign AFTER the assets are final: the signature covers version, sha256, size and url.
  const priv = loadSigningKey();
  const sig = crypto.sign(null, signedMessage(version, exeSha, exeSize, url), priv).toString("hex");
  const manifest = { version, url, sha256: exeSha, size: exeSize, sig };
  const manifestPath = path.join(ROOT, "latest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  ok(`latest.json written (${manifestPath})`);
  ok(`signature ${sig.slice(0, 16)}…`);

  if (dryRun) {
    step("dry run: skipping GitHub release, asset upload and latest.json commit");
    return;
  }

  const token = readToken();
  const apiBase = "https://api.github.com";
  async function api(method, urlPath, body, { raw = false, contentType = "application/json", allow404 = false } = {}) {
    const headers = {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "HrazCode-release-publisher",
    };
    let payload;
    if (raw) { headers["Content-Type"] = contentType; payload = body; }
    else if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
    const res = await fetch(urlPath.startsWith("http") ? urlPath : apiBase + urlPath, { method, headers, body: payload });
    if (allow404 && res.status === 404) return null;
    const text = await res.text();
    if (!res.ok) fail(`GitHub ${method} ${urlPath.replace(apiBase, "")} -> HTTP ${res.status}: ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : {};
  }
  async function uploadAsset(uploadUrl, file, assetName) {
    const bytes = fs.readFileSync(file);
    const res = await fetch(`${uploadUrl}?name=${encodeURIComponent(assetName)}`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.length),
        "User-Agent": "HrazCode-release-publisher",
      },
      body: bytes,
    });
    const text = await res.text();
    if (!res.ok) fail(`upload ${assetName} -> HTTP ${res.status}: ${text.slice(0, 400)}`);
    return JSON.parse(text);
  }

  const me = await api("GET", "/user");
  ok(`token belongs to ${me.login}`);

  if (!skipRelease) {
    step(`release ${tag} in ${repo}`);
    let release = await api("GET", `/repos/${repo}/releases/tags/${tag}`, undefined, { allow404: true });
    const notes = changelogBody(version);
    const payload = {
      tag_name: tag,
      target_commitish: branch,
      name: `HrazCode ${version}`,
      body: notes || `HrazCode ${version}`,
      draft: false,
      prerelease: false,
    };
    if (release) {
      ok(`release already exists (id ${release.id}); updating notes`);
      release = await api("PATCH", `/repos/${repo}/releases/${release.id}`, { name: payload.name, body: payload.body, prerelease: false });
    } else {
      release = await api("POST", `/repos/${repo}/releases`, payload);
      ok(`release created (id ${release.id})`);
    }
    for (const [assetName, file] of [["HrazCode.exe", exePath], ["HrazCode-Setup.exe", setupPath]]) {
      const existing = (release.assets || []).find((a) => a.name === assetName);
      if (existing) {
        step(`replacing asset ${assetName} (id ${existing.id})`);
        await api("DELETE", `/repos/${repo}/releases/assets/${existing.id}`);
      }
      step(`uploading ${assetName} (${fs.statSync(file).size} bytes)`);
      const uploaded = await uploadAsset(release.upload_url.replace(/\{[^}]+\}$/, ""), file, assetName);
      ok(`uploaded ${uploaded.name} (${uploaded.size} bytes, state ${uploaded.state})`);
      if (assetName === "HrazCode.exe" && uploaded.size !== exeSize) fail("uploaded exe size differs from the signed size");
    }
    release = await api("GET", `/repos/${repo}/releases/tags/${tag}`);
    ok(`release: ${release.html_url}`);
  } else {
    step("skipping GitHub release and asset upload (--skip-release)");
  }

  if (!skipCommit) {
    step(`commit latest.json to ${branch}`);
    const existing = await api("GET", `/repos/${repo}/contents/latest.json?ref=${encodeURIComponent(branch)}`, undefined, { allow404: true });
    if (existing && existing.content) {
      const current = Buffer.from(existing.content, "base64").toString("utf8");
      if (current === fs.readFileSync(manifestPath, "utf8")) {
        ok("latest.json already up to date; nothing to commit");
        return;
      }
    }
    const put = await api("PUT", `/repos/${repo}/contents/latest.json`, {
      message: `Release HrazCode ${version}`,
      content: Buffer.from(fs.readFileSync(manifestPath)).toString("base64"),
      branch,
      ...(existing && existing.sha ? { sha: existing.sha } : {}),
    });
    ok(`committed ${put.commit && put.commit.sha ? put.commit.sha.slice(0, 12) : "(ok)"}`);
  } else {
    step("skipping latest.json commit (--skip-commit)");
  }

  step(`done. HrazCode ${version} is published.`);
  ok(`raw manifest: https://raw.githubusercontent.com/${repo}/${branch}/latest.json`);
  ok(`release page: https://github.com/${repo}/releases/tag/${tag}`);
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
