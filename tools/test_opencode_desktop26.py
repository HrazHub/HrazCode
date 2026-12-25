"""Offline tests for OpenCode Desktop 2.6+ (native app) support.

Covers discovery of the native app (opencode-desktop.exe + opencode-desktop.dll) next to the old Electron
layout (OpenCode.exe + resources\\app.asar), CLI version ordering, desktop_brand status/sync, the opencode://
protocol repair, launch/restart without Chromium switches, and the native client store cleanup.

Run: python -X utf8 tools\\test_opencode_desktop26.py
"""
import json
import os
import sqlite3
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

TMP = Path(tempfile.mkdtemp(prefix="hraz_oc26_"))
for _d in (TMP / "Local", TMP / "Roaming", TMP / "home"):
    _d.mkdir(parents=True, exist_ok=True)
os.environ["LOCALAPPDATA"] = str(TMP / "Local")
os.environ["APPDATA"] = str(TMP / "Roaming")
os.environ["USERPROFILE"] = str(TMP / "home")
os.environ["HOME"] = str(TMP / "home")
os.environ.pop("RUNE_DIRS_ROOT", None)
for _k in list(os.environ):
    if _k.upper().startswith(("XDG_", "OPENCODE")) or _k.lower() in ("https_proxy", "http_proxy", "no_proxy"):
        os.environ.pop(_k, None)

SRC = Path(__file__).resolve().parent.parent / "src"
sys.path.insert(0, str(SRC))

_fake_webview = types.ModuleType("webview")


class _FakeFileDialog:
    OPEN, SAVE, FOLDER = 10, 20, 30


_fake_webview.FileDialog = _FakeFileDialog
sys.modules["webview"] = _fake_webview

import auto_resume  # noqa: E402
import desktop_brand  # noqa: E402
import openhop_app  # noqa: E402
import ouc_common  # noqa: E402
import zen_lane  # noqa: E402


def _touch(path: Path, data: bytes = b"x") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def _make_electron(folder: Path, cli_dir: Path | None = None, version: str = "2.5.1") -> tuple[Path, Path | None]:
    exe = _touch(folder / "OpenCode.exe", b"MZ")
    _touch(folder / "resources" / "app.asar", b"asar")
    cli = None
    if cli_dir is not None:
        cli = _touch(cli_dir / f"{version}-x64" / "opencode-cli.exe", b"cli")
    return exe, cli


def _make_native(folder: Path, exe_name: str = "opencode-desktop.exe", version: str | None = None) -> Path:
    exe = _touch(folder / exe_name, b"MZ")
    _touch(folder / "opencode-desktop.dll", b"dll")
    if version:
        _touch(folder / "opencode-cli.exe", b"cli")
        _touch(folder / "opencode-cli.version", (version + "\n").encode("ascii"))
    return exe


class Sandbox:
    """Isolated LOCALAPPDATA / APPDATA / home for one test."""

    def __init__(self, name: str):
        self.root = TMP / name
        self.lad = self.root / "Local"
        self.roam = self.root / "Roaming"
        self.home = self.root / "home"
        for d in (self.lad, self.roam, self.home):
            d.mkdir(parents=True, exist_ok=True)

    def __enter__(self):
        self._env = patch.dict(os.environ, {"LOCALAPPDATA": str(self.lad), "APPDATA": str(self.roam),
                                            "USERPROFILE": str(self.home), "HOME": str(self.home)})
        self._env.start()
        os.environ.pop("RUNE_DIRS_ROOT", None)
        self._lad = patch.object(ouc_common, "LOCAL_APPDATA", self.lad)
        self._lad.start()
        self._lad2 = patch.object(desktop_brand, "LOCAL_APPDATA", self.lad)
        self._lad2.start()
        return self

    def __exit__(self, *exc):
        self._lad2.stop()
        self._lad.stop()
        self._env.stop()


