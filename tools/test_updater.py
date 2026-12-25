"""Offline tests for the HrazCode GitHub updater and the update settings migration (no network).

Run: python -X utf8 tools\\test_updater.py [scratch dir]   (fake LOCALAPPDATA)
Needs Node.js (v18+) to produce Ed25519 signatures with its built-in crypto.
"""
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

SCRATCH = Path(sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp())
os.environ["LOCALAPPDATA"] = str(SCRATCH / "fake_lad_updater")
SRC = Path(__file__).resolve().parent.parent / "src"
sys.path.insert(0, str(SRC))
import updater  # noqa: E402
import openhop_tray  # noqa: E402

res = []


def check(name, ok, detail=""):
    res.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


NODE_SIGN = r"""
const crypto = require('node:crypto');
const fs = require('node:fs');
const mode = process.argv[1];
function pubOf(k) { const pub = k.type === 'public' ? k : crypto.createPublicKey(k); const spki = pub.export({type:'spki',format:'der'}); return spki.subarray(spki.length - 32).toString('hex'); }
if (mode === 'gen') {
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ed25519');
  console.log(JSON.stringify({pub: pubOf(publicKey), priv: privateKey.export({type:'pkcs8',format:'pem'})}));
} else {
  const priv = crypto.createPrivateKey(fs.readFileSync(process.argv[2]));
  const msg = Buffer.from(process.argv[3], 'utf8');
  console.log(JSON.stringify({pub: pubOf(priv), sig: crypto.sign(null, msg, priv).toString('hex')}));
}
"""


def node(args):
    r = subprocess.run(["node", "-e", NODE_SIGN, *args], capture_output=True, text=True, encoding="utf-8")
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    return json.loads(r.stdout)


def make_test_key():
    info = node(["gen"])
    pem = SCRATCH / "test-update-key.pem"
    pem.parent.mkdir(parents=True, exist_ok=True)
    pem.write_text(info["priv"], encoding="utf-8")
    return info["pub"], pem


TEST_PUB, TEST_PEM = make_test_key()


def sign_info(version, sha, size, url, pem=TEST_PEM):
    msg = updater.signed_message(version, sha, size, url).decode("utf-8")
    return node(["sign", str(pem), msg])["sig"]


def manifest(version="4.1.0", sha="a" * 64, size=123, url=None, pem=TEST_PEM, **override):
    url = url or f"{updater.ALLOWED_PREFIX}v{version}/HrazCode.exe"
    info = {"version": version, "url": url, "sha256": sha, "size": size, "sig": sign_info(version, sha, size, url, pem)}
    info.update(override)
    return info


# ---------------------------------------------------------------- configuration
check("HrazCode reads latest.json from HrazHub/HrazCode",
      updater.LATEST_URL == "https://raw.githubusercontent.com/HrazHub/HrazCode/main/latest.json")
check("updates come only from HrazHub/HrazCode GitHub releases",
      updater.ALLOWED_PREFIX == "https://github.com/HrazHub/HrazCode/releases/download/")
check("automatic updates are enabled in source", updater.DISABLED is False)
check("update keys are two Ed25519 public keys (64 hex chars each)",
      len(updater.UPDATE_KEYS) == 2 and all(len(k) == 64 and all(c in "0123456789abcdef" for c in k) for k in updater.UPDATE_KEYS))
check("HrazCode staged file names", updater.STAGED_EXE.name == "hrazcode-new.exe" and updater.STAGED_META.name == "hrazcode-staged.json")
check("legacy openhop updater files are ignored and cleaned",
      {p.name for p in updater.LEGACY_FILES} == {"openhop-new.exe", "openhop-new.exe.part", "staged.json"})
check("polling: 6h check, 30 min retry, 45s first check",
      updater.CHECK_EVERY == 6 * 3600 and updater.RETRY_AFTER == 30 * 60 and updater.FIRST_CHECK_AFTER == 45)
check("version tuples handle v prefix and multi-digit parts",
      updater._vtuple("v3.2.0") == (3, 2, 0) and updater._vtuple("3.10.0") > updater._vtuple("3.9.9"))
check("signed message matches the release tooling format",
      updater.signed_message("3.2.0", "ab" * 32, 99, "https://x/y") == b"hrazcode-update|1|3.2.0|" + b"ab" * 32 + b"|99|https://x/y")

