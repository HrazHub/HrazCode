"""Offline tests for the Control Deck API side of settings backup/restore and Insights caching.

Uses a scratch LOCALAPPDATA, a fake file-dialog window and patched autostart hooks, so no real
settings, registry entries or databases are touched.

Run: python -X utf8 tools\\test_settings_api.py
"""
import json
import os
import sys
import tempfile
import threading
import types
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "src"
TMP = Path(tempfile.mkdtemp(prefix="hraz_api_"))
os.environ["LOCALAPPDATA"] = str(TMP / "fake_lad")
sys.path.insert(0, str(SRC))

import openhop_app  # noqa: E402
import openhop_tray  # noqa: E402
import insights  # noqa: E402
import settings_backup as sb  # noqa: E402

res = []


def check(name, ok, detail=""):
    res.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


# ---------------------------------------------------------------- harness
class FakeFileDialog:
    OPEN = 10
    SAVE = 20
    FOLDER = 30


fake_webview = types.ModuleType("webview")
fake_webview.FileDialog = FakeFileDialog
sys.modules["webview"] = fake_webview

auto_state = {"on": False, "calls": []}


def fake_autostart_enabled():
    return auto_state["on"]


def fake_set_autostart(enable):
    auto_state["on"] = bool(enable)
    auto_state["calls"].append(bool(enable))
    openhop_tray.save_setting("start_with_windows", bool(enable))
    return True


openhop_tray.autostart_enabled = fake_autostart_enabled
openhop_tray.set_autostart = fake_set_autostart


class FakeWindow:
    def __init__(self):
        self.next = None
        self.calls = []

    def create_file_dialog(self, dialog_type, **kwargs):
        self.calls.append((dialog_type, kwargs))
        return self.next


api = openhop_app.AvatarControlApi.__new__(openhop_app.AvatarControlApi)
api._window = FakeWindow()
api._pending_backup = None
api._state_cache = {"stale": True}
api._insights_cache = {}
api._insights_lock = threading.Lock()
win = api._window

# ---------------------------------------------------------------- export
r = api.export_settings_backup()
check("export cancel is quiet", r.get("ok") is False and r.get("cancelled") is True and not r.get("message"))

backup_path = TMP / "my-settings"
win.next = str(backup_path)
r = api.export_settings_backup()
saved_path = TMP / "my-settings.json"
check("export writes .json next to a suffix-less pick", r.get("ok") is True and saved_path.is_file(), str(r))
check("save dialog gets a filename and a json filter",
      win.calls[-1][0] == FakeFileDialog.SAVE
      and win.calls[-1][1].get("save_filename") == "HrazCode-settings-backup.json"
      and "json" in win.calls[-1][1].get("file_types", ("",))[0].lower(), str(win.calls[-1]))
doc = json.loads(saved_path.read_text(encoding="utf-8"))
expected_defaults = sb.default_settings()
expected_defaults["start_with_windows"] = fake_autostart_enabled()  # real Windows startup state
check("exported defaults envelope", doc["app"] == "HrazCode" and doc["kind"] == "hrazcode-settings"
      and doc["format"] == 1 and doc["settings"] == expected_defaults, str(doc.get("settings")))
raw_text = saved_path.read_text(encoding="utf-8")
check("export never includes private/disabled keys",
      all(k not in raw_text for k in ("turbo", "share_usage", "antigravity_folder", "update_prefs_v2")))
check("no temp file left behind", not (TMP / "my-settings.json.tmp").exists())

# Change a mix of preferences through the API (the same path the switches use)
changes_in = {
    "theme": "light", "language": "es", "notify_hops": False, "auto_update": False, "auto_tor": False,
    "close_to_tray": False, "hide_limit_banner": False, "opencode_extras": False, "desktop_brand": False,
    "new_chat_on_limit": False, "notify_problems": False, "notify_updates": False,
}
for key, value in changes_in.items():
    rr = api.set_app_setting(key, value)
    check(f"set {key}", rr.get("ok") is True, str(rr))