class FakeWinreg:
    HKEY_CURRENT_USER = object()
    REG_SZ = 1

    def __init__(self, initial: dict | None = None):
        self.store: dict[str, dict] = {k: dict(v) for k, v in (initial or {}).items()}
        self.writes: list[tuple[str, str, str]] = []

    def OpenKey(self, root, path):
        if path not in self.store:
            raise FileNotFoundError(path)
        return _FakeKey(self, path)

    def CreateKey(self, root, path):
        self.store.setdefault(path, {})
        return _FakeKey(self, path)

    def QueryValueEx(self, key, name):
        vals = self.store.get(key.path, {})
        if name not in vals:
            raise FileNotFoundError(name)
        return vals[name], self.REG_SZ

    def SetValueEx(self, key, name, reserved, typ, value):
        self.store.setdefault(key.path, {})[name] = value
        self.writes.append((key.path, name, value))


class _FakeKey:
    def __init__(self, reg: FakeWinreg, path: str):
        self.reg = reg
        self.path = path

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


CMD_KEY = r"Software\Classes\opencode\shell\open\command"
CLS_KEY = r"Software\Classes\opencode"


class DiscoveryTests(unittest.TestCase):
    def test_native_and_electron_detection(self):
        with Sandbox("detect") as sb:
            prestage = sb.lad / "Programs" / ".ai.opencode.desktop.prestage-abc"
            nex = _make_native(prestage, version="2.6.7")
            self.assertTrue(ouc_common._native_desktop_exe(nex))
            self.assertFalse(ouc_common._electron_desktop_exe(nex))
            self.assertTrue(ouc_common._is_desktop_exe(str(nex)))
            self.assertTrue(ouc_common._native_desktop_exe(_touch(prestage / "opencode beta.exe", b"MZ")))
            self.assertTrue(ouc_common._native_desktop_exe(_touch(prestage / "opencode dev.exe", b"MZ")))
            lone = _touch(sb.root / "lone" / "opencode-desktop.exe", b"MZ")
            self.assertFalse(ouc_common._native_desktop_exe(lone))
            self.assertFalse(ouc_common._is_desktop_exe(str(lone)))

            eex, _ = _make_electron(sb.lad / "Programs" / "ai.opencode.desktop")
            self.assertTrue(ouc_common._electron_desktop_exe(eex))
            self.assertFalse(ouc_common._native_desktop_exe(eex))
            self.assertTrue(ouc_common._is_desktop_exe(str(eex)))

            dirs = [str(d).lower() for d in ouc_common._opencode_desktop_dirs()]
            self.assertIn(str(prestage).lower(), dirs)
            self.assertIn(str(sb.lad / "Programs" / "ai.opencode.desktop").lower(), dirs)
            self.assertFalse(any("oliviacode" in d for d in dirs))

    def test_find_desktop_electron_then_native(self):
        with Sandbox("find") as sb:
            stable = sb.lad / "Programs" / "ai.opencode.desktop"
            prestage = sb.lad / "Programs" / ".ai.opencode.desktop.prestage-abc"
            eex, _ = _make_electron(stable)
            nex = _make_native(prestage)
            dirs = [stable, prestage]
            with patch.object(ouc_common, "_opencode_desktop_dirs", return_value=dirs), \
                 patch.object(ouc_common, "_running_original_desktop", return_value=None), \
                 patch.dict(sys.modules, {"win32com": None, "win32com.client": None}):
                # A working Electron install in the stable folder wins over a staged native copy.
                self.assertEqual(ouc_common.find_opencode_desktop(), str(eex))
                # The updater updated the stable folder in place: native exe wins there.
                _make_native(stable)
                self.assertEqual(ouc_common.find_opencode_desktop(), str(stable / "opencode-desktop.exe"))
                # Only the prestaged native app exists.
                for f in list(stable.rglob("*")):
                    if f.is_file():
                        f.unlink()
                self.assertEqual(ouc_common.find_opencode_desktop(), str(nex))
                # A running genuine desktop (native or Electron) is returned as-is.
                with patch.object(ouc_common, "_running_original_desktop", return_value=str(nex)):
                    self.assertEqual(ouc_common.find_opencode_desktop(), str(nex))

    def test_hrazcode_desktop_is_only_a_last_resort(self):
        with Sandbox("find_hraz") as sb:
            hraz_dir = sb.lad / "Programs" / "ai.oliviacode.desktop"
            hraz = _touch(hraz_dir / "HrazCode.exe", b"MZ")
            _touch(hraz_dir / "resources" / "app.asar", b"asar")
            with patch.object(ouc_common, "_opencode_desktop_dirs", return_value=[]), \
                 patch.object(ouc_common, "_running_original_desktop", return_value=None), \
                 patch.dict(sys.modules, {"win32com": None, "win32com.client": None}):
                self.assertEqual(ouc_common.find_opencode_desktop(), str(hraz))

    def test_find_cli_prefers_newest_version(self):
        with Sandbox("cli") as sb:
            hraz_cli = _touch(sb.roam / "ai.oliviacode.desktop" / "cli" / "2.6.7-x64" / "opencode-cli.exe", b"cli")
            _touch(sb.roam / "ai.opencode.desktop" / "cli" / "2.5.1-x64" / "opencode-cli.exe", b"cli")
            prestage = sb.lad / "Programs" / ".ai.opencode.desktop.prestage-abc"
            _make_native(prestage, version="2.6.7")
            with patch.object(ouc_common, "_OPENCODE_CANDIDATES", ()), \
                 patch.object(ouc_common, "_opencode_desktop_dirs", return_value=[prestage]), \
                 patch("shutil.which", return_value=None), \
                 patch("psutil.process_iter", return_value=iter([])):
                self.assertEqual(ouc_common._cli_version(prestage / "opencode-cli.exe"), (2, 6, 7))
                # HrazCode's 2.6.7 CLI beats the genuine 2.5.1 CLI and ties with the staged 2.6.7 copy.
                self.assertEqual(ouc_common.find_opencode_cli(), str(hraz_cli))
                # The native app's own staged CLI wins once it is newer.
                native_cli = _touch(sb.roam / "rune-opencode.stable" / "cli" / "2.7.0-x64-abc123" / "opencode-cli.exe", b"cli")
                self.assertEqual(ouc_common.find_opencode_cli(), str(native_cli))
                native_cli.unlink()
                same = _touch(sb.roam / "rune-opencode.stable" / "cli" / "2.6.7-x64-def456" / "opencode-cli.exe", b"cli")
                self.assertEqual(ouc_common.find_opencode_cli(), str(hraz_cli))
                hraz_cli.unlink()
                self.assertEqual(ouc_common.find_opencode_cli(), str(same))

    def test_native_appdata_dirs(self):
        with Sandbox("appdata") as sb:
            st = sb.roam / "rune-opencode.stable"
            be = sb.roam / "rune-opencode.beta"
            st.mkdir(parents=True)
            be.mkdir()
            (sb.roam / "unrelated").mkdir()
            self.assertEqual(ouc_common._native_appdata_dirs(sb.roam), [be, st])
            rr = sb.root / "rune_root"
            (rr / "data" / "rune-opencode").mkdir(parents=True)
            with patch.dict(os.environ, {"RUNE_DIRS_ROOT": str(rr)}):
                dirs = ouc_common._native_appdata_dirs(sb.roam)
            self.assertEqual(dirs[0], rr / "data" / "rune-opencode")
            self.assertIn(st, dirs)

    def test_running_original_desktop(self):
        with Sandbox("running_orig") as sb:
            hraz_dir = sb.lad / "Programs" / "ai.oliviacode.desktop"
            hraz = _touch(hraz_dir / "HrazCode.exe", b"MZ")
            _touch(hraz_dir / "resources" / "app.asar", b"asar")
            gen_dir = sb.lad / "Programs" / "ai.opencode.desktop"
            eex, _ = _make_electron(gen_dir)
            nex = _make_native(gen_dir)

            def proc(name, exe, cmdline=()):
                return types.SimpleNamespace(info={"name": name, "exe": str(exe), "cmdline": list(cmdline)})

            with patch("psutil.process_iter", return_value=[proc("HrazCode.exe", hraz)]):
                self.assertIsNone(ouc_common._running_original_desktop())
            with patch("psutil.process_iter", return_value=[proc("OpenCode.exe", eex, ["OpenCode.exe", "web-tools.mjs"])]):
                self.assertIsNone(ouc_common._running_original_desktop())
            with patch("psutil.process_iter", return_value=[proc("opencode-cli.exe", gen_dir / "opencode-cli.exe")]):
                self.assertIsNone(ouc_common._running_original_desktop())
            with patch("psutil.process_iter", return_value=[proc("OpenCode.exe", eex)]):
                self.assertEqual(ouc_common._running_original_desktop(), str(eex))
            with patch("psutil.process_iter", return_value=[proc("opencode-desktop.exe", nex)]):
                self.assertEqual(ouc_common._running_original_desktop(), str(nex))