# ---------------------------------------------------------------- signatures
info = manifest()
with patch.object(updater, "UPDATE_KEYS", (TEST_PUB,)):
    check("a valid Ed25519 signature is accepted", updater.signature_ok(info) is True)
    for field, value in [("version", "9.9.9"), ("sha256", "b" * 64), ("size", 124),
                         ("url", updater.ALLOWED_PREFIX + "v9/HrazCode.exe"), ("sig", "00" * 64)]:
        tampered = dict(info)
        tampered[field] = value
        check(f"tampering with {field} breaks the signature", updater.signature_ok(tampered) is False)
    check("missing or malformed fields are rejected",
          updater.signature_ok({}) is False and updater.signature_ok({**info, "sig": "zz"}) is False
          and updater.signature_ok({**info, "size": "not-a-number"}) is False)
    check("uppercase sha256 in the manifest still verifies", updater.signature_ok({**info, "sha256": info["sha256"].upper()}) is True)
check("the built-in release keys reject a manifest signed by another key", updater.signature_ok(info) is False)

# Optional real-key check when the maintainer's primary key is on this PC.
real_key = Path(os.environ.get("HRAZCODE_KEYS_DIR") or (Path.home() / ".hrazcode-keys")) / "update-primary.pem"
if real_key.is_file():
    real_pub = node(["sign", str(real_key), "x"])["pub"]
    check("the primary signing key on this PC matches UPDATE_KEYS", real_pub == updater.UPDATE_KEYS[0])
    real_info = manifest(pem=real_key)
    check("a manifest signed with the real primary key is accepted", updater.signature_ok(real_info) is True)
    check("a tampered real-key manifest is rejected", updater.signature_ok({**real_info, "size": real_info["size"] + 1}) is False)
else:
    print("SKIP real primary key not found on this PC (optional)")


# ---------------------------------------------------------------- check() flows (offline, mocked HTTP and state)
class FakeResp(io.BytesIO):
    status = 200

    def __init__(self, body, url=None):
        super().__init__(body if isinstance(body, bytes) else body.encode("utf-8"))
        self.url = url

    def geturl(self):
        return self.url

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()
        return False


def reset_state():
    updater._state.clear()
    updater._state.update({"checked": 0, "latest": "", "available": False, "ready": False, "error": "", "busy": False})
    updater._own_sha = ""
    if updater.UPDATE_DIR.exists():
        shutil.rmtree(updater.UPDATE_DIR, ignore_errors=True)


requested = []
ATOM = b'<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:github.com,2008:Grit::Commit/' + b"a" * 40 + b"</id></entry></feed>"
PINNED_LATEST = "https://raw.githubusercontent.com/HrazHub/HrazCode/" + "a" * 40 + "/latest.json"


def fake_get_factory(info_obj, body=b""):
    def fake_get(url, timeout):
        requested.append(url)
        if url == updater.COMMITS_ATOM:
            return FakeResp(ATOM, url)
        if "latest.json" in url:
            raw = info_obj if isinstance(info_obj, (bytes, bytearray)) else json.dumps(info_obj).encode("utf-8")
            return FakeResp(raw, url)
        return FakeResp(body, url)
    return fake_get


reset_state()
with patch.object(updater, "UPDATE_KEYS", (TEST_PUB,)), \
        patch.object(updater, "frozen", return_value=False), \
        patch.object(updater, "_get", side_effect=fake_get_factory(manifest(version="4.1.0"))), \
        patch.object(updater, "_download", side_effect=AssertionError("must not download while not frozen")) as dl:
    st = updater.check(download=True)
check("manifest is read at the newest commit on main (not the CDN-cached branch URL)",
      requested == [updater.COMMITS_ATOM, PINNED_LATEST], str(requested))
check("newer signed version is reported available (not frozen: no download)", st["available"] is True and st["latest"] == "4.1.0"
      and st["error"] == "" and st["ready"] is False and dl.call_count == 0 and st["can_install"] is False)
check("check timestamp is recorded", st["checked"] > 0 and updater.state()["available"] is True)

requested.clear()
with patch.object(updater, "UPDATE_KEYS", (TEST_PUB,)), patch.object(updater, "frozen", return_value=False), \
        patch.object(updater, "_get", side_effect=fake_get_factory(manifest(version=updater.VERSION))):
    st = updater.check()
check("same version (not frozen) is not offered as an update", st["available"] is False and st["error"] == "")

