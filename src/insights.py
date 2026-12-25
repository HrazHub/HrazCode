"""HrazCode Insights: a local-only activity summary for the Control Deck.

Reads two things that already live on this PC:

- OpenCode's own database (read-only): sessions, tokens, cost, projects and models.
- HrazCode's guard counters (guard/usage_days.json and guard/state.json): limits caught,
  IP rotations, continues sent and the connection modes that did the work.

Nothing is uploaded, nothing is written and the 3-second status poll never calls this
module (the API caches results and asks for it on its own slow schedule). A missing,
locked or old-schema database simply reports ok=False: the app keeps working.
"""
from __future__ import annotations

import json
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from ouc_common import GUARD_DIR, GUARD_STATE_FILE, opencode_db_path

INSIGHTS_RANGES = (7, 14, 30)
DEFAULT_DAYS = 14
USAGE_FILE = GUARD_DIR / "usage_days.json"
GUARD_EVENTS = ("limit", "hop", "cont", "good", "spent", "rewall", "untested", "pause")
TOP_N = 5
RECENT_N = 6
MAX_TITLE = 90


def normalize_days(days) -> int:
    """Closest supported range (7, 14 or 30); 14 when the value isn't a number."""
    try:
        value = int(days)
    except (TypeError, ValueError):
        return DEFAULT_DAYS
    if value in INSIGHTS_RANGES:
        return value
    return min(INSIGHTS_RANGES, key=lambda allowed: (abs(allowed - value), allowed))


def _num(value) -> int:
    try:
        n = int(value or 0)
        return n if n > 0 else 0
    except (TypeError, ValueError):
        return 0


def _load_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _basename(path_text) -> str:
    text = str(path_text or "").strip()
    if not text:
        return ""
    norm = text.replace("\\", "/").rstrip("/")
    if not norm:
        return ""
    base = norm.rsplit("/", 1)[-1]
    if len(base) == 2 and base[1] == ":":
        return base.upper()
    return base


def _project_label(name, worktree) -> str:
    label = str(name or "").strip()
    if not label:
        label = _basename(worktree)
    if not label:
        label = "Global"
    return label[:80]


def _parse_model(raw) -> tuple[str, str]:
    """'{"id":"deepseek-v4.1-flash-free","providerID":"opencode"}' -> (id, provider)."""
    if raw is None:
        return "", ""
    if isinstance(raw, dict):
        obj = raw
    else:
        text = str(raw).strip()
        if not text:
            return "", ""
        try:
            obj = json.loads(text)
        except Exception:
            return text[:80], ""
    if isinstance(obj, str):
        return obj.strip()[:80], ""
    if not isinstance(obj, dict):
        return "", ""
    name = obj.get("id") or obj.get("modelID") or obj.get("name") or ""
    provider = obj.get("providerID") or obj.get("provider") or ""
    return str(name).strip()[:80], str(provider).strip()[:40]


def _empty_opencode() -> dict:
    return {
        "ok": False,
        "sessions": 0,
        "projects": 0,
        "tokens": {"total": 0, "input": 0, "output": 0, "cache_read": 0, "cache_write": 0, "reasoning": 0},
        "cost": 0.0,
        "cache_share": 0.0,
        "all_time": {"sessions": 0, "projects": 0},
        "top_projects": [],
        "top_models": [],
        "recent": [],
    }