class DesktopBrandTests(unittest.TestCase):
    def test_native_install_is_installed_but_not_patched(self):
        with Sandbox("brand") as sb:
            stable = sb.lad / "Programs" / "ai.opencode.desktop"
            nex = _make_native(stable)
            # Leftover Electron files from before an in-place update must not make it an Electron install.
            _touch(stable / "OpenCode.exe", b"MZ")
            _touch(stable / "resources" / "app.asar", b"asar")
            with patch.object(desktop_brand, "_opencode_desktop_dirs", return_value=[stable]), \
                 patch.object(desktop_brand, "desktop_running", return_value=False):
                self.assertIsNone(desktop_brand.desktop_dir())
                self.assertEqual(desktop_brand.native_desktop_exe(), nex)
                self.assertTrue(desktop_brand.is_native_desktop(str(nex)))
                st = desktop_brand.status()
                self.assertTrue(st["installed"] and st["native"] and not st["supported"])
                self.assertFalse(st["patched"] or st["banner_supported"] or st["banner_hidden"] or st["extras"])
                self.assertFalse(desktop_brand.pending())
                self.assertEqual(desktop_brand.sync(), "skip")
                ok, _msg = desktop_brand.restore_all()
                self.assertTrue(ok)
                ok, msg = desktop_brand._set_state(wordmark=True)
                self.assertFalse(ok)
                self.assertIn("leaves its files alone", msg)
                ok, msg = desktop_brand.apply()
                self.assertFalse(ok)
                self.assertIn("leaves its files alone", msg)

    def test_electron_install_still_wins_over_staged_native_copy(self):
        with Sandbox("brand2") as sb:
            stable = sb.lad / "Programs" / "ai.opencode.desktop"
            eex, _ = _make_electron(stable)
            prestage = sb.lad / "Programs" / ".ai.opencode.desktop.prestage-x"
            _make_native(prestage)
            with patch.object(desktop_brand, "_opencode_desktop_dirs", return_value=[stable, prestage]):
                self.assertEqual(desktop_brand.desktop_dir(), stable)
                self.assertIsNone(desktop_brand.native_desktop_exe())
                self.assertFalse(desktop_brand.is_native_desktop(str(eex)))

    def test_desktop_running(self):
        with Sandbox("running") as sb:
            stable = sb.lad / "Programs" / "ai.opencode.desktop"
            eex, _ = _make_electron(stable)
            nex = _make_native(stable)
            hraz_dir = sb.lad / "Programs" / "ai.oliviacode.desktop"
            hraz = _touch(hraz_dir / "HrazCode.exe", b"MZ")
            _touch(hraz_dir / "resources" / "app.asar", b"asar")

            def proc(name, exe):
                return types.SimpleNamespace(info={"name": name, "exe": str(exe)})

            with patch.object(desktop_brand, "_opencode_desktop_dirs", return_value=[stable]):
                with patch("psutil.process_iter", return_value=[proc("HrazCode.exe", hraz)]):
                    self.assertFalse(desktop_brand.desktop_running())
                with patch("psutil.process_iter", return_value=[proc("OpenCode.exe", eex)]):
                    self.assertTrue(desktop_brand.desktop_running())
                with patch("psutil.process_iter", return_value=[proc("opencode-desktop.exe", nex)]):
                    self.assertTrue(desktop_brand.desktop_running())
                with patch("psutil.process_iter", return_value=[proc("opencode-cli.exe", stable / "opencode-cli.exe")]):
                    self.assertFalse(desktop_brand.desktop_running())


