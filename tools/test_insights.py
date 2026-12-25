"""Offline tests for HrazCode Insights (no network, temporary fake data).

Run: python -X utf8 tools\\test_insights.py [scratch dir]
"""
import json
import os
import sqlite3
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "src"
os.environ["LOCALAPPDATA"] = str(Path(sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp()) / "fake_lad_insights")
sys.path.insert(0, str(SRC))
import insights  # noqa: E402

res = []


def check(name, ok, detail=""):
    res.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


def epoch(y, m, d, hh=0, mm=0, ss=0):
    return datetime(y, m, d, hh, mm, ss, tzinfo=timezone.utc).timestamp()


NOW = epoch(2026, 12, 23, 15, 0, 0)
TMP = Path(tempfile.mkdtemp(prefix="hraz_insights_"))


def make_db(path: Path, seconds_scale: bool = False, empty: bool = False) -> None:
    con = sqlite3.connect(str(path))
    con.executescript(
        """
        CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, name TEXT);
        CREATE TABLE session_v2 (
            id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, title TEXT, model TEXT, cost REAL,
            tokens_input INTEGER, tokens_output INTEGER, tokens_cache_read INTEGER,
            tokens_cache_write INTEGER, tokens_reasoning INTEGER,
            time_created INTEGER, time_updated INTEGER, directory TEXT
        );
        """
    )
    con.executemany("INSERT INTO project VALUES (?,?,?)", [
        ("p1", "C:/Users/Test/Projects/alpha", None),
        ("p2", "D:/beta", "Beta App"),
        ("p3", "C:\\", None),
    ])
    if empty:
        con.commit()
        con.close()
        return
    mult = 1 if seconds_scale else 1000

    def ts(y, m, d, hh=0):
        return int(epoch(y, m, d, hh) * mult)

    long_title = "A very long chat title " * 10
    rows = [
        # id, project, parent, title, model, cost, in, out, cache_read, cache_write, reasoning, created, updated, directory
        ("s1", "p1", None, "Fix login", '{"id":"claude-sonnet-5","providerID":"anthropic"}', 0.25,
         1000, 500, 2000, 100, 300, ts(2026, 12, 23, 10), ts(2026, 12, 23, 11), "C:/Users/Test/Projects/alpha"),
        ("s2", "p1", "s1", "helper", '{"id":"claude-sonnet-5","providerID":"anthropic"}', 0.0,
         400, 100, 0, 0, 0, ts(2026, 12, 23, 11), ts(2026, 12, 23, 12), "C:/Users/Test/Projects/alpha"),
        ("s3", "p2", None, None, '{"id":"deepseek-v4.1-flash-free","providerID":"opencode"}', 0.0,
         2000, 1000, 0, 0, 0, ts(2026, 12, 20, 8), ts(2026, 12, 20, 9), "D:/beta"),
        ("s4", "p3", None, "Old chat", None, 0.0, 5000, 0, 0, 0, 0,
         ts(2026, 11, 1, 8), ts(2026, 11, 1, 9), None),
        ("s5", "p2", None, "Bad model", "not-json-model", 0.0,
         10, 0, 0, 0, 0, ts(2026, 12, 15, 8), ts(2026, 12, 15, 9), "D:/beta"),
        ("s6", "p2", None, long_title, '{"id":"gpt-6","providerID":"jarvis"}', 0.0,
         0, 0, 0, 0, 0, ts(2026, 12, 22, 8), ts(2026, 12, 22, 9), "D:/beta"),
    ]
    con.executemany("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    con.commit()
    con.close()


DB = TMP / "opencode.db"
make_db(DB)
USAGE = TMP / "usage_days.json"
STATE = TMP / "state.json"


def hours(**events):
    out = {}
    for name, pairs in events.items():
        arr = [0] * 24
        for hour, n in pairs:
            arr[hour] = n
        out[name] = arr
    return out


USAGE.write_text(json.dumps({
    "inst": "x" * 32,
    "first": "2026-11-01",
    "days": {
        "2026-12-23": {"h": hours(limit=[(3, 3)], hop=[(3, 2)], cont=[(3, 2)], good=[(4, 1)]), "modes": {"warp": 2}},
        "2026-12-22": {"h": hours(limit=[(5, 1)], hop=[(5, 1)], cont=[(5, 1)], spent=[(5, 1)]), "modes": {"tor": 1}},
        "2026-12-21": {"h": hours(rewall=[(1, 0)]), "modes": {}},
        "2026-11-01": {"h": hours(hop=[(1, 99)], limit=[(1, 99)]), "modes": {"warp": 99}},
    },
    "sent": [],
}), encoding="utf-8")
STATE.write_text(json.dumps({"hops": 7}), encoding="utf-8")

# ---------------------------------------------------------------- normalize_days
check("normalize_days keeps supported ranges", [insights.normalize_days(x) for x in (7, 14, 30)] == [7, 14, 30])
check("normalize_days picks the closest range", [insights.normalize_days(x) for x in (5, 10, 20, 25)] == [7, 7, 14, 30])
check("normalize_days falls back to 14", insights.normalize_days("abc") == 14 and insights.normalize_days(None) == 14)

# ---------------------------------------------------------------- 14 day range
d14 = insights.build_insights(14, db_path=DB, usage_path=USAGE, state_path=STATE, now=NOW)
oc, gd, daily = d14["opencode"], d14["guard"], d14["daily"]
check("build reports ok/days/today", d14["ok"] and d14["days"] == 14 and d14["today"] == "2026-12-23", str(d14.get("today")))
check("14 daily buckets, zero-filled and ending today",
      len(daily) == 14 and daily[0]["day"] == "2026-12-10" and daily[-1]["day"] == "2026-12-23",
      f"{daily[0]['day']}..{daily[-1]['day']}")
check("OpenCode data is read", oc["ok"] and oc["sessions"] == 5 and oc["projects"] == 2,
      f"ok={oc['ok']} sessions={oc['sessions']} projects={oc['projects']}")
t = oc["tokens"]
check("token totals add up",
      (t["input"], t["output"], t["cache_read"], t["cache_write"], t["reasoning"], t["total"]) == (3410, 1600, 2000, 100, 300, 7110),
      str(t))
check("cost and cache share", abs(oc["cost"] - 0.25) < 1e-9 and abs(oc["cache_share"] - round(2000 / 7110, 4)) < 1e-9,
      f"cost={oc['cost']} share={oc['cache_share']}")
check("all-time totals include older chats", oc["all_time"] == {"sessions": 6, "projects": 3}, str(oc["all_time"]))
tp = oc["top_projects"]
check("top projects: basename / name / tokens order",
      len(tp) == 2 and tp[0]["name"] == "alpha" and tp[0]["tokens"] == 4100 and tp[0]["sessions"] == 2
      and tp[1]["name"] == "Beta App" and tp[1]["tokens"] == 3010 and tp[1]["sessions"] == 3,
      str(tp))
tm = oc["top_models"]
check("top models: parsed JSON, sessions and tokens",
      tm[0]["name"] == "claude-sonnet-5" and tm[0]["provider"] == "anthropic" and tm[0]["sessions"] == 2
      and tm[0]["tokens"] == 4100 and tm[1]["name"] == "deepseek-v4.1-flash-free" and tm[1]["provider"] == "opencode",
      str(tm[:2]))
check("plain-text model falls back to its name", any(m["name"] == "not-json-model" and m["provider"] == "" for m in tm), str(tm))
rec = oc["recent"]
check("recent chats: root sessions only, newest first, child excluded",
      len(rec) == 4 and rec[0]["title"] == "Fix login" and rec[0]["project"] == "alpha"
      and rec[0]["model"] == "claude-sonnet-5" and rec[0]["tokens"] == 3600
      and int(rec[0]["updated"]) == int(epoch(2026, 12, 23, 11)),
      str(rec[:1]))
check("recent: empty title stays empty, long title trimmed to 90",
      rec[2]["title"] == "" and len(rec[1]["title"]) == 90, f"{rec[1]['title']!r} len={len(rec[1]['title'])}")
check("guard events are summed inside the range only",
      gd["ok"] and gd["events"]["limit"] == 4 and gd["events"]["hop"] == 3 and gd["events"]["cont"] == 3
      and gd["events"]["good"] == 1 and gd["events"]["spent"] == 1 and gd["events"]["rewall"] == 0,
      str(gd["events"]))
check("guard modes and active days", gd["modes"] == {"warp": 2, "tor": 1} and gd["active_days"] == 2, f"{gd['modes']} {gd['active_days']}")
check("all-time hops from state.json", gd["all_time_hops"] == 7, str(gd["all_time_hops"]))
check("first day kept", gd["first_day"] == "2026-11-01", gd["first_day"])
check("today's bucket merges OpenCode and guard",
      daily[-1] == {"day": "2026-12-23", "tokens": 4100, "sessions": 2, "hops": 2, "limits": 3, "continues": 2},
      str(daily[-1]))
check("yesterday's bucket", daily[-2] == {"day": "2026-12-22", "tokens": 0, "sessions": 1, "hops": 1, "limits": 1, "continues": 1},
      str(daily[-2]))

# ---------------------------------------------------------------- 7 and 30 day ranges
d7 = insights.build_insights(7, db_path=DB, usage_path=USAGE, state_path=STATE, now=NOW)
check("7 day range drops older sessions", d7["days"] == 7 and d7["opencode"]["sessions"] == 4
      and d7["opencode"]["tokens"]["total"] == 7100 and len(d7["daily"]) == 7, str(d7["opencode"]["sessions"]))
check("7 day range has no plain-text model chat", all(m["name"] != "not-json-model" for m in d7["opencode"]["top_models"]))
check("7 day range keeps the guard events", d7["guard"]["events"]["limit"] == 4 and d7["guard"]["events"]["hop"] == 3)
d30 = insights.build_insights(99, db_path=DB, usage_path=USAGE, state_path=STATE, now=NOW)
check("out-of-range days are clamped to 30", d30["days"] == 30 and len(d30["daily"]) == 30
      and d30["opencode"]["sessions"] == 5, str(d30["days"]))

# ---------------------------------------------------------------- missing / broken data
missing = insights.build_insights(7, db_path=TMP / "nope.db", usage_path=TMP / "nope.json", state_path=TMP / "nope.json", now=NOW)
check("missing files: still ok, sections flagged, daily zero-filled",
      missing["ok"] and not missing["opencode"]["ok"] and not missing["guard"]["ok"]
      and len(missing["daily"]) == 7 and all(d["tokens"] == 0 and d["hops"] == 0 for d in missing["daily"]))
check("missing files: guard events present as zeros", missing["guard"]["events"]["limit"] == 0 and missing["guard"]["modes"] == {})

corrupt_db = TMP / "corrupt.db"
corrupt_db.write_text("this is not a sqlite database", encoding="utf-8")
bad_usage = TMP / "bad_usage.json"
bad_usage.write_text("{not json", encoding="utf-8")
broken = insights.build_insights(7, db_path=corrupt_db, usage_path=bad_usage, state_path=STATE, now=NOW)
check("corrupt database does not crash", broken["ok"] and not broken["opencode"]["ok"] and broken["opencode"]["sessions"] == 0)
check("broken usage file reports guard ok=False", not broken["guard"]["ok"] and broken["guard"]["all_time_hops"] == 7)

empty_db = TMP / "empty.db"
make_db(empty_db, empty=True)
empty = insights.build_insights(7, db_path=empty_db, usage_path=USAGE, state_path=STATE, now=NOW)
check("empty schema is ok with zero chats", empty["opencode"]["ok"] and empty["opencode"]["sessions"] == 0
      and empty["opencode"]["all_time"] == {"sessions": 0, "projects": 0} and empty["opencode"]["recent"] == [])

old_db = TMP / "old_schema.db"
con = sqlite3.connect(str(old_db))
con.execute("CREATE TABLE session (id TEXT PRIMARY KEY)")
con.commit()
con.close()
old = insights.build_insights(7, db_path=old_db, usage_path=USAGE, state_path=STATE, now=NOW)
check("old schema without session_v2 reports ok=False", not old["opencode"]["ok"] and old["ok"])

sec_db = TMP / "seconds.db"
make_db(sec_db, seconds_scale=True)
sec = insights.build_insights(7, db_path=sec_db, usage_path=USAGE, state_path=STATE, now=NOW)
check("seconds-scale timestamps are detected", sec["opencode"]["ok"] and sec["opencode"]["sessions"] == 4
      and sec["daily"][-1]["tokens"] == 4100, f"sessions={sec['opencode']['sessions']} today={sec['daily'][-1]['tokens']}")

# ---------------------------------------------------------------- helpers
check("_parse_model handles dict, JSON text, plain text and junk",
      insights._parse_model({"id": "m", "providerID": "p"}) == ("m", "p")
      and insights._parse_model('{"id":"x/y","providerID":"z"}') == ("x/y", "z")
      and insights._parse_model("plain") == ("plain", "")
      and insights._parse_model(None) == ("", "") and insights._parse_model("") == ("", ""))
check("_basename handles slashes, backslashes and drive roots",
      insights._basename("C:/Users/Test/proj/") == "proj" and insights._basename("C:\\") == "C:"
      and insights._basename("") == "" and insights._basename("D:/") == "D:")
check("_project_label falls back to Global", insights._project_label("", "") == "Global"
      and insights._project_label("  Named  ", "C:/x") == "Named")

failed = res.count(False)
print(f"\n{len(res) - failed}/{len(res)} passed")
sys.exit(1 if failed else 0)