requested.clear()
with patch.object(updater, "UPDATE_KEYS", (TEST_PUB,)), patch.object(updater, "frozen", return_value=False), \
        patch.object(updater, "_get", side_effect=fake_get_factory(manifest(version="3.1.0"))):
    st = updater.check()
check("older version is never offered", st["available"] is False)

# Bad manifests never download and surface an error.
for name, bad in [
    ("URL outside HrazHub/HrazCode releases", manifest(url="https://evil.example/HrazCode.exe")),
    ("unsigned manifest", {**manifest(), "sig": "00" * 32}),
    ("tampered sha", {**manifest(), "sha256": "c" * 64}),
    ("bad size", manifest(size=0)),
]:
    reset_state()
    with patch.object(updater, "UPDATE_KEYS", (TEST_PUB,)), patch.object(updater, "frozen", return_value=False), \
            patch.object(updater, "_get", side_effect=fake_get_factory(bad)), \
            patch.object(updater, "_download", side_effect=AssertionError("must not download")):
        st = updater.check()
    check(f"{name}: rejected with an error, no download", st["error"] != "" and st["available"] is False, st["error"][:70])

# Not signed by HrazCode's built-in keys (the real keys are active here).
reset_state()
with patch.object(updater, "frozen", return_value=False), \
        patch.object(updater, "_get", side_effect=fake_get_factory(manifest())):
    st = updater.check()
check("manifest not signed by HrazCode's release key is rejected", "release key" in st["error"] and st["available"] is False)

# Wrong JSON / network failure.
reset_state()
with patch.object(updater, "frozen", return_value=False), \
        patch.object(updater, "_get", side_effect=fake_get_factory(b"<html>not json</html>")):
    st = updater.check()
check("garbage latest.json is handled as an error", st["error"] != "" and st["available"] is False)


def raise_net(url, timeout):
    raise OSError("network unreachable")


reset_state()
with patch.object(updater, "frozen", return_value=False), patch.object(updater, "_get", side_effect=raise_net):
    st = updater.check()
check("network failure is reported as an error", "network unreachable" in st["error"] and st["checked"] > 0)

# Commit feed unavailable: falls back to the main branch URL with a timestamp, and the manifest still works.
requested.clear()


def atom_down_get(url, timeout):
    requested.append(url)
    if url == updater.COMMITS_ATOM:
        raise OSError("feed down")
    return FakeResp(json.dumps(manifest(version="4.1.0")), url)


with patch.object(updater, "UPDATE_KEYS", (TEST_PUB,)), patch.object(updater, "frozen", return_value=False), \
        patch.object(updater, "_get", side_effect=atom_down_get):
    st = updater.check()
check("without the commit feed, check falls back to latest.json on main with a timestamp",
      st["available"] is True and len(requested) == 2 and requested[1].startswith(updater.LATEST_URL + "?t="), str(requested))
with patch.object(updater, "_get", side_effect=lambda url, timeout: FakeResp(b"<html>no commit</html>", url)):
    fallback = updater._manifest_url(5)
check("a commit feed without a commit id yields the timestamped fallback URL",
      fallback.startswith(updater.LATEST_URL + "?t="), fallback)

# ---------------------------------------------------------------- download verification and staging
reset_state()
good = b"new-hrazcode-binary" * 10
good_info = manifest(version="4.1.0", sha=hashlib.sha256(good).hexdigest(), size=len(good))
try:
    with patch.object(updater, "_get", side_effect=lambda url, timeout: FakeResp(b"x" * 5, url)):
        updater._download(good_info["url"], good_info["sha256"], good_info["size"], good_info["version"])
    check("download with wrong checksum fails", False)
except ValueError as exc:
    check("download with wrong checksum fails and cleans the .part file",
          "checksum" in str(exc) and not (updater.UPDATE_DIR / "hrazcode-new.exe.part").exists() and not updater.STAGED_EXE.exists())

reset_state()
try:
    with patch.object(updater, "_get", side_effect=lambda url, timeout: FakeResp(b"x" * (good_info["size"] + 1), url)):
        updater._download(good_info["url"], good_info["sha256"], good_info["size"], good_info["version"])
    check("download bigger than expected fails", False)
except ValueError as exc:
    check("download bigger than expected fails and cleans the .part file",
          "bigger" in str(exc) and not updater.STAGED_EXE.exists() and not (updater.UPDATE_DIR / "hrazcode-new.exe.part").exists())