rr = api.set_app_setting("start_with_windows", True)
check("set start_with_windows uses autostart", rr.get("ok") is True and auto_state["on"] is True)

win.next = str(backup_path)
r = api.export_settings_backup()
doc = json.loads(saved_path.read_text(encoding="utf-8"))
check("backup records the custom values",
      r.get("ok") and all(doc["settings"][k] == v for k, v in changes_in.items())
      and doc["settings"]["start_with_windows"] is True, str(doc["settings"]))

# Move away from the backed-up values again
for key, value in {"theme": "dark", "language": "en", "notify_hops": True, "auto_update": True,
                   "auto_tor": True, "close_to_tray": True, "hide_limit_banner": True,
                   "opencode_extras": True, "desktop_brand": True, "new_chat_on_limit": True,
                   "notify_problems": True, "notify_updates": True}.items():
    api.set_app_setting(key, value)
api.set_app_setting("start_with_windows", False)
current = openhop_tray.load_settings()
current["start_with_windows"] = fake_autostart_enabled()

# ---------------------------------------------------------------- pick errors
bad_json = TMP / "bad.json"
bad_json.write_text("{nope", encoding="utf-8")
win.next = str(bad_json)
r = api.pick_settings_backup()
check("invalid JSON is refused with a message", r.get("ok") is False and r.get("code") == "bad_json" and r.get("message"), str(r))

other_app = TMP / "other.json"
other_app.write_text(json.dumps({"app": "Other", "kind": "hrazcode-settings", "settings": {"theme": "light"}}), encoding="utf-8")
win.next = str(other_app)
r = api.pick_settings_backup()
check("another app's file is refused as not a backup", r.get("ok") is False and r.get("code") == "not_backup" and r.get("message"), str(r))

bad_value = TMP / "badvalue.json"
bad_value.write_text(json.dumps({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {"theme": "neon"}}), encoding="utf-8")
win.next = str(bad_value)
r = api.pick_settings_backup()
check("invalid value names the key", r.get("ok") is False and r.get("code") == "bad_value" and r.get("detail") == "theme", str(r))

huge = TMP / "huge.json"
huge.write_bytes(b" " * (sb.MAX_BACKUP_BYTES + 10))
win.next = str(huge)
r = api.pick_settings_backup()
check("oversized file is refused before parsing", r.get("ok") is False and r.get("code") == "too_big", str(r))
check("failed picks leave nothing pending", api._pending_backup is None)

# ---------------------------------------------------------------- pick cancel & valid pick
win.calls.clear()
win.next = None
r = api.pick_settings_backup()
check("open dialog cancel is quiet", r.get("ok") is False and r.get("cancelled") is True and not r.get("message"))
check("open dialog asks for *.json", win.calls and win.calls[0][0] == FakeFileDialog.OPEN
      and "json" in win.calls[0][1].get("file_types", ("",))[0].lower(), str(win.calls[:1]))

win.next = str(saved_path)
r = api.pick_settings_backup()
expected_changed = {k for k in sb.BACKUP_KEYS if current.get(k) != doc["settings"][k]}
got_changed = {c["key"] for c in r.get("changes", [])}
check("valid pick reports exactly the changed keys", r.get("ok") is True and got_changed == expected_changed,
      f"got={sorted(got_changed)} expected={sorted(expected_changed)}")
check("valid pick reports metadata", r.get("name") == "my-settings.json"
      and r.get("count") == len(sb.BACKUP_KEYS) and r.get("meta", {}).get("app_version") == doc["app_version"])
check("pick does not change settings by itself", openhop_tray.load_settings()["theme"] == "dark")
check("valid pick stores the pending backup", isinstance(api._pending_backup, dict)
      and api._pending_backup["settings"]["theme"] == "light")

