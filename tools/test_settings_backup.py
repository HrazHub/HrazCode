"""Offline tests for HrazCode settings backup & restore.

Run: python -X utf8 tools\\test_settings_backup.py [scratch dir]
"""
import json
import os
import sys
import tempfile
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "src"
os.environ["LOCALAPPDATA"] = str(Path(sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp()) / "fake_lad_backup")
sys.path.insert(0, str(SRC))
import settings_backup as sb  # noqa: E402
from openhop_tray import DEFAULT_SETTINGS  # noqa: E402
from ouc_common import VERSION  # noqa: E402

res = []


def check(name, ok, detail=""):
    res.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


def raises(fn, code, detail=None):
    try:
        fn()
    except sb.BackupError as exc:
        return exc.code == code and (detail is None or exc.detail == detail)
    except Exception:
        return False
    return False


# ---------------------------------------------------------------- key selection
check("every backup key is a known HrazCode setting",
      all(k in DEFAULT_SETTINGS for k in sb.BACKUP_KEYS), str([k for k in sb.BACKUP_KEYS if k not in DEFAULT_SETTINGS]))
check("no duplicates in BACKUP_KEYS", len(sb.BACKUP_KEYS) == len(set(sb.BACKUP_KEYS)))
for key in ("turbo", "share_usage", "antigravity_folder", "update_prefs_v2", "tray_tip_shown", "autostart_configured"):
    check(f"'{key}' is never exported", key not in sb.BACKUP_KEYS)
check("defaults cover every backup key", set(sb.default_settings()) == set(sb.BACKUP_KEYS)
      and all(sb.default_settings()[k] == DEFAULT_SETTINGS[k] for k in sb.BACKUP_KEYS))

# ---------------------------------------------------------------- build_backup
custom = {"theme": "light", "language": "es", "close_to_tray": False, "notify_hops": False,
          "opencode_extras": False, "auto_tor": False, "turbo": True, "share_usage": True,
          "antigravity_folder": "C:/secret/path"}
b = sb.build_backup(custom, version="4.0.0", now=1234567890)
check("backup envelope", b["app"] == "HrazCode" and b["kind"] == "hrazcode-settings" and b["format"] == 1
      and b["app_version"] == "4.0.0" and b["created"] == 1234567890, str({k: b[k] for k in b if k != "settings"}))
s = b["settings"]
check("valid values are kept", s["theme"] == "light" and s["language"] == "es" and s["close_to_tray"] is False
      and s["notify_hops"] is False and s["opencode_extras"] is False and s["auto_tor"] is False)
check("missing values are filled from defaults", s["auto_update"] is True and s["theme"] != "dark" and len(s) == len(sb.BACKUP_KEYS))
check("disabled/private/internal keys are left out", all(k not in s for k in ("turbo", "share_usage", "antigravity_folder")))
bad_saved = sb.build_backup({"theme": "purple", "language": 5, "close_to_tray": "yes", "notify_problems": False})
check("invalid stored values fall back to defaults without raising",
      bad_saved["settings"]["theme"] == "dark" and bad_saved["settings"]["language"] == "auto"
      and bad_saved["settings"]["close_to_tray"] is True and bad_saved["settings"]["notify_problems"] is False)
check("default version comes from ouc_common", sb.build_backup({})["app_version"] == VERSION)
txt = sb.backup_to_json(custom, version="4.0.0", now=1234567890)
check("backup_to_json is readable UTF-8 JSON with a trailing newline",
      txt.endswith("\n") and json.loads(txt)["settings"]["theme"] == "light" and "secret" not in txt)

# ---------------------------------------------------------------- parse_backup
parsed = sb.parse_backup(txt)
check("round trip from text", parsed["settings"] == b["settings"] and parsed["meta"]["app_version"] == "4.0.0"
      and parsed["meta"]["created"] == 1234567890 and parsed["meta"]["ignored"] == 0)
check("round trip from bytes with a BOM", sb.parse_backup(b"\xef\xbb\xbf" + txt.encode("utf-8"))["settings"] == b["settings"])
check("round trip from an already-parsed dict", sb.parse_backup(json.loads(txt))["settings"] == b["settings"])
unknown = sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {"theme": "light", "future_switch": True}})
check("unknown keys are ignored and counted", unknown["settings"] == {"theme": "light"} and unknown["meta"]["ignored"] == 1)
check("format defaults to 1 when omitted", sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {"theme": "auto"}})["settings"]["theme"] == "auto")
check("bad created/version metadata is tolerated",
      sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "created": "x", "app_version": [1], "settings": {"theme": "light"}})["meta"] == {"app_version": "", "created": 0, "ignored": 0})

check("bad JSON text", raises(lambda: sb.parse_backup("{oops"), "bad_json"))
check("invalid UTF-8 bytes", raises(lambda: sb.parse_backup(b"\xff\xfe\x00\x01"), "bad_json"))
check("non-text, non-dict input", raises(lambda: sb.parse_backup(123), "bad_json"))
check("JSON list is not a backup", raises(lambda: sb.parse_backup("[]"), "not_backup"))
check("other app is not a backup", raises(lambda: sb.parse_backup({"app": "OpenHOP", "kind": "hrazcode-settings", "settings": {"theme": "light"}}), "not_backup"))
check("other kind is not a backup", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "something", "settings": {"theme": "light"}}), "not_backup"))
check("missing settings is not a backup", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings"}), "not_backup"))
check("list settings is not a backup", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": []}), "not_backup"))
check("bool format is rejected", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "format": True, "settings": {"theme": "light"}}), "not_backup"))
check("newer format is refused", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "format": 2, "settings": {"theme": "light"}}), "unsupported"))
check("empty settings is refused", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {}}), "empty"))
check("only unknown keys is refused as empty", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {"x": 1}}), "empty"))
check("numeric bool is refused", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {"close_to_tray": 1}}), "bad_value", "close_to_tray"))
check("string bool is refused", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {"auto_update": "true"}}), "bad_value", "auto_update"))
check("bad language is refused", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {"language": "fr"}}), "bad_value", "language"))
check("bad theme is refused", raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {"theme": "blue"}}), "bad_value", "theme"))
check("one bad value rejects the whole file",
      raises(lambda: sb.parse_backup({"app": "HrazCode", "kind": "hrazcode-settings", "settings": {"theme": "light", "notify_hops": "no"}}), "bad_value", "notify_hops"))
check("oversized text is refused", raises(lambda: sb.parse_backup(" " * (sb.MAX_BACKUP_BYTES + 1)), "too_big"))
check("oversized bytes are refused", raises(lambda: sb.parse_backup(b"x" * (sb.MAX_BACKUP_BYTES + 1)), "too_big"))

# ---------------------------------------------------------------- diff_settings
cur = sb.default_settings()
cur["start_with_windows"] = True
diff = sb.diff_settings(cur, {"theme": "light", "language": cur["language"], "close_to_tray": cur["close_to_tray"]})
check("diff lists only changed keys", diff == [{"key": "theme", "from": cur["theme"], "to": "light"}], str(diff))
diff2 = sb.diff_settings({"theme": "dark", "language": "en", "auto_update": False}, sb.default_settings())
check("diff catches several changes", {c["key"] for c in diff2} == {"language", "auto_update"}, str(diff2))
check("diff is empty when nothing changed", sb.diff_settings(sb.default_settings(), sb.default_settings()) == [])
check("diff ignores keys missing from the backup and unknown keys",
      sb.diff_settings({}, {"theme": "dark", "unknown": 1}) == [])

failed = res.count(False)
print(f"\n{len(res) - failed}/{len(res)} passed")
sys.exit(1 if failed else 0)