reset_state()
with patch.object(updater, "_get", side_effect=lambda url, timeout: FakeResp(good, url)) as fg:
    updater._download(good_info["url"], good_info["sha256"], good_info["size"], good_info["version"])
check("matching download is staged under HrazCode's own names", updater.STAGED_EXE.is_file() and updater.STAGED_META.is_file()
      and updater._read_staged().get("sha256") == good_info["sha256"] and updater._read_staged().get("version") == "4.1.0")
check("the staged file is the downloaded bytes", updater.STAGED_EXE.read_bytes() == good)

# Download through check() while frozen: ready, then already staged so no second download.
reset_state()
own_sha = "f" * 64
calls = []


def fake_get_flow(url, timeout):
    calls.append(url)
    if url == updater.COMMITS_ATOM:
        return FakeResp(ATOM, url)
    if "latest.json" in url:
        return FakeResp(json.dumps(good_info), url)
    return FakeResp(good, url)


with patch.object(updater, "UPDATE_KEYS", (TEST_PUB,)), patch.object(updater, "frozen", return_value=True), \
        patch.object(updater, "own_sha", return_value=own_sha), patch.object(updater, "_get", side_effect=fake_get_flow):
    st = updater.check(download=True)
    first_calls = list(calls)
    st2 = updater.check(download=True)
check("frozen exe downloads a newer signed update and becomes ready",
      st["ready"] is True and st["available"] is True and len(first_calls) == 3
      and first_calls[1] == PINNED_LATEST and first_calls[2] == good_info["url"], str(first_calls))
check("an already staged update is not downloaded again", len(calls) == 5)
check("state reports ready/latest/current/can_install for the UI",
      st2["ready"] is True and st2["latest"] == "4.1.0" and st2["current"] == updater.VERSION and st2["can_install"] is True)

# Same version with a different sha counts as an update; identical sha does not (no loop).
reset_state()
calls.clear()
same_version_info = manifest(version=updater.VERSION, sha=hashlib.sha256(good).hexdigest(), size=len(good))


def fake_get_same(url, timeout):
    calls.append(url)
    if url == updater.COMMITS_ATOM:
        return FakeResp(ATOM, url)
    if "latest.json" in url:
        return FakeResp(json.dumps(same_version_info), url)
    return FakeResp(good, url)


with patch.object(updater, "UPDATE_KEYS", (TEST_PUB,)), patch.object(updater, "frozen", return_value=True), \
        patch.object(updater, "own_sha", return_value="e" * 64), patch.object(updater, "_get", side_effect=fake_get_same):
    st = updater.check()
check("same version, different exe sha: updated (e.g. a rebuilt release)", st["available"] is True and st["ready"] is True and len(calls) == 3)

reset_state()
calls.clear()
with patch.object(updater, "UPDATE_KEYS", (TEST_PUB,)), patch.object(updater, "frozen", return_value=True), \
        patch.object(updater, "own_sha", return_value=same_version_info["sha256"]), patch.object(updater, "_get", side_effect=fake_get_same):
    st = updater.check()
check("same version, same sha: nothing to do, no download", st["available"] is False and len(calls) == 2)

# ---------------------------------------------------------------- legacy cleanup and startup install
reset_state()
updater.UPDATE_DIR.mkdir(parents=True, exist_ok=True)
legacy_names = [p.name for p in updater.LEGACY_FILES]
for p in updater.LEGACY_FILES:
    p.write_bytes(b"old openhop updater leftover")
updater.STAGED_EXE.write_bytes(b"x")
updater.STAGED_META.write_text("{}", encoding="utf-8")
(updater.UPDATE_DIR / "hrazcode-new.exe.part").write_bytes(b"x")
updater._clean_staged()
check("cleaning up removes HrazCode stage files and legacy openhop files",
      not any(updater.UPDATE_DIR.joinpath(n).exists() for n in ["hrazcode-new.exe", "hrazcode-staged.json", "hrazcode-new.exe.part", *legacy_names]))

# cleanup_old() removes the previous exe + legacy leftovers and staged copy when it matches the running exe.
reset_state()
fake_exe = SCRATCH / "HrazCode.exe"
fake_exe.parent.mkdir(parents=True, exist_ok=True)
fake_exe.write_bytes(b"running-exe")
own_sha_real = hashlib.sha256(b"running-exe").hexdigest()
fake_old = Path(str(fake_exe) + ".old")
fake_old.write_bytes(b"previous-exe")
updater.UPDATE_DIR.mkdir(parents=True, exist_ok=True)
for p in updater.LEGACY_FILES:
    p.write_bytes(b"leftover")