def _read_opencode(db_path, dates: list[str], start_epoch: float, today_key: str) -> tuple[dict, dict]:
    """Returns (summary, per-day buckets) from OpenCode's database, read-only."""
    out = _empty_opencode()
    by_day: dict[str, dict] = {}
    path = Path(db_path) if db_path else opencode_db_path()
    if not path.is_file():
        return out, by_day
    try:
        conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=1.5)
    except Exception:
        return out, by_day
    try:
        conn.execute("PRAGMA query_only = ON")  # belt and braces: this connection can only read
        tables = {str(r[0]) for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        if "session_v2" not in tables:
            return out, by_day
        cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(session_v2)")}
        time_col = "time_updated" if "time_updated" in cols else ("time_created" if "time_created" in cols else "")
        if not time_col:
            return out, by_day

        def c(name: str, default: str = "NULL") -> str:
            return f"s.{name}" if name in cols else default

        # OpenCode stores milliseconds; very old databases stored seconds. Detect the unit once.
        scale = 1000
        try:
            row = conn.execute(f"SELECT MAX(s.{time_col}) FROM session_v2 s").fetchone()
            if row and row[0] is not None and int(row[0]) < 10_000_000_000:
                scale = 1
        except Exception:
            scale = 1000
        cutoff = start_epoch if scale == 1 else start_epoch * 1000

        all_time = {"sessions": 0, "projects": 0}
        try:
            row = conn.execute("SELECT COUNT(*), COUNT(DISTINCT project_id) FROM session_v2").fetchone()
            if row:
                all_time = {"sessions": _num(row[0]), "projects": _num(row[1])}
        except Exception:
            pass

        projects: dict[str, str] = {}
        if "project" in tables:
            try:
                for pid, worktree, name in conn.execute("SELECT id, worktree, name FROM project"):
                    projects[str(pid)] = _project_label(name, worktree)
            except Exception:
                projects = {}

        sql = (
            "SELECT "
            + ", ".join([
                c("id", "''"), c("project_id", "''"), c("parent_id", "NULL"), c("title", "NULL"),
                c("model", "NULL"), c("cost", "0"), c("tokens_input", "0"), c("tokens_output", "0"),
                c("tokens_cache_read", "0"), c("tokens_cache_write", "0"), c("tokens_reasoning", "0"),
                c("time_created", "NULL"), c("time_updated", "NULL"), c("directory", "NULL"),
            ])
            + f" FROM session_v2 s WHERE s.{time_col} >= ?"
        )
        rows = conn.execute(sql, (cutoff,)).fetchall()
    except Exception:
        return _empty_opencode(), by_day
    finally:
        try:
            conn.close()
        except Exception:
            pass

    day_set = set(dates)
    sessions = 0
    projects_counted: dict[str, dict] = {}
    models_counted: dict[tuple[str, str], dict] = {}
    recent: list[dict] = []
    tok = {"total": 0, "input": 0, "output": 0, "cache_read": 0, "cache_write": 0, "reasoning": 0}
    total_cost = 0.0
    start_ms = start_epoch * 1000

    for row in rows:
        (sid, pid, parent_id, title, model_raw, cost, t_in, t_out, c_read, c_write, t_reason,
         _t_created, t_updated, directory) = row
        t_in, t_out = _num(t_in), _num(t_out)
        c_read, c_write, t_reason = _num(c_read), _num(c_write), _num(t_reason)
        total = t_in + t_out + c_read + c_write
        raw_ts = _num(t_updated)
        if raw_ts <= 0:
            continue
        if scale == 1 and raw_ts < 10_000_000_000:
            upd_s = raw_ts
        elif raw_ts >= 10_000_000_000:
            upd_s = raw_ts // 1000
        else:
            upd_s = raw_ts
        if upd_s * 1000 < start_ms:
            continue
        try:
            day_key = datetime.fromtimestamp(upd_s, timezone.utc).strftime("%Y-%m-%d")
        except Exception:
            continue
        if day_key > today_key:
            day_key = today_key  # clock skew: count it today rather than losing it
        bucket = by_day.setdefault(day_key, {"tokens": 0, "sessions": 0}) if day_key in day_set else None

        sessions += 1
        tok["input"] += t_in
        tok["output"] += t_out
        tok["cache_read"] += c_read
        tok["cache_write"] += c_write
        tok["reasoning"] += t_reason
        tot = total
        try:
            total_cost += float(cost or 0.0)
        except (TypeError, ValueError):
            pass
        if bucket is not None:
            bucket["tokens"] += total
            bucket["sessions"] += 1

        pid_key = str(pid or "")
        label = projects.get(pid_key) or _basename(directory) or "Global"
        pstat = projects_counted.setdefault(pid_key, {"name": label, "sessions": 0, "tokens": 0, "last_active": 0})
        pstat["sessions"] += 1
        pstat["tokens"] += total
        pstat["last_active"] = max(pstat["last_active"], upd_s)

        mname, provider = _parse_model(model_raw)
        mstat = models_counted.setdefault((mname.lower(), provider.lower()), {
            "name": mname, "provider": provider, "sessions": 0, "tokens": 0,
        })
        mstat["sessions"] += 1
        mstat["tokens"] += total

        if not parent_id:
            clean_title = " ".join(str(title or "").split())[:MAX_TITLE]
            recent.append({
                "title": clean_title, "project": label, "model": mname,
                "tokens": total, "updated": upd_s,
            })

    tok["total"] = tok["input"] + tok["output"] + tok["cache_read"] + tok["cache_write"]
    top_projects = sorted(projects_counted.values(), key=lambda p: (-p["tokens"], -p["sessions"], p["name"].lower()))[:TOP_N]
    top_models = sorted(models_counted.values(), key=lambda m: (-m["tokens"], -m["sessions"], m["name"].lower(), m["provider"].lower()))[:TOP_N]
    recent.sort(key=lambda r: r["updated"], reverse=True)
    out = {
        "ok": True,
        "sessions": sessions,
        "projects": len(projects_counted),
        "tokens": tok,
        "cost": round(total_cost, 4),
        "cache_share": round(tok["cache_read"] / tok["total"], 4) if tok["total"] else 0.0,
        "all_time": all_time,
        "top_projects": [dict(p) for p in top_projects],
        "top_models": [dict(m) for m in top_models],
        "recent": recent[:RECENT_N],
    }
    return out, by_day


def _read_guard(usage_path, state_path, dates: list[str]) -> tuple[dict, dict]:
    """Returns (summary, per-day events) from HrazCode's local guard counters."""
    usage = _load_json(Path(usage_path) if usage_path else USAGE_FILE)
    state = _load_json(Path(state_path) if state_path else GUARD_STATE_FILE)
    events = {name: 0 for name in GUARD_EVENTS}
    modes: dict[str, int] = {}
    by_day: dict[str, dict] = {}
    out = {
        "ok": False,
        "events": events,
        "modes": modes,
        "all_time_hops": _num(state.get("hops")),
        "first_day": str(usage.get("first") or "")[:10] if isinstance(usage.get("first"), str) else "",
        "active_days": 0,
    }
    day_map = usage.get("days")
    if not isinstance(day_map, dict):
        return out, by_day
    out["ok"] = True
    day_set = set(dates)
    fallback_hops = 0
    for day_key, rec in day_map.items():
        if not isinstance(rec, dict):
            continue
        hours = rec.get("h") if isinstance(rec.get("h"), dict) else {}
        all_events = {}
        for ev in GUARD_EVENTS:
            arr = hours.get(ev)
            all_events[ev] = sum(_num(x) for x in arr) if isinstance(arr, list) else 0
        if "hop" in all_events:
            fallback_hops += all_events["hop"]
        if day_key not in day_set:
            continue
        day_events = {name: all_events.get(name, 0) for name in ("hop", "limit", "cont")}
        by_day[day_key] = day_events
        any_activity = False
        for ev in GUARD_EVENTS:
            n = all_events.get(ev, 0)
            events[ev] += n
            if n:
                any_activity = True
        rec_modes = rec.get("modes") if isinstance(rec.get("modes"), dict) else {}
        for mode, n in rec_modes.items():
            if isinstance(mode, str) and mode:
                modes[mode] = modes.get(mode, 0) + _num(n)
                if _num(n):
                    any_activity = True
        if any_activity:
            out["active_days"] += 1
    if not out["all_time_hops"]:
        out["all_time_hops"] = fallback_hops
    return out, by_day


def build_insights(days=14, db_path=None, usage_path=None, state_path=None, now=None) -> dict:
    """Build the complete local Insights payload. Never raises on missing or broken data."""
    days = normalize_days(days)
    now_ts = time.time() if now is None else float(now)
    today_utc = datetime.fromtimestamp(now_ts, timezone.utc).date()
    dates = [(today_utc - timedelta(days=days - 1 - i)).isoformat() for i in range(days)]
    today_key = today_utc.isoformat()
    start_dt = datetime(today_utc.year, today_utc.month, today_utc.day, tzinfo=timezone.utc) - timedelta(days=days - 1)
    start_epoch = start_dt.timestamp()

    try:
        opencode, oc_day = _read_opencode(db_path, dates, start_epoch, today_key)
    except Exception:
        opencode, oc_day = _empty_opencode(), {}
    try:
        guard, guard_day = _read_guard(usage_path, state_path, dates)
    except Exception:
        guard, guard_day = {
            "ok": False,
            "events": {name: 0 for name in GUARD_EVENTS},
            "modes": {},
            "all_time_hops": 0,
            "first_day": "",
            "active_days": 0,
        }, {}

    daily = []
    for day in dates:
        oc = oc_day.get(day, {})
        gd = guard_day.get(day, {})
        daily.append({
            "day": day,
            "tokens": _num(oc.get("tokens")),
            "sessions": _num(oc.get("sessions")),
            "hops": _num(gd.get("hop")),
            "limits": _num(gd.get("limit")),
            "continues": _num(gd.get("cont")),
        })

    return {
        "ok": True,
        "days": days,
        "ranges": list(INSIGHTS_RANGES),
        "generated": int(now_ts),
        "today": today_key,
        "opencode": opencode,
        "guard": guard,
        "daily": daily,
    }