class ProtocolTests(unittest.TestCase):
    def _run(self, reg: FakeWinreg, exe: str | None):
        with patch("winreg.OpenKey", reg.OpenKey), patch("winreg.CreateKey", reg.CreateKey), \
             patch("winreg.QueryValueEx", reg.QueryValueEx), patch("winreg.SetValueEx", reg.SetValueEx):
            return ouc_common.ensure_opencode_protocol(exe)

    def test_missing_handler_is_created(self):
        with Sandbox("proto1") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            reg = FakeWinreg()
            self.assertTrue(self._run(reg, str(nex)))
            self.assertEqual(reg.store[CMD_KEY][""], f'"{nex}" "%1"')
            self.assertIn("URL Protocol", reg.store[CLS_KEY])

    def test_hrazcode_handler_is_replaced(self):
        with Sandbox("proto2") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            reg = FakeWinreg({CMD_KEY: {"": r'"C:\Users\x\AppData\Local\Programs\ai.oliviacode.desktop\HrazCode.exe" "%1"'}})
            self.assertTrue(self._run(reg, str(nex)))
            self.assertEqual(reg.store[CMD_KEY][""], f'"{nex}" "%1"')

    def test_user_choice_with_existing_target_is_left_alone(self):
        with Sandbox("proto3") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            other = _touch(sb.root / "other" / "MyOpencode.exe", b"MZ")
            reg = FakeWinreg({CMD_KEY: {"": f'"{other}" "%1"'}})
            self.assertTrue(self._run(reg, str(nex)))
            self.assertEqual(reg.writes, [])
            self.assertEqual(reg.store[CMD_KEY][""], f'"{other}" "%1"')

    def test_stale_handler_target_is_replaced(self):
        with Sandbox("proto4") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            gone = sb.root / "gone" / "OpenCode.exe"
            for cmd in (f'"{gone}" "%1"', f"{gone} %1"):
                reg = FakeWinreg({CMD_KEY: {"": cmd}})
                self.assertTrue(self._run(reg, str(nex)))
                self.assertEqual(reg.store[CMD_KEY][""], f'"{nex}" "%1"')

    def test_current_native_handler_is_left_alone(self):
        with Sandbox("proto5") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            reg = FakeWinreg({CMD_KEY: {"": f'"{nex}" "%1"'}})
            self.assertTrue(self._run(reg, str(nex)))
            self.assertEqual(reg.writes, [])

    def test_default_exe_uses_find_opencode_desktop(self):
        with Sandbox("proto6") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            reg = FakeWinreg()
            with patch.object(ouc_common, "find_opencode_desktop", return_value=str(nex)):
                self.assertTrue(self._run(reg, None))
            self.assertEqual(reg.store[CMD_KEY][""], f'"{nex}" "%1"')