# cancel discards pending
r = api.cancel_settings_backup()
check("cancel clears pending", r.get("ok") is True and api._pending_backup is None)
r = api.apply_settings_backup()
check("apply without a picked backup is refused", r.get("ok") is False and r.get("code") == "no_backup" and r.get("message"), str(r))

# ---------------------------------------------------------------- apply
win.next = str(saved_path)
api.pick_settings_backup()
api._state_cache = {"stale": True}
auto_state["calls"].clear()
r = api.apply_settings_backup()
after = openhop_tray.load_settings()
check("apply succeeds", r.get("ok") is True and not r.get("failed") and set(r.get("applied", [])) == expected_changed, str(r))
check("apply restores every backed-up preference",
      all(after[k] == v for k, v in doc["settings"].items() if k != "start_with_windows"),
      str({k: after.get(k) for k in sb.BACKUP_KEYS}))
check("apply restores the Windows startup choice through autostart",
      auto_state["on"] is True and True in auto_state["calls"], str(auto_state))
check("apply returns language/theme/ui_lang for the UI", r.get("language") == "es" and r.get("theme") == "light"
      and isinstance(r.get("ui_lang"), str), str({k: r.get(k) for k in ("language", "theme", "ui_lang")}))
check("apply clears pending and the state cache", api._pending_backup is None and api._state_cache is None)
r = api.apply_settings_backup()
check("apply twice is refused", r.get("ok") is False and r.get("code") == "no_backup")

# ---------------------------------------------------------------- reset
api._state_cache = {"stale": True}
auto_state["calls"].clear()
r = api.reset_app_settings()
after = openhop_tray.load_settings()
defaults = sb.default_settings()
check("reset succeeds", r.get("ok") is True and not r.get("failed"), str(r))
check("reset restores every default", all(after[k] == defaults[k] for k in sb.BACKUP_KEYS)
      and fake_autostart_enabled() is True, str({k: after.get(k) for k in sb.BACKUP_KEYS}))
check("reset returns defaults for the UI", r.get("language") == "auto" and r.get("theme") == "dark", str(r))
check("reset clears the state cache", api._state_cache is None)

# ---------------------------------------------------------------- insights caching
calls = []
real_build = insights.build_insights


def fake_build(days=14, **kwargs):
    calls.append(days)
    return {"ok": True, "days": days, "ranges": [7, 14, 30], "generated": 0, "today": "2026-12-23",
            "opencode": {"ok": True}, "guard": {"ok": True}, "daily": []}


insights.build_insights = fake_build
try:
    api._insights_cache = {}
    api.get_insights(14)
    api.get_insights(14)
    check("insights results are cached per range", calls == [14], str(calls))
    api.get_insights(7)
    check("a different range is built on its own", calls == [14, 7], str(calls))
    api.get_insights(99)
    check("unsupported ranges are clamped before caching", calls == [14, 7, 30], str(calls))
    api.get_insights(30)
    check("clamped range reuses the cache", calls == [14, 7, 30], str(calls))
    api.get_insights(14, refresh=True)
    check("refresh=True skips the cache", calls == [14, 7, 30, 14], str(calls))
    old_cache = openhop_app.INSIGHTS_CACHE_SECONDS
    openhop_app.INSIGHTS_CACHE_SECONDS = 0
    api.get_insights(14)
    openhop_app.INSIGHTS_CACHE_SECONDS = old_cache
    check("expired cache rebuilds", calls == [14, 7, 30, 14, 14], str(calls))

    def broken_build(*a, **k):
        raise RuntimeError("boom")

    insights.build_insights = broken_build
    r = api.get_insights(7, refresh=True)
    check("insights failure returns a safe empty payload", r.get("ok") is False and r.get("ranges") == [7, 14, 30]
          and r["opencode"]["sessions"] == 0 and r["guard"]["all_time_hops"] == 0 and r["daily"] == [], str(r)[:120])
finally:
    insights.build_insights = real_build

failed = res.count(False)
print(f"\n{len(res) - failed}/{len(res)} passed")
sys.exit(1 if failed else 0)
