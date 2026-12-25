"""Offline tests for HrazCode notices and maintenance mode (no network).

Run: python -X utf8 tools\\test_notices.py [scratch dir]   (fake LOCALAPPDATA)
"""
import io
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

SRC = Path(__file__).resolve().parent.parent / "src"
os.environ["LOCALAPPDATA"] = str(Path(sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp()) / "fake_lad_notices")
sys.path.insert(0, str(SRC))
os.environ["OPENHOP_TURBO"] = "0"   # Turbo stays off for HrazCode; the list handling is checked on its own below
import notices  # noqa: E402
import turbo  # noqa: E402

res = []


def check(name, ok, detail=""):
    res.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


M = 60
S = notices.sanitize

# ---------------------------------------------------------------- configuration
check("HrazCode reads notices from HrazHub/HrazCode on GitHub",
      notices.NOTICES_URL == "https://raw.githubusercontent.com/HrazHub/HrazCode/main/notices.json", notices.NOTICES_URL)
check("old openhop.cfd server is disabled", notices.LEGACY_NOTICES_URL == "" and notices.PRIVATE_SERVER_ENABLED is True)
check("no ad delivery", notices.AD_GO == "" and notices.AD_MEDIA == "")
check("maintenance skip flag is skip_maintenance.flag", notices.SKIP_FILE.name == "skip_maintenance.flag")

# ---------------------------------------------------------------- refresh timing
check("normal = 5 min", notices.REFRESH_EVERY == 5 * M)
check("no field -> 5 min", S({})["next_check_s"] == 5 * M)
check("server asks 60 min -> 60", S({"next_check_s": 3600})["next_check_s"] == 60 * M)
check("server asks 30 min -> 30", S({"next_check_s": 1800})["next_check_s"] == 30 * M)
check("server asks 1 min -> still 5 (can't shorten)", S({"next_check_s": 60})["next_check_s"] == 5 * M)
check("0 -> 5", S({"next_check_s": 0})["next_check_s"] == 5 * M)
check("junk -> 5", S({"next_check_s": "x"})["next_check_s"] == 5 * M and S({"next_check_s": -5})["next_check_s"] == 5 * M)
check("huge -> 60 max", S({"next_check_s": 10 ** 8})["next_check_s"] == 60 * M)
check("not a dict -> 5", S(None)["next_check_s"] == 5 * M)

W = notices.next_wait
mid = 0.5  # rand=0.5 -> no jitter
check("ok, normal -> 5 min", W(True, 0, 300, mid) == 5 * M)
check("ok, low-spend -> 60 min", W(True, 0, 3600, mid) == 60 * M)
check("ok, bad hint -> 5", W(True, 0, 5, mid) == 5 * M and W(True, 0, 0, mid) == 5 * M)
check("fail 1 -> 5", W(False, 1, 3600, mid) == 5 * M)
check("fail 2 -> 10", W(False, 2, 300, mid) == 10 * M)
check("fail 3 -> 20", W(False, 3, 300, mid) == 20 * M)
check("fail 4 -> 40", W(False, 4, 300, mid) == 40 * M)
check("fail 9 -> still 40", W(False, 9, 300, mid) == 40 * M)
check("jitter low end -10 %", abs(W(True, 0, 300, 0.0) - 5 * M * 0.9) < 1e-6)
check("jitter high end +10 %", abs(W(True, 0, 300, 1.0) - 5 * M * 1.1) < 1e-6)
rs = [W(True, 0, 300) for _ in range(200)]
check("random waits stay within +-10 %", all(5 * M * 0.9 <= r <= 5 * M * 1.1 for r in rs) and len(set(rs)) > 50)
check("a stale copy is trusted well past the longest wait", notices.TRUST_CACHE_FOR >= 3 * notices.MAX_WAIT)


# ---------------------------------------------------------------- live endpoint (patched) and cache
class Reply(io.BytesIO):
    status = 200

    def __init__(self, url, payload):
        raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode("utf-8")
        super().__init__(raw)
        self.url = url

    def geturl(self):
        return self.url