class LaneAndResumeTests(unittest.TestCase):
    def test_desktop_launch_args(self):
        with Sandbox("lane") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            eex, _ = _make_electron(sb.root / "electron")
            self.assertEqual(zen_lane._desktop_launch_args(str(nex), ["--foo"], "http://127.0.0.1:1234"), ["--foo"])
            self.assertEqual(zen_lane._desktop_launch_args(str(eex), ["--foo"], "http://127.0.0.1:1234"),
                             ["--proxy-server=http://127.0.0.1:1234", "--foo"])

    def test_clear_free_limit_handles_drafts_and_native_store(self):
        with Sandbox("freelimit") as sb:
            drafts = sb.roam / "ai.opencode.desktop" / "drafts.sqlite"
            drafts.parent.mkdir(parents=True)
            con = sqlite3.connect(drafts)
            con.execute("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT)")
            con.executemany("INSERT INTO state VALUES (?, ?)", [("free-limit", "1"), ("go-upsell", "1"), ("theme", "dark")])
            con.commit()
            con.close()
            native = sb.roam / "rune-opencode.stable" / "opencode.sqlite"
            native.parent.mkdir(parents=True)
            con = sqlite3.connect(native)
            con.execute("CREATE TABLE state (name TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, "
                        "updated_at INTEGER NOT NULL, PRIMARY KEY (name, key)) WITHOUT ROWID")
            con.executemany("INSERT INTO state VALUES (?, ?, ?, ?)", [
                ("opencode.global.dat", "free-limit", '{"resetAt":1}', 1),
                ("opencode.global.dat", "resetAt", "1", 1),
                ("opencode.global.dat", "notification.manual-unread", "1", 1),
                ("opencode.settings", "theme", "dark", 1),
            ])
            con.commit()
            con.close()
            # A database without a state table must not break the loop.
            bad = sb.roam / "rune-opencode.beta" / "opencode.sqlite"
            bad.parent.mkdir(parents=True)
            con = sqlite3.connect(bad)
            con.execute("CREATE TABLE other (x TEXT)")
            con.commit()
            con.close()

            self.assertEqual(auto_resume.clear_opencode_free_limit(), 3)
            con = sqlite3.connect(native)
            rows = con.execute("SELECT name, key FROM state ORDER BY key").fetchall()
            con.close()
            self.assertEqual(rows, [("opencode.global.dat", "notification.manual-unread"),
                                     ("opencode.global.dat", "resetAt"), ("opencode.settings", "theme")])
            con = sqlite3.connect(drafts)
            keys = [r[0] for r in con.execute("SELECT key FROM state")]
            con.close()
            self.assertEqual(keys, ["theme"])

            # openhop_app.clear_opencode_free_limit uses the same store list.
            con = sqlite3.connect(native)
            con.execute("INSERT INTO state VALUES ('opencode.global.dat', 'free-limit', '{}', 2)")
            con.commit()
            con.close()
            self.assertEqual(openhop_app.clear_opencode_free_limit(), 1)

    def test_continue_keystroke_skips_ctrl_r_for_native_desktop(self):
        with Sandbox("keystroke") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            eex, _ = _make_electron(sb.root / "electron")
            hraz_dir = sb.lad / "Programs" / "ai.oliviacode.desktop"
            hraz = _touch(hraz_dir / "HrazCode.exe", b"MZ")
            _touch(hraz_dir / "resources" / "app.asar", b"asar")
            # Native 2.6+ binds Ctrl+R to session.rename, so it must only get the typed 'continue'.
            self.assertFalse(auto_resume._reload_before_continue("opencode-desktop.exe", str(nex)))
            self.assertFalse(auto_resume._reload_before_continue("opencode beta.exe", str(nex)))
            self.assertFalse(auto_resume._reload_before_continue("", ""))
            # Electron OpenCode Desktop reloads on Ctrl+R (drops the free-limit block screen).
            self.assertTrue(auto_resume._reload_before_continue("opencode.exe", str(eex)))
            self.assertTrue(auto_resume._reload_before_continue("opencode.exe", ""))
            # HrazCode's own Electron build never got Ctrl+R.
            self.assertFalse(auto_resume._reload_before_continue("hrazcode.exe", str(hraz)))

            def proc(exe):
                return types.SimpleNamespace(info={"exe": str(exe)})

            with patch("psutil.process_iter", return_value=[proc(eex), proc(hraz)]):
                self.assertFalse(auto_resume._native_desktop_running())
            with patch("psutil.process_iter", return_value=[proc(eex), proc(nex)]):
                self.assertTrue(auto_resume._native_desktop_running())

    def test_run_env_strips_desktop_engine_markers(self):
        with Sandbox("env") as sb:
            engine = sb.roam / "ai.oliviacode.desktop" / "engine"
            extra = {
                "XDG_DATA_HOME": str(engine / "data"), "XDG_STATE_HOME": str(engine / "state"),
                "XDG_CONFIG_HOME": str(engine / "config"), "OPENCODE_CLIENT": "desktop",
                "OPENCODE_SESSION_ID": "ses_x", "OPENCODE_SERVER_PASSWORD": "pw",
                "OPENCODE_CONFIG": str(sb.home / "my-opencode.json"),
                "HTTPS_PROXY": "http://127.0.0.1:9999", "NO_PROXY": "*",
            }
            with patch.dict(os.environ, extra, clear=False):
                out = auto_resume._run_env()
            self.assertEqual(out["HTTPS_PROXY"], f"http://127.0.0.1:{auto_resume.SERVICE_PROXY_PORT}")
            self.assertEqual(out["HTTP_PROXY"], f"http://127.0.0.1:{auto_resume.SERVICE_PROXY_PORT}")
            self.assertEqual(out["NO_PROXY"], "127.0.0.1,localhost,::1")
            for key in ("XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "OPENCODE_CLIENT",
                        "OPENCODE_SESSION_ID", "OPENCODE_SERVER_PASSWORD"):
                self.assertNotIn(key, out)
            self.assertEqual(out.get("OPENCODE_CONFIG"), str(sb.home / "my-opencode.json"))


