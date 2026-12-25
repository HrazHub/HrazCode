"""HrazCode settings backup & restore (plain JSON).

Only the user-facing preference keys travel in a backup: tray and notification
switches, update preferences, OpenCode extras, language and theme. No file paths,
tokens, proxies or internal markers are exported, and restoring validates every
key and value before anything is applied.
"""
from __future__ import annotations

import json
import time

from ouc_common import LANGUAGES, VERSION
from openhop_tray import DEFAULT_SETTINGS

BACKUP_APP = "HrazCode"
BACKUP_KIND = "hrazcode-settings"
BACKUP_FORMAT = 1
MAX_BACKUP_BYTES = 256 * 1024

BOOL_KEYS = (
    "close_to_tray",
    "start_with_windows",
    "notify_problems",
    "notify_hops",
    "notify_updates",
    "desktop_brand",
    "opencode_extras",
    "hide_limit_banner",
    "auto_update",
    "auto_tor",
    "new_chat_on_limit",
)
CHOICE_KEYS = {"language": tuple(LANGUAGES), "theme": ("auto", "dark", "light")}
BACKUP_KEYS = BOOL_KEYS + ("language", "theme")


class BackupError(ValueError):
    """A backup file that can't be restored. `.code` is stable, `.detail` names the key."""

    def __init__(self, code: str, detail: str = ""):
        super().__init__(detail or code)
        self.code = code
        self.detail = detail


def _clean_one(key: str, value) -> object:
    if key in BOOL_KEYS:
        if not isinstance(value, bool):
            raise BackupError("bad_value", key)
        return value
    allowed = CHOICE_KEYS[key]
    if not isinstance(value, str) or value not in allowed:
        raise BackupError("bad_value", key)
    return value


def _clean_settings(settings: dict) -> dict:
    out: dict = {}
    for key in BACKUP_KEYS:
        if key not in settings:
            continue
        out[key] = _clean_one(key, settings[key])
    return out


def default_settings() -> dict:
    """The default value of every key a backup carries."""
    return {key: DEFAULT_SETTINGS[key] for key in BACKUP_KEYS}


def build_backup(settings: dict, version: str | None = None, now: float | None = None) -> dict:
    """Complete, always-valid backup document from a settings dict. Bad stored values fall back to defaults."""
    clean = default_settings()
    if isinstance(settings, dict):
        for key in BACKUP_KEYS:
            if key in settings:
                try:
                    clean[key] = _clean_one(key, settings[key])
                except BackupError:
                    pass
    return {
        "app": BACKUP_APP,
        "kind": BACKUP_KIND,
        "format": BACKUP_FORMAT,
        "app_version": str(version or VERSION),
        "created": int(time.time() if now is None else now),
        "settings": clean,
    }


def backup_to_json(settings: dict, version: str | None = None, now: float | None = None) -> str:
    return json.dumps(build_backup(settings, version=version, now=now), indent=2, ensure_ascii=False) + "\n"


def parse_backup(data) -> dict:
    """Validate a backup (JSON text, bytes or an already-parsed dict).

    Returns {"settings": {...}, "meta": {"app_version": str, "created": int, "ignored": int}}.
    Raises BackupError with code bad_json | not_backup | unsupported | empty | bad_value | too_big.
    """
    if isinstance(data, (bytes, bytearray)):
        raw_bytes = bytes(data)
        if len(raw_bytes) > MAX_BACKUP_BYTES:
            raise BackupError("too_big")
        try:
            text = raw_bytes.decode("utf-8-sig")
        except Exception:
            raise BackupError("bad_json") from None
        try:
            obj = json.loads(text)
        except Exception:
            raise BackupError("bad_json") from None
    elif isinstance(data, str):
        if len(data.encode("utf-8", "ignore")) > MAX_BACKUP_BYTES:
            raise BackupError("too_big")
        try:
            obj = json.loads(data.lstrip("\ufeff"))
        except Exception:
            raise BackupError("bad_json") from None
    elif isinstance(data, dict):
        obj = data
    else:
        raise BackupError("bad_json")

    if not isinstance(obj, dict):
        raise BackupError("not_backup")
    if obj.get("app") != BACKUP_APP or obj.get("kind") != BACKUP_KIND:
        raise BackupError("not_backup")
    fmt = obj.get("format", BACKUP_FORMAT)
    if isinstance(fmt, bool) or not isinstance(fmt, int):
        raise BackupError("not_backup")
    if fmt < 1:
        raise BackupError("not_backup")
    if fmt > BACKUP_FORMAT:
        raise BackupError("unsupported")
    raw_settings = obj.get("settings")
    if not isinstance(raw_settings, dict):
        raise BackupError("not_backup")
    clean = _clean_settings(raw_settings)
    if not clean:
        raise BackupError("empty")

    created = obj.get("created")
    if isinstance(created, bool) or not isinstance(created, (int, float)) or created <= 0:
        created = 0
    version = obj.get("app_version")
    version_text = str(version)[:40] if isinstance(version, (str, int, float)) and not isinstance(version, bool) else ""
    return {
        "settings": clean,
        "meta": {
            "app_version": version_text,
            "created": int(created),
            "ignored": max(0, len(raw_settings) - len(clean)),
        },
    }


def diff_settings(current: dict, incoming: dict) -> list[dict]:
    """Keys from `incoming` whose value differs from `current` (only backup keys are compared)."""
    changes = []
    for key in BACKUP_KEYS:
        if key not in incoming:
            continue
        old = current.get(key, DEFAULT_SETTINGS.get(key))
        if old != incoming[key]:
            changes.append({"key": key, "from": old, "to": incoming[key]})
    return changes