live = notices.NOTICES_URL
live_data = {"v": 1, "updated": 100, "maintenance": {"mode": "off"}, "notices": []}
urls = []


def plain_only():
    """Skip the commit-feed lookup so these tests exercise the plain main-branch path."""
    return patch.object(notices, "_pinned_url", return_value="")


def serve_response(replies):
    def open_url(req, timeout):
        urls.append(req.full_url)
        response = replies[req.full_url]
        if isinstance(response, Exception):
            raise response
        return response
    return patch.object(notices, "_urlopen", side_effect=open_url)


with patch.object(notices, "_turbo_since", return_value=-1), plain_only(), serve_response({live: Reply(live, live_data)}):
    check("successful check asks only GitHub raw, once", notices.fetch() and urls == [live], str(urls))
    check("keeps the live response with its source", notices._cached()["updated"] == 100
          and json.loads(notices.CACHE_FILE.read_text(encoding="utf-8")).get("source") == live)

# Old openhop caches without our source marker (or from another server) are never trusted.
old_cache = {"fetched": int(time.time()), "data": S({"maintenance": {"mode": "block"}})}
notices.CACHE_FILE.write_text(json.dumps(old_cache), encoding="utf-8")
check("a cache from an older openhop build is ignored", notices._cached()["maintenance"]["mode"] == "off")
old_cache["source"] = "https://openhop.cfd/notices.json"
notices.CACHE_FILE.write_text(json.dumps(old_cache), encoding="utf-8")
check("a cache from another server is ignored", notices._cached()["maintenance"]["mode"] == "off")
old_cache["source"] = live
old_cache["fetched"] = int(time.time()) - notices.TRUST_CACHE_FOR - 5
notices.CACHE_FILE.write_text(json.dumps(old_cache), encoding="utf-8")
check("an expired cache is ignored (fail open)", notices._cached()["maintenance"]["mode"] == "off")

# Restore a good copy and try bad replies: nothing replaces it, and no fallback URL is requested.
with patch.object(notices, "_turbo_since", return_value=-1), plain_only(), serve_response({live: Reply(live, live_data)}):
    notices.fetch()
for failed in (HTTPError(live, 503, "unavailable", {}, None), Reply(live, {}), Reply("https://example.com", live_data),
               Reply(live, b"not json"), Reply(live, {**live_data, "v": 2}), Reply("<html>", b"x" * (notices.MAX_BYTES + 5))):
    urls.clear()
    with patch.object(notices, "_turbo_since", return_value=-1), plain_only(), serve_response({live: failed}):
        check(f"failed check ({type(failed).__name__}) returns False and asks only GitHub", not notices.fetch() and urls == [live], str(urls))
    check("last good copy stays in place after a failed check", notices._cached()["updated"] == 100)

# The request goes straight out (no local proxy/WARP) and asks for no-cache.
seen_opener = []


class _Opener:
    def open(self, req, timeout):
        seen_opener.append((req.full_url, dict(req.header_items()), timeout))
        return Reply(req.full_url, live_data)


with patch.object(notices.urllib.request, "build_opener", side_effect=lambda *h: _Opener()) as bo, \
        patch.object(notices, "_turbo_since", return_value=-1), plain_only():
    ok_direct = notices.fetch()
check("notices go directly to GitHub with no-cache headers",
      ok_direct and bo.call_count >= 1 and seen_opener and seen_opener[-1][0] == live
      and seen_opener[-1][1].get("Cache-control") == "no-cache", str(seen_opener[-1:])[:160])

# ---------------------------------------------------------------- Turbo list handling
imported_turbo = []
with patch.object(notices, "_turbo_since", return_value=1234), plain_only(), \
        serve_response({live + "?turbo_since=1234": Reply(live + "?turbo_since=1234", {**live_data, "updated": 120, "turbo": {"ok": True, "entries": [["abc", "2026-11-26", "w", 1]]}})}), \
        patch.object(turbo, "save_feed", side_effect=lambda body: imported_turbo.append(body)):
    urls.clear()
    check("when the guard asks for the list, one request carries turbo_since", notices.fetch() and urls == [live + "?turbo_since=1234"], str(urls))