updater.STAGED_EXE.write_bytes(b"staged")
updater.STAGED_META.write_text(json.dumps({"version": updater.VERSION, "sha256": own_sha_real, "size": 6}), encoding="utf-8")
try:
    with patch.object(updater.sys, "executable", str(fake_exe)), patch.object(updater, "frozen", return_value=True):
        updater.cleanup_old()
    check("cleanup_old removes the .old exe, legacy files and a consumed staged copy",
          not fake_old.exists() and not any(p.exists() for p in updater.LEGACY_FILES)
          and not updater.STAGED_EXE.exists() and not updater.STAGED_META.exists())
finally:
    updater._own_sha = ""


def stage(version, payload=b"new-exe", sha=None):
    updater.UPDATE_DIR.mkdir(parents=True, exist_ok=True)
    updater.STAGED_EXE.write_bytes(payload)
    meta = {"version": version, "sha256": sha or hashlib.sha256(payload).hexdigest(), "size": len(payload)}
    updater.STAGED_META.write_text(json.dumps(meta), encoding="utf-8")
    return meta


reset_state()
stage("4.1.0")
seen_env = {}
with patch.object(updater, "frozen", return_value=False):
    check("install_on_start does nothing when not frozen", updater.install_on_start(["--updated"]) is False)
with patch.object(updater, "frozen", return_value=True), patch.object(updater, "install", return_value=(True, "ok")) as inst, \
        patch.dict(os.environ, {"HRAZCODE_NO_AUTOUPDATE": "1"}):
    check("HRAZCODE_NO_AUTOUPDATE=1 skips installing a staged update", updater.install_on_start(["--updated"]) is False and inst.call_count == 0)
with patch.object(updater, "frozen", return_value=True), patch.object(updater, "install", return_value=(True, "ok")) as inst, \
        patch.dict(os.environ, {"OPENHOP_NO_AUTOUPDATE": "1"}, clear=False):
    os.environ.pop("HRAZCODE_NO_AUTOUPDATE", None)
    check("legacy OPENHOP_NO_AUTOUPDATE=1 is honored too", updater.install_on_start(["--updated"]) is False and inst.call_count == 0)

reset_state()
old_stage = stage("3.1.0")
with patch.object(updater, "frozen", return_value=True), patch.object(updater, "install", return_value=(True, "ok")) as inst:
    check("a staged version older than the running one is cleaned, not installed",
          updater.install_on_start(["--updated"]) is False and inst.call_count == 0 and not updater.STAGED_EXE.exists())

reset_state()
stage("4.1.0", sha="d" * 64)
with patch.object(updater, "frozen", return_value=True), patch.object(updater, "own_sha", return_value="d" * 64), \
        patch.object(updater, "install", return_value=(True, "ok")) as inst:
    check("a staged copy identical to the running exe is not installed", updater.install_on_start(["--updated"]) is False and inst.call_count == 0)

reset_state()
stage("4.1.0", sha="a" * 64)
with patch.object(updater, "frozen", return_value=True), patch.object(updater, "own_sha", return_value="b" * 64), \
        patch.object(updater, "install", return_value=(True, "ok")) as inst:
    ok = updater.install_on_start(["--updated"])
check("a newer staged update is installed at startup with the same arguments", ok is True and inst.call_count == 1
      and inst.call_args[0][0] == ["--updated"])

# install() when not frozen or nothing staged returns a clear message and does not touch anything.
reset_state()
with patch.object(updater, "frozen", return_value=False):
    ok, msg = updater.install()
check("install() refuses when not frozen (running from source)", ok is False and "exe" in msg)
with patch.object(updater, "frozen", return_value=True), patch.object(updater, "own_sha", return_value="b" * 64):
    ok, msg = updater.install()
check("install() with nothing staged says so", ok is False and "downloaded update" in msg)