class AppActionTests(unittest.TestCase):
    def _api(self):
        api = openhop_app.AvatarControlApi.__new__(openhop_app.AvatarControlApi)
        api._brand_pending = None
        return api

    def _wire_service(self, home: Path) -> None:
        cfg = home / ".config" / "opencode" / "service.json"
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({"env": {"HTTPS_PROXY": f"http://127.0.0.1:{openhop_app.SERVICE_PROXY_PORT}"}}),
                       encoding="utf-8")

    def test_launch_native_has_no_chromium_flags(self):
        with Sandbox("launch_native") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            self._wire_service(sb.home)
            api = self._api()
            with patch.object(openhop_app, "find_opencode_desktop", return_value=str(nex)), \
                 patch.object(openhop_app, "ensure_opencode_protocol", return_value=True) as proto, \
                 patch.object(openhop_app, "clear_opencode_free_limit", return_value=0) as clr, \
                 patch.object(openhop_app, "free_service_port", return_value=0), \
                 patch.object(openhop_app, "_port_open", return_value=True), \
                 patch.object(ouc_common, "is_openhop_off", return_value=False), \
                 patch.object(openhop_app.subprocess, "Popen") as popen, \
                 patch.object(openhop_app.os, "startfile", create=True) as startfile:
                res = api.launch_desktop()
            self.assertTrue(res["ok"], res)
            proto.assert_called_once_with(str(nex))
            clr.assert_called_once()
            startfile.assert_not_called()
            popen.assert_called_once()
            args, kwargs = popen.call_args
            self.assertEqual(args[0], [str(nex)])
            self.assertNotIn("--proxy-server", " ".join(args[0]))
            self.assertEqual(kwargs["env"]["HTTPS_PROXY"], f"http://127.0.0.1:{openhop_app.SERVICE_PROXY_PORT}")
            self.assertEqual(kwargs["env"]["NO_PROXY"], "127.0.0.1,localhost,::1")

    def test_launch_electron_keeps_chromium_flags(self):
        with Sandbox("launch_electron") as sb:
            eex, _ = _make_electron(sb.lad / "Programs" / "ai.opencode.desktop")
            self._wire_service(sb.home)
            api = self._api()
            with patch.object(openhop_app, "find_opencode_desktop", return_value=str(eex)), \
                 patch.object(openhop_app, "ensure_opencode_protocol", return_value=True), \
                 patch.object(openhop_app, "clear_opencode_free_limit", return_value=0), \
                 patch.object(openhop_app, "free_service_port", return_value=0), \
                 patch.object(openhop_app, "_port_open", return_value=True), \
                 patch.object(ouc_common, "is_openhop_off", return_value=False), \
                 patch.object(openhop_app.subprocess, "Popen") as popen, \
                 patch.object(openhop_app.os, "startfile", create=True) as startfile:
                res = api.launch_desktop()
            self.assertTrue(res["ok"], res)
            startfile.assert_called_once()
            args, kwargs = startfile.call_args
            self.assertEqual(args[0], str(eex))
            self.assertIn(f"--proxy-server=http://127.0.0.1:{openhop_app.SERVICE_PROXY_PORT}", kwargs.get("arguments", ""))
            popen.assert_not_called()

    def test_restart_native_closes_only_native_and_skips_patching(self):
        with Sandbox("restart_native") as sb:
            nex = _make_native(sb.lad / "Programs" / "ai.opencode.desktop")
            hraz_dir = sb.lad / "Programs" / "ai.oliviacode.desktop"
            hraz = _touch(hraz_dir / "HrazCode.exe", b"MZ")
            _touch(hraz_dir / "resources" / "app.asar", b"asar")

            def proc(pid, name, exe):
                p = MagicMock()
                p.pid = pid
                p.info = {"name": name, "exe": str(exe)}
                return p

            native_procs = [proc(101, "opencode-desktop.exe", nex), proc(102, "opencode-desktop.exe", nex)]
            hraz_proc = proc(201, "HrazCode.exe", hraz)
            api = self._api()
            with patch.object(openhop_app, "find_opencode_desktop", return_value=str(nex)), \
                 patch("psutil.process_iter", return_value=[*native_procs, hraz_proc]), \
                 patch("psutil.wait_procs", return_value=([], [])) as wait, \
                 patch.object(openhop_app.subprocess, "run") as run, \
                 patch.object(desktop_brand, "desktop_running", return_value=False), \
                 patch.object(desktop_brand, "sync") as sync, \
                 patch.object(desktop_brand, "status") as status, \
                 patch.object(api, "launch_desktop", return_value={"ok": True}) as launch:
                res = api.restart_opencode_desktop()
            self.assertTrue(res["ok"], res)
            self.assertIn("opening again", res["message"])
            self.assertEqual([c.args[0] for c in run.call_args_list],
                             [["taskkill", "/PID", "101"], ["taskkill", "/PID", "102"]])
            sync.assert_not_called()
            status.assert_not_called()
            launch.assert_called_once()
            hraz_proc.kill.assert_not_called()
            self.assertTrue(wait.called)

    def test_restart_electron_syncs_and_reports(self):
        with Sandbox("restart_electron") as sb:
            eex, _ = _make_electron(sb.lad / "Programs" / "ai.opencode.desktop")
            api = self._api()
            with patch.object(openhop_app, "find_opencode_desktop", return_value=str(eex)), \
                 patch("psutil.process_iter", return_value=[]), \
                 patch.object(desktop_brand, "desktop_running", return_value=False), \
                 patch.object(desktop_brand, "sync") as sync, \
                 patch.object(desktop_brand, "status", return_value={"extras": True}) as status, \
                 patch.object(api, "launch_desktop", return_value={"ok": True}):
                res = api.restart_opencode_desktop()
            self.assertTrue(res["ok"], res)
            sync.assert_called_once()
            status.assert_called_once()
            self.assertIn("with HrazCode's changes", res["message"])

    def test_sync_handlers_explain_native(self):
        api = self._api()
        native = {"installed": True, "native": True, "patched": False, "supported": False, "reason": "native",
                  "banner_hidden": False, "banner_supported": False, "extras": False, "extras_current": False,
                  "running": False, "backup": False}
        with patch.object(desktop_brand, "status", return_value=native):
            r1 = api._sync_desktop_brand(True)
            r2 = api._sync_extras()
            r3 = api._sync_limit_banner()
        for r in (r1, r2, r3):
            self.assertTrue(r["ok"], r)
        self.assertIn("leaves its files alone", r1["message"])
        self.assertIn("extras", r2["message"])
        self.assertIn("limit card", r3["message"])

    def test_missing_desktop_message_is_neutral(self):
        api = self._api()
        with patch.object(openhop_app, "find_opencode_desktop", return_value=None):
            r = api.launch_desktop()
            r2 = api.repair_opencode_launch()
            r3 = api.restart_opencode_desktop()
        for res in (r, r2, r3):
            self.assertFalse(res["ok"], res)
            self.assertNotIn("OpenCode.exe", res["message"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