check("the Turbo body is handed to turbo.save_feed", imported_turbo and imported_turbo[0]["entries"] == [["abc", "2026-11-26", "w", 1]])
check("the notices cache never stores the Turbo list", "turbo" not in notices._cached() and notices._cached()["updated"] == 120)
urls.clear()
with patch.object(notices, "_turbo_since", return_value=-1), plain_only(), serve_response({live: Reply(live, live_data)}):
    check("Turbo off: plain request, no list", notices.fetch() and urls == [live] and turbo.feed_since() == -1)

# ---------------------------------------------------------------- fresh notices via the newest commit on main
ATOM = b"""<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>tag:github.com,2008:/HrazHub/HrazCode/commits/main</id>
  <entry><id>tag:github.com,2008:Grit::Commit/0123456789abcdef0123456789abcdef01234567</id></entry>
</feed>"""
pinned = "https://raw.githubusercontent.com/HrazHub/HrazCode/0123456789abcdef0123456789abcdef01234567/notices.json"


def atom_reply():
    return Reply(notices.COMMITS_ATOM, ATOM)


urls.clear()
with patch.object(notices, "_turbo_since", return_value=-1), \
        serve_response({notices.COMMITS_ATOM: atom_reply(), pinned: Reply(pinned, {**live_data, "updated": 130})}):
    got = notices.fetch()
check("notices are read at the newest commit on main (fresh, not CDN-cached)", got and urls == [notices.COMMITS_ATOM, pinned], str(urls))
check("pinned notices response is kept as the cache", notices._cached()["updated"] == 130)
urls.clear()
with patch.object(notices, "_turbo_since", return_value=-1), \
        serve_response({notices.COMMITS_ATOM: OSError("feed down"), live: Reply(live, {**live_data, "updated": 140})}):
    got = notices.fetch()
check("without the commit feed it falls back to the main notices URL", got and urls == [notices.COMMITS_ATOM, live] and notices._cached()["updated"] == 140, str(urls))
urls.clear()
with patch.object(notices, "_turbo_since", return_value=-1), \
        serve_response({notices.COMMITS_ATOM: atom_reply(), pinned: HTTPError(pinned, 503, "down", {}, None), live: Reply(live, {**live_data, "updated": 150})}):
    got = notices.fetch()
check("if the pinned copy fails, the same check retries the main URL", got and urls == [notices.COMMITS_ATOM, pinned, live] and notices._cached()["updated"] == 150, str(urls))
urls.clear()
with patch.object(notices, "_turbo_since", return_value=77), \
        serve_response({notices.COMMITS_ATOM: atom_reply(), pinned + "?turbo_since=77": Reply(pinned + "?turbo_since=77", {**live_data, "updated": 160})}):
    got = notices.fetch()
check("pinned URL carries turbo_since when Turbo asks for it", got and urls == [notices.COMMITS_ATOM, pinned + "?turbo_since=77"], str(urls))
with patch.object(notices, "_urlopen", side_effect=AssertionError("must not fetch")):
    check("_pinned_url only resolves the notices URL", notices._pinned_url("https://example.com/notices.json", 5) == "")
with patch.object(notices, "_urlopen", side_effect=lambda req, timeout: Reply(notices.COMMITS_ATOM, b"<html>no commit here</html>")):
    check("a commit feed without a commit id falls back (no pinned URL)", notices._pinned_url(live, 5) == "")