# install(): swaps the exe, starts the new copy detached with a clean PyInstaller environment (see spawn_env()).
reset_state()
inst_dir = SCRATCH / "install-test"
inst_dir.mkdir(parents=True, exist_ok=True)
inst_exe = inst_dir / "HrazCode.exe"
inst_exe.write_bytes(b"old-exe")
new_payload = b"new-exe-payload"
stage("4.1.0", payload=new_payload)
fake_env = {
    "_PYI_ARCHIVE_FILE": str(inst_exe), "_PYI_APPLICATION_HOME_DIR": str(SCRATCH / "_MEI12345"),
    "_PYI_PARENT_PROCESS_LEVEL": "1", "_PYI_SPLASH_IPC": "0", "_MEIPASS2": str(SCRATCH / "_MEI12345"),
    "HRAZCODE_KEEP_ME": "keep",
}
with patch.object(updater, "frozen", return_value=True), patch.object(updater.sys, "executable", str(inst_exe)), \
        patch.object(updater, "own_sha", return_value=hashlib.sha256(b"old-exe").hexdigest()), \
        patch.object(updater.subprocess, "Popen") as popen, patch.dict(os.environ, fake_env):
    ok, msg = updater.install(["--updated"])
spawned_env = popen.call_args.kwargs.get("env", {}) if popen.call_count == 1 else {}
check("install() replaces the exe, keeps the old one as .old, and reports success",
      ok is True and inst_exe.read_bytes() == new_payload and Path(str(inst_exe) + ".old").read_bytes() == b"old-exe")
check("install() starts the new exe detached with the same arguments and working folder",
      popen.call_count == 1 and popen.call_args.args[0] == [str(inst_exe), "--updated"]
      and popen.call_args.kwargs.get("creationflags") == 0x208 and popen.call_args.kwargs.get("cwd") == str(inst_dir))
check("install() clears PyInstaller's inherited temp folder/level so the new copy unpacks itself",
      spawned_env.get("PYINSTALLER_RESET_ENVIRONMENT") == "1"
      and not any(k.startswith("_PYI_") or k == "_MEIPASS2" for k in spawned_env)
      and spawned_env.get("HRAZCODE_KEEP_ME") == "keep", str({k: v for k, v in spawned_env.items() if k.startswith("_PYI") or k in ("_MEIPASS2", "PYINSTALLER_RESET_ENVIRONMENT")}))

# ---------------------------------------------------------------- settings migration (openhop_tray)
settings_file = openhop_tray.SETTINGS_FILE
if settings_file.exists():
    settings_file.unlink()
try:
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    # 3.1 install: updates were forced off, turbo/share on.
    settings_file.write_text(json.dumps({"auto_update": False, "notify_updates": False, "turbo": True, "share_usage": True, "theme": "light"}), encoding="utf-8")
    s = openhop_tray.load_settings()
    check("legacy saved settings: updates + notifications turn on once, turbo/share stay off, other choices kept",
          s["auto_update"] is True and s["notify_updates"] is True and s["update_prefs_v2"] is True
          and s["turbo"] is False and s["share_usage"] is False and s["theme"] == "light", str({k: s[k] for k in ("auto_update", "notify_updates", "update_prefs_v2", "turbo", "share_usage")}))
    # Turning the switch off now persists false + marker, and later loads respect it.
    saved = openhop_tray.save_setting("auto_update", False)
    s2 = openhop_tray.load_settings()
    check("turning automatic updates off after the migration is respected", s2["auto_update"] is False and s2["notify_updates"] is True and s2["update_prefs_v2"] is True and saved["update_prefs_v2"] is True)
    openhop_tray.save_setting("notify_updates", False)
    s3 = openhop_tray.load_settings()
    check("turning update notifications off is respected", s3["notify_updates"] is False and s3["auto_update"] is False)
    openhop_tray.save_setting("auto_update", True)
    s4 = openhop_tray.load_settings()
    check("turning automatic updates back on is respected", s4["auto_update"] is True and s4["notify_updates"] is False)
    # A settings file written by 3.2 with the marker already set is never overridden.
    settings_file.write_text(json.dumps({"auto_update": False, "notify_updates": False, "update_prefs_v2": True, "turbo": False, "share_usage": False}), encoding="utf-8")
    s5 = openhop_tray.load_settings()
    check("existing 3.2 settings with updates off are left alone", s5["auto_update"] is False and s5["notify_updates"] is False)
    settings_file.unlink()
    s6 = openhop_tray.load_settings()
    check("fresh install: automatic updates and notifications on, turbo/share off",
          s6["auto_update"] is True and s6["notify_updates"] is True and s6["turbo"] is False and s6["share_usage"] is False)
finally:
    settings_file.unlink(missing_ok=True)

print(f"{sum(res)}/{len(res)} passed")
sys.exit(0 if all(res) else 1)