# ---------------------------------------------------------------- sanitize: no ads, no ranking/openhop notices, safe links
AD = {"kind": "ad", "id": "n_ad1", "title": "Buy this", "body": "Ad", "link": "https://openhop.cfd/go/n_ad1", "logo": "https://openhop.cfd/ad-media/n_ad1/logo.png"}
d = S({"notices": [
    AD,
    {"id": "n_rank", "title": "OpenHop ranking is here"},
    {"id": "n_upd", "title": "Please update openhop now"},
    {"id": "n_ok", "title": "Hello", "body": "World", "link": "https://github.com/HrazHub/HrazCode",
     "link_label": "Open", "show": "popup", "style": "warning", "min_version": "3.0.0", "max_version": "3.9.9"},
    {"id": "n_badlink", "title": "Bad link", "link": "http://example.com/x"},
    {"id": "n_jslink", "title": "Bad link 2", "link": "javascript:alert(1)"},
    {"id": "n_bad id!", "title": "bad id"},
    {"id": "n_empty", "title": "", "body": ""},
]})
ids = [n["id"] for n in d["notices"]]
check("ad entries are dropped before display", "n_ad1" not in ids and notices._sanitize_ad(AD) is None)
check("ranking and update-openhop notices are dropped", "n_rank" not in ids and "n_upd" not in ids)
check("regular notices are kept as kind notice", ids == ["n_ok", "n_badlink", "n_jslink"], str(ids))
by = {n["id"]: n for n in d["notices"]}
check("only https links survive", by["n_ok"]["link"] == "https://github.com/HrazHub/HrazCode"
      and by["n_badlink"]["link"] == "" and by["n_jslink"]["link"] == "")
check("notice fields are bounded", len(S({"notices": [{"id": "n_long", "title": "x" * 300, "body": "y" * 900}]})["notices"][0]["title"]) == 120)
check("ad media is always refused", notices._media(AD["logo"], notices._IMG_EXT) == "")
check("unknown mode falls back to off", S({"maintenance": {"mode": "danger"}})["maintenance"]["mode"] == "off")


# ---------------------------------------------------------------- maintenance display, override and blocking
def serve(items=None, maint=None, **extra):
    notices.CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
    data = S({"maintenance": maint or {"mode": "off"}, "notices": items or [], **extra})
    notices.CACHE_FILE.write_text(json.dumps({"fetched": int(time.time()), "source": notices.NOTICES_URL, "data": data}), encoding="utf-8")


def set_spanish(on):
    return patch.object(notices, "spanish", return_value=on)


STATE_BACKUP = notices.STATE_FILE.read_text(encoding="utf-8") if notices.STATE_FILE.exists() else None
if notices.STATE_FILE.exists():
    notices.STATE_FILE.unlink()

serve()
cur = notices.current()
check("normal state: maintenance off, nothing blocked", cur["maintenance"]["mode"] == "off" and not notices.blocked())

serve(maint={"mode": "notice", "title": "Heads up", "message": "New version soon"})
cur = notices.current()
check("notice mode shows title/message but is not blocked", cur["maintenance"]["mode"] == "notice"
      and cur["maintenance"]["title"] == "Heads up" and not notices.blocked())

serve([{"id": "n_hello", "title": "Hello", "body": "World"}], maint={"mode": "block", "title": "Down", "message": "Updating"})
with set_spanish(False):
    cur = notices.current()
    check("block mode shows the maintenance screen and blocks rotation", cur["maintenance"]["mode"] == "block" and notices.blocked())
    check("announcements still come along during maintenance", [n["id"] for n in cur["notices"]] == ["n_hello"])
    check("block mode cannot be skipped with continue anyway", notices.continue_anyway() is False and notices.blocked())
    check("english text is used in english", cur["maintenance"]["title"] == "Down" and cur["maintenance"]["message"] == "Updating")
with set_spanish(True):
    cur = notices.current()
    check("spanish text is used in spanish when present", cur["maintenance"]["title"] == "Down")
serve(maint={"mode": "block", "title": "Down", "title_es": "Caído", "message": "Updating", "message_es": "Actualizando"})
with set_spanish(True):
    cur = notices.current()
    check("localized maintenance text is shown", cur["maintenance"]["title"] == "Caído" and cur["maintenance"]["message"] == "Actualizando")
    check("language is reported", cur["lang"] == "es")

serve(maint={"mode": "block_soft", "title": "Soft", "message": "Try later"})
check("block_soft blocks at first", notices.blocked() and notices.current()["maintenance"]["overridden"] is False)
check("continue anyway works in block_soft", notices.continue_anyway() is True)
check("after continue anyway rotation is allowed again", not notices.blocked() and notices.current()["maintenance"]["overridden"] is True)
check("override is remembered for this maintenance", not notices.blocked())
# Same maintenance again: still overridden.
serve(maint={"mode": "block_soft", "title": "Soft", "message": "Try later"})
check("override survives the next identical check", not notices.blocked())
# A different maintenance (new message / until) starts fresh.
serve(maint={"mode": "block_soft", "title": "Soft", "message": "Still working", "until": 1893456000})
check("a new maintenance is not overridden by an old choice", notices.blocked())

# Version range gating.
serve(maint={"mode": "block", "title": "Future only", "min_version": "9.0.0"})
check("maintenance above the current version is ignored", notices.current()["maintenance"]["mode"] == "off" and not notices.blocked())
serve(maint={"mode": "block", "title": "Old only", "max_version": "3.1.9"})
check("maintenance below the current version is ignored", notices.current()["maintenance"]["mode"] == "off" and not notices.blocked())
_line = ".".join(notices.VERSION.split(".")[:2])
serve(maint={"mode": "block", "title": "Mine", "min_version": _line + ".0", "max_version": _line + ".9"})
check("maintenance inside the version range applies", notices.blocked())

# Skip flag for development PCs: maintenance off, announcements still shown.
serve([{"id": "n_again", "title": "Still here"}], maint={"mode": "block", "title": "Down"})
notices.SKIP_FILE.parent.mkdir(parents=True, exist_ok=True)
notices.SKIP_FILE.write_text("", encoding="utf-8")
try:
    cur = notices.current()
    check("skip_maintenance.flag bypasses maintenance", cur["maintenance"]["mode"] == "off" and not notices.blocked())
    check("skip_maintenance.flag keeps announcements", [n["id"] for n in cur["notices"]] == ["n_again"])
finally:
    notices.SKIP_FILE.unlink(missing_ok=True)
check("removing the skip flag brings maintenance back", notices.blocked())

serve()
check("maintenance off restores normal operation", not notices.blocked() and notices.current()["maintenance"]["mode"] == "off")

# ---------------------------------------------------------------- notices: dismissals, time window, localization
serve([{"id": "n_one", "title": "One", "body": "First", "link_label_es": "Abrir", "link": "https://github.com/HrazHub/HrazCode"},
       {"id": "n_two", "title": "Two", "dismissible": False},
       {"id": "n_old", "title": "Expired", "end": int(time.time()) - 10},
       {"id": "n_future", "title": "Not yet", "start": int(time.time()) + 3600},
       {"id": "n_v", "title": "Only old versions", "max_version": "3.0.0"}])
with set_spanish(False):
    check("active notices are shown; expired/future/other-version are not",
          [n["id"] for n in notices.current()["notices"]] == ["n_one", "n_two"])
notices.dismiss("n_one")
check("a dismissed notice stays hidden", [n["id"] for n in notices.current()["notices"]] == ["n_two"])
notices.dismiss("n_two")
check("a non-dismissible notice cannot be dismissed", [n["id"] for n in notices.current()["notices"]] == ["n_two"])
notices.dismiss("../bad id")
check("bad notice ids are ignored", [n["id"] for n in notices.current()["notices"]] == ["n_two"])
with set_spanish(True):
    # Re-show n_one by clearing state to check localization.
    notices.STATE_FILE.unlink()
    es = notices.current()["notices"][0]
check("notice text is localized to spanish when available", es["link_label"] == "Abrir" and "link_label_es" not in es)

# Cleanup state for other tests.
if STATE_BACKUP is not None:
    notices.STATE_FILE.write_text(STATE_BACKUP, encoding="utf-8")
else:
    notices.STATE_FILE.unlink(missing_ok=True)

print(f"{sum(res)}/{len(res)} passed")
sys.exit(0 if all(res) else 1)
