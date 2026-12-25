"""Shared paths, process helpers, WARP controls, and IPv6 utilities (Windows and Linux)."""

from __future__ import annotations

import contextlib
import ctypes
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Iterator

APP_NAME = "HrazCode"
VERSION = "4.1.0"
BRAND = "HrazCode"
# Names used by earlier releases. They are only kept to migrate old data and to recognise (and clean up)
# shims, folders and settings the previous versions left behind.
PREV_BRAND = "openhop"
OLD_BRAND = "opencode-unlimited"
CREATE_NO_WINDOW = 0x08000000
IS_WINDOWS = sys.platform == "win32"
IS_LINUX = sys.platform.startswith("linux")
# Only Windows knows creationflags; elsewhere the flag must be 0.
NO_WINDOW_FLAGS = CREATE_NO_WINDOW if IS_WINDOWS else 0

if IS_WINDOWS:
    LOCAL_APPDATA = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
else:
    # XDG data home (~/.local/share): where the Linux version keeps its state, like %LOCALAPPDATA% on Windows.
    LOCAL_APPDATA = Path(os.environ.get("XDG_DATA_HOME") or (Path.home() / ".local" / "share"))
DEST_DIR = LOCAL_APPDATA / BRAND
PREV_DEST_DIR = LOCAL_APPDATA / PREV_BRAND
OLD_DEST_DIR = LOCAL_APPDATA / OLD_BRAND
SCRIPTS_DIR = DEST_DIR / "scripts"
BIN_DIR = DEST_DIR / "bin"
GUARD_DIR = DEST_DIR / "guard"
KEEPER_DIR = DEST_DIR / "keeper"
LANE_DIR = DEST_DIR / "lane"
LANE_SERVERS_DIR = LANE_DIR / "servers"

PAUSE_FILE = DEST_DIR / "keeper.pause"
# The master switch: present = the user turned HrazCode off (OpenCode uses its normal connection).
OFF_FILE = LANE_DIR / "hrazcode_off.json"
OLD_OFF_FILE = LANE_DIR / "openhop_off.json"


def is_openhop_off() -> bool:
    return OFF_FILE.is_file() or OLD_OFF_FILE.is_file()


# Runtime markers the OpenCode/HrazCode desktop injects into its engine and integrated terminals.
# They describe the desktop's own session/storage profile, not the user's CLI settings.
_DESKTOP_RUNTIME_ENV = (
    "OPENCODE",
    "OPENCODE_CLIENT",
    "OPENCODE_SESSION_ID",
    "OPENCODE_TERMINAL",
    "OPENCODE_PASSWORD",
    "OPENCODE_SERVER_PASSWORD",
    "OPENCODE_DISABLE_EMBEDDED_WEB_UI",
    "OPENCODE_EXPERIMENTAL_FILEWATCHER",
    "OPENCODE_EXPERIMENTAL_ICON_DISCOVERY",
)
_ENGINE_PATH_ENV = (
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "OPENCODE_DB",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_MODELS_PATH",
    "OPENCODE_WEB_DIR",
)


def _is_desktop_engine_path(value: str) -> bool:
    """True when a path points inside a desktop app's private engine profile (…\\ai.*.desktop\\engine\\…)."""
    raw = (value or "").strip().strip('"')
    if not raw or len(raw) > 520 or any(ch in raw for ch in "\r\n{}[]"):
        return False
    parts = [p for p in re.split(r"[\\/]+", raw.lower()) if p]
    for i, part in enumerate(parts[:-1]):
        if ".desktop" in part:
            for nxt in parts[i + 1:]:
                if nxt == "engine" or nxt.startswith(("engine-", "engine_")):
                    return True
    return False


def cli_lane_env() -> dict[str, str]:
    """Environment for the protected OpenCode CLI lane, isolated from the desktop app's runtime profile.

    The desktop app gives its engine and integrated terminals XDG_* dirs inside its own engine folder
    plus OPENCODE_* session/runtime markers. If the tray or a terminal inheriting that environment opens
    the CLI lane, OpenCode stores chats in the desktop engine DB instead of the normal CLI DB
    (%USERPROFILE%\\.local\\share\\opencode) and a later launch from a clean environment looks empty.
    Strip those host markers (and any OPENCODE_*/XDG_* path aimed at a desktop engine profile) while
    keeping real user overrides such as OPENCODE_CONFIG, OPENCODE_API_KEY or a non-engine XDG_DATA_HOME.
    """
    env = os.environ.copy()
    for key in _DESKTOP_RUNTIME_ENV:
        env.pop(key, None)
    for key in list(env):
        if key.upper() in _ENGINE_PATH_ENV and _is_desktop_engine_path(env.get(key, "")):
            env.pop(key, None)
    return env


def _pid_is_opencode(pid: int, started_at: float = 0.0) -> bool:
    """True when pid is a live OpenCode process (and not a recycled PID from after started_at)."""
    try:
        import psutil
        p = psutil.Process(int(pid))
        if started_at and p.create_time() > float(started_at) + 5.0:
            return False
        name = (p.name() or "").lower()
        return "opencode" in name
    except Exception:
        # Never probe a PID with os.kill(pid, 0) on Windows: it calls TerminateProcess, not a check.
        try:
            if IS_WINDOWS:
                import ctypes
                k32 = ctypes.windll.kernel32
                handle = k32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
                if not handle:
                    return False
                try:
                    code = ctypes.c_ulong()
                    if not k32.GetExitCodeProcess(handle, ctypes.byref(code)):
                        return False
                    return code.value == 259  # STILL_ACTIVE
                finally:
                    k32.CloseHandle(handle)
            os.kill(int(pid), 0)
            return True
        except Exception:
            return False


def register_lane_server(pid: int, port: int, password: str, cwd: str, started_at: float | None = None) -> None:
    """Record a live CLI-lane private server so auto-resume can send 'continue' through the TUI's own server.

    Only the local server address and its per-launch password are stored, under the app's lane folder.
    """
    try:
        LANE_SERVERS_DIR.mkdir(parents=True, exist_ok=True)
        record = {
            "pid": int(pid),
            "port": int(port),
            "url": f"http://127.0.0.1:{int(port)}",
            "password": str(password or ""),
            "cwd": str(cwd or ""),
            "started_at": float(started_at or time.time()),
        }
        target = LANE_SERVERS_DIR / f"server-{int(pid)}.json"
        tmp = target.with_suffix(".tmp")
        tmp.write_text(json.dumps(record), encoding="utf-8")
        os.replace(tmp, target)
    except Exception:
        pass


def unregister_lane_server(pid: int) -> None:
    """Remove a CLI-lane private server record (safe to call more than once)."""
    try:
        (LANE_SERVERS_DIR / f"server-{int(pid)}.json").unlink(missing_ok=True)
    except Exception:
        pass


def _discover_lane_servers() -> list[dict]:
    """Find live CLI-lane private servers even without a registry file (e.g. windows opened before an update).

    Only an ephemeral `opencode-cli serve --port N --hostname 127.0.0.1` child of the HrazCode CLI lane
    (a `--lane` / `zen_lane.py` launcher) matches; the desktop app's own service and the normal background
    service are never picked.
    """
    out: list[dict] = []
    try:
        import psutil
        for p in psutil.process_iter(["pid", "name", "cmdline"]):
            try:
                if "opencode" not in (p.info.get("name") or "").lower():
                    continue
                cmd = [str(c) for c in (p.info.get("cmdline") or [])]
                low = [c.lower() for c in cmd]
                if "serve" not in low or "--service" in low:
                    continue
                if "--port" not in low or "--hostname" not in low:
                    continue
                host_i = low.index("--hostname")
                if host_i + 1 >= len(low) or low[host_i + 1] not in ("127.0.0.1", "localhost"):
                    continue
                port_i = low.index("--port")
                if port_i + 1 >= len(low):
                    continue
                port = int(cmd[port_i + 1])
                if not (0 < port < 65536):
                    continue
                parent = p.parent()
                pcmd = " ".join(parent.cmdline() if parent is not None else []).lower()
                if "--lane" not in pcmd and "zen_lane" not in pcmd:
                    continue
                env = p.environ()
                password = str(env.get("OPENCODE_PASSWORD") or "")
                if not password:
                    continue
                out.append({
                    "pid": int(p.pid),
                    "port": port,
                    "url": f"http://127.0.0.1:{port}",
                    "password": password,
                    "cwd": str(p.cwd()),
                    "started_at": float(p.create_time()),
                })
            except Exception:
                continue
    except Exception:
        pass
    return out


def live_lane_servers() -> list[dict]:
    """Records of CLI-lane private servers whose process is still alive (stale records are removed)."""
    by_pid: dict[int, dict] = {}
    try:
        if LANE_SERVERS_DIR.is_dir():
            for path in LANE_SERVERS_DIR.glob("server-*.json"):
                try:
                    rec = json.loads(path.read_text(encoding="utf-8"))
                    if not isinstance(rec, dict):
                        raise ValueError("not an object")
                    pid = int(rec.get("pid") or 0)
                    port = int(rec.get("port") or 0)
                    if not pid or not port or not _pid_is_opencode(pid, float(rec.get("started_at") or 0)):
                        raise ValueError("stale")
                    rec["pid"], rec["port"] = pid, port
                    rec.setdefault("url", f"http://127.0.0.1:{port}")
                    by_pid[pid] = rec
                except Exception:
                    try:
                        path.unlink(missing_ok=True)
                    except Exception:
                        pass
    except Exception:
        pass
    for rec in _discover_lane_servers():
        by_pid.setdefault(int(rec["pid"]), rec)
    return list(by_pid.values())


def _cli_tui_dirs() -> list[Path]:
    """Where the normal OpenCode CLI/TUI writes its per-server tab files (never the desktop engine's)."""
    env = cli_lane_env()
    xdg = (env.get("XDG_STATE_HOME") or "").strip()
    base = Path(xdg) if xdg else (Path.home() / ".local" / "state")
    root = base / "opencode"
    return [root / "latest" / "tui", root / "tui"]


def _collect_session_ids(value, out: set[str]) -> None:
    if isinstance(value, dict):
        sid = value.get("sessionID")
        if isinstance(sid, str) and sid:
            out.add(sid)
        for item in value.values():
            _collect_session_ids(item, out)
    elif isinstance(value, list):
        for item in value:
            _collect_session_ids(item, out)


def tui_open_sessions(url: str) -> tuple[set[str], float]:
    """Session IDs open in the TUI connected to a private server URL, plus its tabs file's mtime.

    OpenCode's TUI saves its tabs as tabs-<sha256(server URL)>.json, so each Antigravity/CLI window's
    private server has its own file and tells us which chat that live server is displaying.
    """
    ids: set[str] = set()
    mtime = 0.0
    if not url:
        return ids, mtime
    try:
        import hashlib
        name = f"tabs-{hashlib.sha256(url.encode('utf-8')).hexdigest()}.json"
    except Exception:
        return ids, mtime
    for directory in _cli_tui_dirs():
        try:
            if not directory.is_dir():
                continue
            candidates = list(directory.glob(name))
            if not candidates:
                # Some versions keep the tab file one level higher (e.g. state/opencode/latest/).
                candidates = list(directory.parent.glob(name))
            for path in candidates:
                try:
                    mtime = max(mtime, path.stat().st_mtime)
                    _collect_session_ids(json.loads(path.read_text(encoding="utf-8")), ids)
                except Exception:
                    continue
        except Exception:
            continue
    return ids, mtime


GUARD_STATE_FILE = GUARD_DIR / "state.json"
GUARD_LOG_FILE = GUARD_DIR / "guard.log"
KEEPER_LOG_FILE = KEEPER_DIR / "keeper.log"
OPENCODE_LOG_FILE = Path.home() / ".local" / "share" / "opencode" / "log" / "opencode.log"
OPENCODE_DATA_DIR = Path.home() / ".local" / "share" / "opencode"


def opencode_db_path() -> Path:
    """OpenCode's chat database: the most recently used opencode*.db in its data folder.

    Usually 'opencode.db', but some OpenCode builds keep a database per release channel
    ('opencode-<channel>.db'). Picking the one written last means openhop reads the chats the user is
    really using. Falls back to 'opencode.db' (which may not exist) so callers can keep their is_file() check.
    """
    default = OPENCODE_DATA_DIR / "opencode.db"
    best, best_t = default, -1.0
    try:
        for db in OPENCODE_DATA_DIR.glob("opencode*.db"):
            if not db.is_file():
                continue
            t = db.stat().st_mtime
            wal = db.with_name(db.name + "-wal")
            if wal.is_file():
                t = max(t, wal.stat().st_mtime)
            if t > best_t:
                best, best_t = db, t
    except OSError:
        pass
    return best

TASK_KEEPER = "HrazCode-Keeper"
TASK_GUARD = "HrazCode-Guard"
MUTEX_KEEPER = "HrazCode-Keeper"
MUTEX_GUARD = "HrazCode-Guard"
FW_RULE_PREFIX = "HRAZCODE_LEAKGUARD_"
OLD_TASK_KEEPER = "OpencodeUnlimited-Keeper"
OLD_TASK_GUARD = "OpencodeUnlimited-Guard"
OLD_MUTEX_KEEPER = "OpencodeUnlimitedKeeper"
OLD_MUTEX_GUARD = "OpencodeUnlimitedGuard"
OLD_FW_RULE_PREFIX = "OUC_LEAKGUARD_"
PREV_FW_RULE_PREFIX = "OPENHOP_LEAKGUARD_"
SERVICE_PROXY_PORT = int(os.environ.get("OUC_SERVICE_PROXY_PORT", "41987"))
# OpenCode Desktop 2.6+ replaced the Electron shell with a native app: opencode-desktop.exe beside
# opencode-desktop.dll. The old Electron app was OpenCode.exe with resources\app.asar. Beta/dev builds
# use slightly different exe names in the same layout.
_NATIVE_DESKTOP_NAMES = ("opencode-desktop.exe", "opencode beta.exe", "opencode dev.exe")
_NATIVE_DESKTOP_DLL = "opencode-desktop.dll"

if IS_WINDOWS:
    _WARP_CANDIDATES = (
        Path(r"C:\Program Files\Cloudflare\Cloudflare WARP\warp-cli.exe"),
        Path(r"C:\Program Files (x86)\Cloudflare\Cloudflare WARP\warp-cli.exe"),
        LOCAL_APPDATA / "Cloudflare" / "Cloudflare WARP" / "warp-cli.exe",
    )
    _OPENCODE_CANDIDATES = (
        LOCAL_APPDATA / "Programs" / "ai.oliviacode.desktop" / "resources" / "opencode-cli.exe",
        LOCAL_APPDATA / "Programs" / "ai.opencode.desktop" / "resources" / "opencode-cli.exe",
        LOCAL_APPDATA / "Programs" / "ai.opencode.desktop" / "opencode-cli.exe",
        Path(r"C:\Program Files\ai.opencode.desktop\opencode-cli.exe"),
        Path(r"C:\Program Files\OpenCode\opencode-cli.exe"),
        Path(r"C:\Program Files (x86)\ai.opencode.desktop\opencode-cli.exe"),
        Path(r"C:\Program Files (x86)\OpenCode\opencode-cli.exe"),
        Path.home() / ".opencode" / "bin" / "opencode.exe",
        LOCAL_APPDATA / "opencode" / "opencode.exe",
        Path.home() / ".bun" / "bin" / "opencode.exe",
    )
else:
    _WARP_CANDIDATES = (Path("/usr/bin/warp-cli"), Path("/bin/warp-cli"), Path("/usr/local/bin/warp-cli"))
    _OPENCODE_CANDIDATES = (
        Path.home() / ".opencode" / "bin" / "opencode",
        Path.home() / ".bun" / "bin" / "opencode",
        Path.home() / ".local" / "bin" / "opencode",
        Path.home() / ".npm-global" / "bin" / "opencode",
        Path("/usr/local/bin/opencode"),
        Path("/usr/bin/opencode"),
        Path("/opt/OpenCode/resources/opencode-cli"),
        Path("/usr/lib/opencode-desktop/resources/opencode-cli"),
    )

_FALLBACK_OPENCODE_AAAA = (
    "2606:4700::6810:7f60",
    "2606:4700::6810:8060",
    "2606:4700::6810:84e5",
    "2606:4700::6810:85e5",
    "2606:4700::6811:d209",
    "2606:4700::6812:a42",
    "2606:4700::6812:b42",
    "2606:4700:10::6814:2011",
    "2606:4700:10::6814:2111",
    "2606:4700:10::6814:2211",
    "2606:4700:10::6814:2311",
    "2606:4700:10::ac42:ad95",
    "2606:4700:10::ac42:ad96",
    "2606:4700:10::ac42:ad97",
    "2606:4700:10::ac42:ad98",
    "2606:4700:20::681a:641",
    "2606:4700:20::681a:741",
    "2606:4700:20::681a:841",
    "2606:4700:20::681a:941",
    "2606:4700:30::6818:101",
    "2606:4700:30::6818:201",
    "2606:4700:30::6818:301",
    "2606:4700:30::6818:401",
    "2606:4700:30::ac43:8001",
    "2606:4700:30::ac43:8002",
    "2606:4700:30::ac43:9001",
    "2606:4700:30::ac43:9002",
    "2606:4700:30::ac43:a001",
    "2606:4700:30::ac43:a002",
    "2606:4700:31::a29f:8001",
    "2606:4700:31::a29f:8002",
    "2606:4700:31::a29f:9001",
    "2606:4700:31::a29f:9002",
    "2606:4700:e0::ac40:9001",
    "2606:4700:e0::ac40:9002",
)

_IPV6_RE = re.compile(r"\b([0-9a-fA-F:]+:[0-9a-fA-F:]+)\b")


def is_own_path(path: str) -> bool:
    """True for files that belong to HrazCode (or an earlier openhop/Opencode Unlimited install).

    Matches a whole folder name, so a real OpenCode install is never mistaken for ours."""
    parts = {p for p in re.split(r"[\\/]+", (path or "").lower()) if p}
    return (BRAND.lower() in parts or PREV_BRAND in parts or OLD_BRAND in parts
            or any("opencode-infinite" in p for p in parts))


def _is_wrapper_script(path: Path) -> bool:
    """True for small shell scripts that only wrap OpenCode (ours, or the old Linux version's), not OpenCode."""
    try:
        if path.stat().st_size > 64 * 1024:
            return False
        head = path.read_bytes()[:4096].lower()
        return head.startswith(b"#!") and any(w in head for w in (
            b"hrazcode", b"openhop", b"opencode-unlimited", b"zen-lane", b"ouc_real_bin"))
    except Exception:
        return False


def _usable_opencode(path: Path | str) -> bool:
    p = Path(path)
    return p.is_file() and not is_own_path(str(p)) and not _is_wrapper_script(p) and (IS_WINDOWS or os.access(p, os.X_OK))


def _migrate_previous_brand() -> None:
    """Move %LOCALAPPDATA%\\openhop data to %LOCALAPPDATA%\\HrazCode once, without losing settings.

    Runs at import time so every entry point (window, tray, workers, CLI lane) sees the same paths.
    A plain rename is instant and keeps voice models/Tor from being copied; if a running old worker
    still holds a file, the data is copied instead and the old folder is renamed out of the way.
    """
    old = PREV_DEST_DIR
    if not old.is_dir() or old.resolve() == DEST_DIR.resolve():
        return
    marker = DEST_DIR / "migrated_from_openhop.txt"

    # Fast path: nothing created the new folder yet, so rename the whole tree in one step.
    if not DEST_DIR.exists():
        try:
            old.rename(DEST_DIR)
            (DEST_DIR / "migrated_from_openhop.txt").write_text(
                json.dumps({"from": str(old), "at": time.strftime("%Y-%m-%d %H:%M:%S"), "mode": "rename"}),
                encoding="utf-8")
            return
        except OSError:
            pass

    # Slow path: the new folder already exists (or a worker holds a handle). Copy only what's missing.
    failed = 0
    try:
        DEST_DIR.mkdir(parents=True, exist_ok=True)
        for root, _dirs, files in os.walk(old):
            rel = Path(root).relative_to(old)
            (DEST_DIR / rel).mkdir(parents=True, exist_ok=True)
            for name in files:
                src = Path(root) / name
                dst = DEST_DIR / rel / name
                if dst.exists():
                    continue
                try:
                    shutil.copy2(src, dst)
                except OSError:
                    failed += 1
        marker.write_text(json.dumps({"from": str(old), "at": time.strftime("%Y-%m-%d %H:%M:%S"),
                                      "mode": "copy", "failed": failed}), encoding="utf-8")
    except Exception:
        return

    # The old name must disappear from %LOCALAPPDATA%. Only delete it when every file was copied;
    # otherwise keep the data under a HrazCode backup name so nothing is lost.
    try:
        if failed == 0:
            shutil.rmtree(old)
        else:
            backup = DEST_DIR.with_name(DEST_DIR.name + ".old")
            if backup.exists():
                backup = DEST_DIR.with_name(DEST_DIR.name + ".old-" + time.strftime("%Y%m%d%H%M%S"))
            old.rename(backup)
    except OSError:
        pass


_migrate_previous_brand()


def ensure_dirs() -> None:
    """Create state and log directories if missing."""
    _migrate_previous_brand()
    for d in (DEST_DIR, SCRIPTS_DIR, BIN_DIR, GUARD_DIR, KEEPER_DIR, LANE_DIR):
        d.mkdir(parents=True, exist_ok=True)


def run_hidden(
    args: list[str],
    timeout: float = 15.0,
) -> subprocess.CompletedProcess[str]:
    """Run a subprocess without spawning a visible Windows console window."""
    return subprocess.run(
        args,
        capture_output=True,
        text=True,
        errors="replace",
        timeout=timeout,
        creationflags=NO_WINDOW_FLAGS,
        stdin=subprocess.DEVNULL,
    )


def find_warp_cli() -> str | None:
    """Locate Cloudflare warp-cli.exe."""
    env_bin = os.environ.get("OUC_WARP_BIN", "").strip()
    if env_bin and Path(env_bin).is_file():
        return env_bin
    on_path = shutil.which("warp-cli")
    if on_path:
        return on_path
    for candidate in _WARP_CANDIDATES:
        if candidate.is_file():
            return str(candidate)
    return None


def _version_key(path: Path) -> tuple[int, ...]:
    """Sort CLI folders by their version (2.10.0 after 2.9.0, not before it)."""
    m = re.search(r"(\d+(?:\.\d+)+)", str(path))
    return tuple(int(p) for p in m.group(1).split(".")) if m else ()


def _cli_version(path: Path) -> tuple[int, ...]:
    """Version of an opencode-cli candidate: from its staged folder name (cli\\\\2.6.7-x64-<id>, cli\\\\2.5.1-x64),
    else from the opencode-cli.version file the native OpenCode Desktop (2.6+) keeps next to its CLI, else any
    dotted version in the path."""
    key = _version_key(path)
    if key:
        return key
    try:
        info = path.with_name("opencode-cli.version")
        if info.is_file():
            m = re.search(r"(\d+(?:\.\d+)+)", info.read_text(encoding="utf-8", errors="replace")[:64])
            if m:
                return tuple(int(x) for x in m.group(1).split("."))
    except Exception:
        pass
    return ()


def _merge_mcp_entry(path: Path, name: str, entry: dict) -> None:
    """Add or repair one MCP server in an OpenCode JSON config, preserving everything else."""
    try:
        if not path.is_file():
            return
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            return
        mcp = data.get("mcp")
        if not isinstance(mcp, dict):
            mcp = {}
            data["mcp"] = mcp
        if mcp.get(name) == entry:
            return
        mcp[name] = entry
        backup = path.with_name(path.name + ".bak-hrazcode")
        if not backup.exists():
            shutil.copy2(path, backup)
        tmp = path.with_name(path.name + ".hrazcode-tmp")
        tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    except Exception:
        pass


def find_web_tools_host() -> str | None:
    """Locate a desktop build that ships HrazCode's resources\\web-tools.mjs.

    Kept separate from find_opencode_desktop(): web-tools runs inside the rebranded Electron build
    (HrazCode.exe) even when "Launch OpenCode Desktop" must open the genuine OpenCode Desktop.
    """
    if not IS_WINDOWS:
        return None
    candidates: list[Path] = []
    try:
        import psutil
        for p in psutil.process_iter(["name", "exe", "cmdline"]):
            try:
                cmdline = p.info.get("cmdline") or []
                if any("web-tools.mjs" in str(arg).lower() for arg in cmdline):
                    exe = p.info.get("exe") or ""
                    if exe:
                        candidates.append(Path(exe))
            except Exception:
                pass
    except Exception:
        pass
    candidates.extend((
        LOCAL_APPDATA / "Programs" / "ai.oliviacode.desktop" / "HrazCode.exe",
        LOCAL_APPDATA / "Programs" / "ai.oliviacode.desktop" / "Oliviacode.exe",
    ))
    try:
        candidates.extend((LOCAL_APPDATA / "Programs").glob("*/HrazCode.exe"))
    except Exception:
        pass
    seen: set[str] = set()
    for exe in candidates:
        try:
            key = str(exe).lower()
            if key in seen:
                continue
            seen.add(key)
            if exe.is_file() and (exe.parent / "resources" / "web-tools.mjs").is_file():
                return str(exe)
        except Exception:
            pass
    return None


def ensure_cli_mcp_config() -> None:
    """Make the standalone OpenCode CLI see HrazCode's own web-tools MCP server.

    The desktop service and the CLI can read different opencode.json files. On a normal terminal the
    CLI uses ~/.config/opencode/opencode.json, so an MCP entry added only to the desktop's engine
    config is invisible there. Add/repair web-tools in every config the CLI may read.
    """
    if not IS_WINDOWS:
        return
    try:
        desktop = find_web_tools_host()
        if not desktop:
            return
        exe = Path(desktop)
        web_tools = exe.parent / "resources" / "web-tools.mjs"
        if not web_tools.is_file():
            return
        appdata = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
        app_dir = appdata / exe.parent.name
        entry = {
            "type": "local",
            "command": [str(exe), str(web_tools)],
            "environment": {
                "ELECTRON_RUN_AS_NODE": "1",
                "OLIVIACODE_WEB_TOOLS_CONFIG": str(app_dir / "web-tools.json"),
            },
            "enabled": True,
        }
        paths = [Path.home() / ".config" / "opencode" / "opencode.json"]
        xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
        if xdg:
            paths.append(Path(xdg) / "opencode" / "opencode.json")
        paths.append(app_dir / "engine" / "config" / "opencode" / "opencode.json")
        seen: set[str] = set()
        for p in paths:
            key = str(p).lower()
            if key in seen:
                continue
            seen.add(key)
            _merge_mcp_entry(p, "web-tools", entry)
    except Exception:
        pass


def _native_desktop_exe(path: str | Path | None) -> bool:
    """True for the native OpenCode Desktop (2.6+): opencode-desktop.exe beside opencode-desktop.dll."""
    try:
        p = Path(str(path))
        return (p.is_file() and p.name.lower() in _NATIVE_DESKTOP_NAMES
                and (p.parent / _NATIVE_DESKTOP_DLL).is_file())
    except Exception:
        return False


def _electron_desktop_exe(path: str | Path | None) -> bool:
    """True for the Electron OpenCode Desktop (up to 2.5.x): OpenCode.exe with resources\\app.asar."""
    try:
        p = Path(str(path))
        return p.is_file() and (p.parent / "resources" / "app.asar").is_file()
    except Exception:
        return False


def _desktop_exe_in(folder: Path) -> Path | None:
    """The genuine OpenCode Desktop GUI exe in an install folder (native 2.6+ first, then Electron)."""
    for name in _NATIVE_DESKTOP_NAMES:
        exe = folder / name
        if _native_desktop_exe(exe):
            return exe
    exe = folder / "OpenCode.exe"
    if _electron_desktop_exe(exe):
        return exe
    return None


def _opencode_desktop_dirs() -> list[Path]:
    """Windows folders where genuine OpenCode Desktop may be installed (Electron up to 2.5.x or native 2.6+)."""
    dirs: list[Path] = [
        LOCAL_APPDATA / "Programs" / "ai.opencode.desktop",
        LOCAL_APPDATA / "Programs" / "OpenCode",
        LOCAL_APPDATA / "OpenCode",
        LOCAL_APPDATA / "ai.opencode.desktop",
        Path(r"C:\Program Files\OpenCode"),
        Path(r"C:\Program Files\ai.opencode.desktop"),
        Path(r"C:\Program Files (x86)\OpenCode"),
        Path(r"C:\Program Files (x86)\ai.opencode.desktop"),
    ]
    # Beta/dev channels and the folder the native updater stages the new app in
    # (%LOCALAPPDATA%\Programs\ai.opencode.desktop.beta, .ai.opencode.desktop.prestage-<id>, ...).
    try:
        for folder in sorted((LOCAL_APPDATA / "Programs").iterdir()):
            low = folder.name.lower()
            if folder.is_dir() and "ai.opencode.desktop" in low and "oliviacode" not in low and folder not in dirs:
                dirs.append(folder)
    except Exception:
        pass
    return dirs


def _native_appdata_dirs(appdata: Path) -> list[Path]:
    """Per-user data folders of the native OpenCode Desktop (2.6+): %APPDATA%\\rune-opencode.stable, etc."""
    out: list[Path] = []
    roots = [appdata, LOCAL_APPDATA]
    extra = os.environ.get("RUNE_DIRS_ROOT", "").strip()
    if extra:
        roots.insert(0, Path(extra) / "data")
    for root in roots:
        try:
            for d in sorted(root.iterdir()):
                low = d.name.lower()
                if d.is_dir() and "rune-opencode" in low and d not in out:
                    out.append(d)
        except OSError:
            pass
    return out


def find_opencode_cli() -> str | None:
    """Locate the real opencode CLI binary, skipping wrapper shims and older bundled copies."""
    env_bin = os.environ.get("OUC_REAL_BIN", "").strip()
    if env_bin and Path(env_bin).is_file():
        return env_bin

    appdata = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))

    # 1. The desktop apps keep their current CLI in AppData\Roaming\<desktop>\cli\<version>. Native
    #    OpenCode Desktop 2.6+ stages its CLI under its per-user folder (rune-opencode.stable\cli\<version>-x64-<id>;
    #    beta/dev channels use rune-opencode.beta / rune-opencode.pr-<id>), and its app folder ships
    #    opencode-cli.exe next to opencode-desktop.exe. Prefer the newest one: the copy in resources\ can lag
    #    behind the database schema.
    cli_candidates: list[Path] = []
    for desktop_dir in ("ai.oliviacode.desktop", "ai.opencode.desktop"):
        cli_dir = appdata / desktop_dir / "cli"
        if cli_dir.is_dir():
            cli_candidates.extend(p for p in cli_dir.rglob("opencode-cli.exe") if p.is_file())
    for native_dir in _native_appdata_dirs(appdata):
        try:
            cli_dir = native_dir / "cli"
            if cli_dir.is_dir():
                cli_candidates.extend(p for p in cli_dir.rglob("opencode-cli.exe") if p.is_file())
        except OSError:
            pass
    for folder in _opencode_desktop_dirs():
        for rel in (("opencode-cli.exe",), ("resources", "opencode-cli.exe")):
            candidate = folder.joinpath(*rel)
            if candidate.is_file():
                cli_candidates.append(candidate)
    for candidate in _OPENCODE_CANDIDATES:
        if candidate.is_file():
            cli_candidates.append(candidate)
    seen_cli: set[str] = set()
    for p in sorted(cli_candidates, key=_cli_version, reverse=True):
        key = str(p).lower()
        if key in seen_cli:
            continue
        seen_cli.add(key)
        if _usable_opencode(p):
            return str(p)

    # 2. npm's global CLI is a last resort: older npm releases can be incompatible with the current DB.
    npm_cli = appdata / "npm" / "opencode.cmd"
    if _usable_opencode(npm_cli):
        return str(npm_cli)

    # 3. PATH lookup
    for name in ("opencode.exe", "opencode"):
        found = shutil.which(name)
        if not found:
            continue
        if not _usable_opencode(found):
            continue
        return found
    if not IS_WINDOWS:
        # Linux: search PATH without our own bin folder (our 'opencode' shim comes first there)
        for d in os.environ.get("PATH", "").split(os.pathsep):
            if d and not is_own_path(d) and _usable_opencode(Path(d) / "opencode"):
                return str(Path(d) / "opencode")

    # 4. A running CLI is still better than nothing, but never npm's old copy and never our own shim.
    try:
        import psutil
        for p in psutil.process_iter(["name", "exe"]):
            try:
                name = (p.info["name"] or "").lower()
                exe = p.info["exe"] or ""
                parts = {part for part in re.split(r"[\\/]+", exe.lower()) if part}
                # OpenCode Desktop's own window is also "OpenCode.exe" (in ai.opencode.desktop\); that's the GUI,
                # not the CLI, so only take the CLI binary from there (resources\opencode-cli.exe).
                is_desktop_gui = name == "opencode.exe" and "ai.opencode.desktop" in parts and "resources" not in parts
                is_cli_name = "opencode-cli" in name or name == "opencode.exe" or (not IS_WINDOWS and name == "opencode")
                if "npm" in parts:
                    continue
                if is_cli_name and not is_own_path(exe) and not is_desktop_gui and _usable_opencode(exe):
                    return str(exe)
            except Exception:
                pass
    except Exception:
        pass
    return None


def _is_desktop_exe(exe: str) -> bool:
    """True for an OpenCode Desktop GUI binary, Electron (resources\\app.asar beside OpenCode.exe) or the native
    app 2.6+ (opencode-desktop.exe beside opencode-desktop.dll). Callers still verify it is OpenCode's."""
    try:
        p = Path(exe)
        return _electron_desktop_exe(p) or _native_desktop_exe(p)
    except Exception:
        return False


def _running_original_desktop() -> str | None:
    """A running genuine OpenCode Desktop window (Electron OpenCode.exe or native opencode-desktop.exe).
    Never HrazCode's rebranded build or its MCP host."""
    try:
        import psutil
        for p in psutil.process_iter(["name", "exe", "cmdline"]):
            try:
                name = (p.info.get("name") or "").lower()
                exe = p.info.get("exe") or ""
                if not exe or is_own_path(exe):
                    continue
                if name == "opencode.exe" and _electron_desktop_exe(exe):
                    pass  # Electron build (up to 2.5.x)
                elif name in _NATIVE_DESKTOP_NAMES and _native_desktop_exe(exe):
                    pass  # native build (2.6+)
                else:
                    continue
                if Path(exe).parent.name.lower() == "ai.oliviacode.desktop":
                    continue
                # web-tools.mjs keeps an Electron exe alive as a Node MCP server; it is not the app window.
                cmdline = " ".join(p.info.get("cmdline") or []).lower()
                if name == "opencode.exe" and "web-tools.mjs" in cmdline:
                    continue
                return str(exe)
            except Exception:
                pass
    except Exception:
        pass
    return None


def find_opencode_desktop() -> str | None:
    """Locate the genuine OpenCode Desktop GUI.

    HrazCode has a rebranded Electron build (ai.oliviacode.desktop\\HrazCode.exe) and runs
    HrazCode.exe as its web-tools MCP host. Both can look like a desktop app to a process scan, so
    they must not win here: "Launch OpenCode Desktop" has to open OpenCode itself. The rebranded
    build is only a last resort on PCs that have no genuine OpenCode install at all.
    """
    if not IS_WINDOWS:
        return _find_opencode_desktop_linux()

    running = _running_original_desktop()
    if running:
        return running

    # Native layout: opencode-desktop.exe (2.6+) beside its dll, or the Electron OpenCode.exe, in the
    # stable install folder first, then beta/dev and the folder the updater prestages the new app in.
    for folder in _opencode_desktop_dirs():
        exe = _desktop_exe_in(folder)
        if exe:
            return str(exe)

    # 3. A Desktop / Start Menu shortcut that points at a genuine OpenCode Desktop exe
    try:
        import win32com.client
        shell = win32com.client.Dispatch("WScript.Shell")
        shortcut_dirs = (
            Path.home() / "Desktop",
            Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming")) / "Microsoft" / "Windows" / "Start Menu" / "Programs",
        )
        for sdir in shortcut_dirs:
            if sdir.is_dir():
                for lnk in sdir.rglob("*opencode*.lnk"):
                    if any(w in lnk.name.lower() for w in ("unlimited", "infinite", "openhop")):
                        continue
                    try:
                        sc = shell.CreateShortCut(str(lnk))
                        target_path = sc.Targetpath
                        target_name = Path(target_path).name.lower() if target_path else ""
                        if (target_path and (target_name == "opencode.exe" or target_name in _NATIVE_DESKTOP_NAMES)
                                and not is_own_path(target_path) and _is_desktop_exe(target_path)):
                            return str(target_path)
                    except Exception:
                        pass
    except Exception:
        pass

    # 4. Last resort: the HrazCode-branded Electron build, only when no genuine install exists.
    for name in ("HrazCode.exe", "Oliviacode.exe"):
        exe = LOCAL_APPDATA / "Programs" / "ai.oliviacode.desktop" / name
        try:
            if exe.is_file() and _is_desktop_exe(str(exe)):
                return str(exe)
        except Exception:
            pass
    return None


def ensure_opencode_protocol(exe: str | None = None) -> bool:
    """Point the opencode:// URL handler at the genuine OpenCode Desktop.

    The rebranded Electron build registered itself for this protocol on some installs, which made
    protocol links open HrazCode. Only a missing handler or one that points at a HrazCode/Oliviacode
    build is rewritten; a handler the user picked themselves is left alone.
    """
    if not IS_WINDOWS:
        return False
    exe = exe or find_opencode_desktop()
    if not exe:
        return False
    try:
        import winreg
        key_path = r"Software\Classes\opencode\shell\open\command"
        current = ""
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key_path) as key:
                current = str(winreg.QueryValueEx(key, "")[0] or "")
        except FileNotFoundError:
            pass
        low = current.lower()
        if current and not any(word in low for word in ("hrazcode", "oliviacode", "opencode-unlimited")):
            # Leave a handler the user chose, unless it points at an exe that is gone (for example the old
            # Electron OpenCode.exe after OpenCode Desktop updated itself in place to the native 2.6+ app).
            target = current.strip()
            if target.startswith('"'):
                end = target.find('"', 1)
                target = target[1:end] if end > 0 else target.strip('"')
            else:
                m = re.match(r"(?i)(.+?\.exe)\b", target)
                target = m.group(1) if m else target.split(" ")[0]
            if target and Path(target).is_file():
                return True
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key_path) as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, f'"{exe}" "%1"')
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\Classes\opencode") as key:
            try:
                winreg.QueryValueEx(key, "URL Protocol")
            except FileNotFoundError:
                winreg.SetValueEx(key, "URL Protocol", 0, winreg.REG_SZ, "")
        return True
    except Exception:
        return False


# OpenCode Desktop on Linux: the .deb/.rpm install the Electron app under /opt or /usr/lib and put a
# launcher on PATH; the AppImage is a single file wherever the user saved it.
# The official .deb/.rpm (2.3.0) install /opt/OpenCode/ai.opencode (+ resources/app.asar, resources/opencode-cli).
_LINUX_DESKTOP_NAMES = ("ai.opencode", "opencode-desktop", "OpenCode", "opencode-electron", "ai.opencode.desktop")


def _find_opencode_desktop_linux() -> str | None:
    try:
        import psutil
        for p in psutil.process_iter(["name", "exe"]):
            try:
                exe = p.info.get("exe") or ""
                low = exe.lower()
                if exe and not is_own_path(exe) and "opencode" in low and "resources" not in low and _is_desktop_exe(exe):
                    return exe
            except Exception:
                pass
    except Exception:
        pass
    for name in ("opencode-desktop",):
        found = shutil.which(name)
        if found and not is_own_path(found):
            return found
    for d in (Path("/opt/OpenCode"), Path("/opt/opencode-desktop"), Path("/opt/opencode"), Path("/usr/lib/opencode-desktop"),
              Path("/usr/lib/OpenCode"), Path("/opt/ai.opencode.desktop")):
        for name in _LINUX_DESKTOP_NAMES + ("opencode",):
            c = d / name
            if c.is_file() and os.access(c, os.X_OK):
                return str(c)
    for d in (Path.home() / "Applications", Path.home() / "Downloads", Path.home() / ".local" / "bin", Path.home() / "Desktop"):
        try:
            for c in sorted(d.glob("*.AppImage")):
                if "opencode" in c.name.lower() and "desktop" in c.name.lower():
                    return str(c)
        except Exception:
            pass
    return None


def run_warp(
    args: list[str],
    warp_bin: str | None = None,
    timeout: float = 15.0,
) -> tuple[int, str]:
    """Invoke warp-cli.exe, probing --accept-tos first then falling back."""
    exe = warp_bin or find_warp_cli()
    if not exe:
        return 1, "warp-cli.exe not found"

    for attempt in ([exe, "--accept-tos", *args], [exe, *args]):
        try:
            res = run_hidden(attempt, timeout=timeout)
            out = (res.stdout or "") + ("\n" + res.stderr if res.stderr else "")
            if res.returncode == 0:
                return 0, out.strip()
        except Exception as exc:
            out = str(exc)
    return 1, out.strip()


def warp_mode(warp_bin: str | None = None) -> str:
    """Return current WARP operation_mode from settings JSON (e.g. 'warp')."""
    rc, out = run_warp(["-j", "settings", "list"], warp_bin=warp_bin, timeout=6.0)
    if rc == 0 and out.startswith("{"):
        try:
            data = json.loads(out)
            op = data.get("settings", {}).get("operation_mode") or data.get("operation_mode")
            if isinstance(op, str):
                return op
            if isinstance(op, dict):
                return ",".join(op.keys())
        except Exception:
            pass
    return ""


def get_warp_protocol(warp_bin: str | None = None) -> str:
    """Return current WARP protocol (e.g. 'wireguard' or 'masque') in lowercase."""
    rc, out = run_warp(["-j", "settings"], warp_bin=warp_bin, timeout=5.0)
    if rc == 0 and "{" in out:
        try:
            idx_start = out.find("{")
            idx_end = out.rfind("}")
            if idx_start != -1 and idx_end != -1:
                data = json.loads(out[idx_start : idx_end + 1])
                proto = (
                    data.get("settings", {})
                    .get("warp_tunnel_protocol", "")
                    .lower()
                    .strip()
                )
                if proto:
                    return proto
        except Exception:
            pass
    rc2, out2 = run_warp(["settings"], warp_bin=warp_bin, timeout=5.0)
    if rc2 == 0 and out2:
        for line in out2.splitlines():
            if "protocol" in line.lower():
                if "wireguard" in line.lower():
                    return "wireguard"
                if "masque" in line.lower():
                    return "masque"
    return ""


def ensure_warp_protocol(desired: str = "wireguard", warp_bin: str | None = None) -> bool:
    """Ensure WARP tunnel protocol is set to desired without touching it if already set."""
    want = "masque" if desired.lower().strip() == "masque" else "wireguard"
    current = get_warp_protocol(warp_bin=warp_bin)
    if current == want:
        return True
    rc, _ = run_warp(["tunnel", "protocol", "set", "MASQUE" if want == "masque" else "WireGuard"],
                     warp_bin=warp_bin, timeout=10.0)
    return rc == 0


# App-Only ("isolated") is the default WARP scope: only OpenCode goes through WARP (local SOCKS5 on :40000),
# the rest of the PC stays on the normal connection. "tun" = whole PC through WARP.
DEFAULT_WARP_SCOPE = "isolated"
WARP_PROXY_PORT = 40000


def current_warp_scope() -> str:
    """The configured WARP scope ('isolated' or 'tun'). Single source of truth for every module."""
    try:
        from proxy_chain import get_egress_config
        raw = str(get_egress_config().get("warp_scope", DEFAULT_WARP_SCOPE)).lower().strip()
        return "tun" if raw == "tun" else "isolated"
    except Exception:
        return DEFAULT_WARP_SCOPE


def preferred_warp_protocol(scope: str | None = None) -> str:
    """WARP's local proxy mode only works over MASQUE (WARP 2026.x rejects it on WireGuard with
    'Proxy mode only supports MASQUE', and the WARP tray app then flips the mode back to full TUN),
    so App-Only needs MASQUE; full TUN keeps WireGuard."""
    return "masque" if (scope or current_warp_scope()) == "isolated" else "wireguard"


def warp_settings(warp_bin: str | None = None) -> dict:
    """WARP's current settings ({} when warp-cli doesn't answer). Read-only."""
    rc, out = run_warp(["-j", "settings", "list"], warp_bin=warp_bin, timeout=6.0)
    if rc == 0 and "{" in out:
        try:
            data = json.loads(out[out.find("{"):out.rfind("}") + 1])
            got = data.get("settings", data)
            return got if isinstance(got, dict) else {}
        except Exception:
            pass
    return {}


def _setting_str(value) -> str:
    if isinstance(value, dict):
        return ",".join(value.keys()).lower()
    return str(value or "").lower()


def apply_warp_mode(scope: str | None = None, warp_bin: str | None = None) -> None:
    """Put WARP into the operation mode (and protocol) the given scope needs. Does not connect.

    Only writes what is different: every write is a "settings change" for WARP, which drops the tunnel
    (status "Disconnected, Reason: Settings Changed") even when the value was already right.
    """
    scope = scope or current_warp_scope()
    cur = warp_settings(warp_bin=warp_bin)
    mode_now = _setting_str(cur.get("operation_mode"))
    if scope == "isolated":
        ensure_warp_protocol("masque", warp_bin=warp_bin)
        if str(cur.get("proxy_port", "")) != str(WARP_PROXY_PORT):
            run_warp(["proxy", "port", str(WARP_PROXY_PORT)], warp_bin=warp_bin)
        if mode_now != "proxy":
            run_warp(["mode", "proxy"], warp_bin=warp_bin)
    else:
        if mode_now != "warp":
            run_warp(["mode", "warp"], warp_bin=warp_bin)


def warp_status(warp_bin: str | None = None) -> tuple[bool, str, str]:
    """Return (is_connected, mode_name, raw_text) for WARP."""
    rc, out = run_warp(["-j", "status"], warp_bin=warp_bin, timeout=8.0)
    if rc == 0 and "{" in out:
        try:
            idx_start = out.find("{")
            idx_end = out.rfind("}")
            if idx_start != -1 and idx_end != -1:
                data = json.loads(out[idx_start : idx_end + 1])
                status = str(data.get("status", "")).strip()
                connected = status.lower() == "connected"
                mode = ""
                reason = data.get("reason")
                if isinstance(reason, dict):
                    cur = (
                        reason.get("SettingsChanged", {}).get("current", {})
                        if isinstance(reason.get("SettingsChanged"), dict)
                        else {}
                    )
                    op_mode = cur.get("operation_mode")
                    if isinstance(op_mode, str):
                        mode = op_mode
                    elif isinstance(op_mode, dict):
                        mode = ",".join(op_mode.keys())
                if not mode:
                    mode = warp_mode(warp_bin=warp_bin)
                return connected, mode, status
        except Exception:
            pass

    rc2, out2 = run_warp(["status"], warp_bin=warp_bin, timeout=8.0)
    connected = False
    raw_status = ""
    for line in (out2 or "").splitlines():
        line_s = line.strip()
        if "status" in line_s.lower() or "connected" in line_s.lower():
            if not raw_status:
                raw_status = line_s
            if "connected" in line_s.lower() and "disconnected" not in line_s.lower():
                connected = True
                break
    if not raw_status and out2:
        raw_status = out2.splitlines()[0].strip()
    return connected, "", raw_status


_CF_V4_NETS = tuple(ipaddress.IPv4Network(n) for n in (
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
    "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
    "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
))


def is_cloudflare_v6(addr: str) -> bool:
    """Return True if the address belongs to Cloudflare/WARP ranges (IPv6, or IPv4 for IPv4-only WARP exits)."""
    try:
        ip = ipaddress.ip_address(addr.split("%", 1)[0])
    except ValueError:
        return False
    if ip.version == 4:
        return any(ip in n for n in _CF_V4_NETS)
    if ip.is_link_local or ip.is_loopback or ip.is_multicast or ip.is_private:
        return False
    low = ip.exploded.lower()
    return low.startswith(("2606:", "2a09:"))


def get_warp_local_v6() -> str | None:
    """Return the active CloudflareWARP adapter global IPv6 address, or None."""
    if not IS_WINDOWS:
        try:
            import psutil
            import socket as _s
            for ifname, addrs in psutil.net_if_addrs().items():
                for a in addrs:
                    if a.family != _s.AF_INET6:
                        continue
                    cand = a.address.split("%", 1)[0]
                    if (ifname == "CloudflareWARP" or ifname.startswith("cloudflare")) and cand and not cand.startswith("fe80"):
                        return cand
                    if is_cloudflare_v6(cand):
                        return cand
        except Exception:
            pass
        return None
    # 1. Try directly querying the CloudflareWARP named interface
    try:
        res = run_hidden(
            ["netsh", "interface", "ipv6", "show", "addresses", "CloudflareWARP"],
            timeout=5.0,
        )
        if res.returncode == 0:
            for line in res.stdout.splitlines():
                m = _IPV6_RE.search(line)
                if not m:
                    continue
                cand = m.group(1).split("%", 1)[0]
                try:
                    ip = ipaddress.IPv6Address(cand)
                except ValueError:
                    continue
                if ip.is_link_local or ip.is_loopback or ip.is_multicast:
                    continue
                if is_cloudflare_v6(str(ip)) or ip.is_global:
                    return str(ip)
    except Exception:
        pass

    # 2. Localized Windows fallback: query all IPv6 addresses and look for Cloudflare ranges
    try:
        res_all = run_hidden(
            ["netsh", "interface", "ipv6", "show", "addresses"],
            timeout=5.0,
        )
        if res_all.returncode == 0:
            for line in res_all.stdout.splitlines():
                m = _IPV6_RE.search(line)
                if not m:
                    continue
                cand = m.group(1).split("%", 1)[0]
                try:
                    ip = ipaddress.IPv6Address(cand)
                except ValueError:
                    continue
                if ip.is_link_local or ip.is_loopback or ip.is_multicast:
                    continue
                if is_cloudflare_v6(str(ip)):
                    return str(ip)
    except Exception:
        pass
    return None


WARP_LEAK_FILE = LANE_DIR / "warp_leak.json"
# opencode.ai first: it's the exact host whose free limit we're dealing with.
_TRACE_ENDPOINTS = (
    "https://opencode.ai/cdn-cgi/trace",
    "https://cloudflare.com/cdn-cgi/trace",
    "https://1.1.1.1/cdn-cgi/trace",
)


def _parse_trace(text: str) -> dict:
    out: dict = {}
    for line in (text or "").splitlines():
        key, sep, val = line.partition("=")
        if sep and key in ("ip", "warp", "colo"):
            out[key] = val.strip()
    return out


def trace_warp_path(timeout: float = 6.0) -> dict:
    """Ask Cloudflare what it sees for traffic sent the way OpenCode's traffic goes in WARP mode.

    Returns {"ip", "warp", "colo", "path"}; "warp" is "on"/"plus" when it really went through WARP and
    "off" when it went out with the user's own IP. Empty dict when nothing answered.

    Why this exists: WARP's local proxy (port 40000) can keep saying "Connected" while it quietly sends
    traffic outside the tunnel, with the user's real IP. warp-cli status can't see that; only the trace can.
    (Note 2026-11-16: an earlier version of this check passed --noproxy "*" with -x, which disables the
    proxy, so it reported a "leak" that was really the direct path. Fixed in 3.3.4.)
    """
    curl = shutil.which("curl.exe") or shutil.which("curl")
    if not curl:
        return {}
    isolated = current_warp_scope() == "isolated"
    # Careful: curl's --noproxy "*" switches -x off too. Use it only for the direct (system) path, never
    # together with -x, or the check measures the user's own connection instead of WARP.
    via = ["-x", f"socks5h://127.0.0.1:{WARP_PROXY_PORT}"] if isolated else ["--noproxy", "*"]
    for ep in _TRACE_ENDPOINTS:
        try:
            res = run_hidden(
                [curl, *via, "-s", "-m", str(max(2, int(timeout))), ep],
                timeout=timeout + 2.0,
            )
        except Exception:
            continue
        info = _parse_trace(res.stdout)
        if info.get("ip"):
            info["path"] = "warp-proxy" if isolated else "system"
            return info
    return {}


def record_warp_path(info: dict) -> None:
    """Remember the last WARP path check (the proxy and the health panel read it)."""
    try:
        WARP_LEAK_FILE.write_text(
            json.dumps({
                "checked": time.time(),
                "warp": info.get("warp", ""),
                "leak": info.get("warp") == "off",
            }),
            encoding="utf-8",
        )
    except Exception:
        pass


def warp_path_leaking(max_age: float = 120.0) -> bool:
    """True when the last check (no older than max_age) saw WARP sending traffic out with the real IP."""
    try:
        data = json.loads(WARP_LEAK_FILE.read_text(encoding="utf-8"))
        return bool(data.get("leak")) and time.time() - float(data.get("checked", 0)) <= max_age
    except Exception:
        return False


EGRESS_EPOCH_FILE = LANE_DIR / "egress_epoch"


def bump_egress_epoch() -> None:
    """Tell the proxy that the exit IP just changed.

    OpenCode keeps its connection to opencode.ai open for minutes. Without this, the 'continue' sent after a
    new IP goes out through that old connection, on the old (used-up) IP, and hits the limit again at once.
    The proxy watches this file and closes OpenCode's open tunnels when it changes.
    """
    try:
        EGRESS_EPOCH_FILE.write_text(str(time.time()), encoding="utf-8")
    except Exception:
        pass


def next_free_reset(now: float | None = None) -> float:
    """When a used-up address is worth trying again.

    OpenCode's free-message counters are daily and reset between 00:00 and 01:00 UTC, each IP at its own
    minute (measured from the 429 retryAfterMs values, Nov 2026). So a used-up address stays used up until
    a bit after 01:00 UTC.
    """
    now = time.time() if now is None else now
    return (int(now // 86400) + 1) * 86400 + 3900


def trace_via_socks(host: str, port: int, timeout: float = 10.0) -> dict:
    """Cloudflare trace through a SOCKS5 proxy (used for the Tor exit). {"ip", "warp", "colo"} or {}."""
    curl = shutil.which("curl.exe") or shutil.which("curl")
    if not curl:
        return {}
    for ep in _TRACE_ENDPOINTS[:2]:
        try:
            res = run_hidden(
                [curl, "-x", f"socks5h://{host}:{port}", "-s", "-m", str(max(3, int(timeout))), ep],
                timeout=timeout + 2.0,
            )
        except Exception:
            continue
        info = _parse_trace(res.stdout)
        if info.get("ip"):
            return info
    return {}


def get_egress_v6(timeout: float = 6.0) -> str:
    """The IP OpenCode's traffic leaves with (IPv6 preferred; an IPv4 WARP exit is accepted).

    In WARP mode it only accepts an answer Cloudflare marks as warp=on. It never falls back to a plain
    'curl -6' / direct check: that measures the user's own connection, so a rotation would "succeed" on
    the user's real (already limited) IP and the limit would come straight back.
    """
    mode = "warp"
    try:
        from proxy_chain import get_egress_config
        mode = get_egress_config().get("mode", "warp")
    except Exception:
        pass
    if mode in ("warp", "clean"):
        info = trace_warp_path(timeout=timeout)
        if info:
            record_warp_path(info)
        if info.get("warp") in ("on", "plus"):
            return info.get("ip", "")
        return ""
    if mode == "custom":
        from proxy_chain import custom_proxy_exit_ip
        return custom_proxy_exit_ip(timeout)
    if mode == "vpn":
        # A VPN app (Norton, Proton VPN, ...): ask through its own adapter, never the plain connection.
        try:
            from proxy_chain import get_egress_config
            from vpn_detect import vpn_exit_ip
            return vpn_exit_ip(str(get_egress_config().get("vpn_id") or ""), timeout=timeout)
        except Exception:
            return ""
    return _get_egress_v6_other(timeout)


def _get_egress_v6_other(timeout: float = 6.0) -> str:
    """Egress check for the non-WARP modes (Tor / clean endpoint / custom): the old behaviour."""
    curl = shutil.which("curl.exe") or shutil.which("curl")
    endpoints = (
        "https://cloudflare.com/cdn-cgi/trace",
        "https://[2606:4700:4700::1111]/cdn-cgi/trace",
        "https://api64.ipify.org",
        "https://1.1.1.1/cdn-cgi/trace",
    )
    # Some WARP setups only give an IPv4 exit. Keep the first IPv4 seen and return it when no IPv6
    # shows up, instead of "" (which left the UI on "Checking IP" forever and made every rotation "fail").
    v4_seen: list[str] = []

    scope = current_warp_scope()
    mode = "warp"
    try:
        from proxy_chain import get_egress_config
        mode = get_egress_config().get("mode", "warp")
    except Exception:
        pass

    def _extract_ip(text: str) -> str:
        cand = text.strip()
        if "ip=" in text:
            cand = ""
            for line in text.splitlines():
                if line.startswith("ip="):
                    cand = line.split("=", 1)[1].strip()
                    break
        if not cand:
            return ""
        try:
            ip = ipaddress.ip_address(cand)
        except ValueError:
            return ""
        if ip.version == 6:
            return cand
        if not v4_seen:
            v4_seen.append(cand)
        return ""

    if curl:
        # 1. Isolated WARP scope: probe via SOCKS5 proxy port 40000
        if mode == "warp" and scope == "isolated":
            for ep in endpoints:
                try:
                    res = run_hidden(
                        [curl, "-x", "socks5h://127.0.0.1:40000", "-s", "-m", str(int(timeout)), ep],
                        timeout=timeout + 1.0,
                    )
                    cand = _extract_ip(res.stdout.strip())
                    if cand:
                        return cand
                except Exception:
                    pass

        # 2. Tor mode: probe via Tor SOCKS5
        elif mode == "tor":
            for p in (9050, 9150):
                for ep in endpoints:
                    try:
                        res = run_hidden(
                            [curl, "-x", f"socks5h://127.0.0.1:{p}", "-s", "-m", str(int(timeout)), ep],
                            timeout=timeout + 1.0,
                        )
                        cand = _extract_ip(res.stdout.strip())
                        if cand:
                            return cand
                    except Exception:
                        pass

        # 3. TUN scope or fallback: probe native IPv6 (-6)
        for ep in endpoints:
            try:
                res = run_hidden(
                    [curl, "-6", "-s", "-m", str(int(timeout)), ep],
                    timeout=timeout + 1.0,
                )
                cand = _extract_ip(res.stdout.strip())
                if cand:
                    return cand
            except Exception:
                pass

    # Direct urllib fallback (for TUN mode)
    if scope != "isolated":
        for ep in endpoints:
            try:
                req = urllib.request.Request(ep, headers={"User-Agent": "curl/8.0"})
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    text = resp.read().decode("utf-8", errors="replace").strip()
                    cand = _extract_ip(text)
                    if cand:
                        return cand
            except Exception:
                pass
    return v4_seen[0] if v4_seen else ""


def normalize_v6_64(addr: str) -> str:
    """The block the free limit is tracked by: an IPv6 address's /64 prefix, or an IPv4 address itself."""
    clean = (addr or "").strip().split("%", 1)[0]
    if not clean:
        return ""
    if ":" not in clean:
        try:
            return str(ipaddress.IPv4Address(clean))
        except ValueError:
            return ""
    try:
        net = ipaddress.IPv6Network(f"{clean}/64", strict=False)
        return str(net.network_address)
    except ValueError:
        return ""


def is_keeper_paused() -> bool:
    """Check if zen-guard or zen-hop currently holds a valid pause lock."""
    if not PAUSE_FILE.is_file():
        return False
    try:
        data = json.loads(PAUSE_FILE.read_text(encoding="utf-8"))
        until = float(data.get("until", 0))
        if time.time() < until:
            return True
        PAUSE_FILE.unlink(missing_ok=True)
    except Exception:
        pass
    return False


@contextlib.contextmanager
def keeper_pause_ctx(reason: str, seconds: int = 180) -> Iterator[None]:
    """Temporarily pause warp-keeper ticks while rotating WARP registration."""
    ensure_dirs()
    payload = {"until": time.time() + seconds, "reason": reason, "pid": os.getpid()}
    try:
        PAUSE_FILE.write_text(json.dumps(payload), encoding="utf-8")
    except Exception:
        pass
    try:
        yield
    finally:
        try:
            PAUSE_FILE.unlink(missing_ok=True)
        except Exception:
            pass


RUN_DIR = DEST_DIR / "run"
_HELD_LOCKS: dict[str, int] = {}


def _lock_path(name: str) -> Path:
    return RUN_DIR / f"{name}.lock"


def acquire_mutex(name: str) -> int | None:
    """Acquire a named Windows mutex; returns handle if newly owned, else None.
    On Linux: an exclusive flock on ~/.local/share/openhop/run/<name>.lock, held until the process exits."""
    if not IS_WINDOWS:
        import fcntl
        RUN_DIR.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(_lock_path(name)), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            return None
        os.ftruncate(fd, 0)
        os.write(fd, str(os.getpid()).encode())
        _HELD_LOCKS[name] = fd
        return fd
    kernel32 = ctypes.windll.kernel32
    kernel32.CreateMutexW.restype = ctypes.c_void_p
    handle = kernel32.CreateMutexW(None, False, f"Local\\{name}")
    if not handle:
        return None
    err = kernel32.GetLastError()
    ERROR_ALREADY_EXISTS = 183
    if err == ERROR_ALREADY_EXISTS:
        kernel32.CloseHandle(ctypes.c_void_p(handle))
        return None
    return int(handle)


def is_mutex_held(name: str) -> bool:
    """True while some process holds the named mutex (i.e. that worker is running)."""
    if not IS_WINDOWS:
        if name in _HELD_LOCKS:
            return True
        import fcntl
        p = _lock_path(name)
        if not p.is_file():
            return False
        try:
            fd = os.open(str(p), os.O_RDONLY)
        except OSError:
            return False
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
            return False
        except OSError:
            return True
        finally:
            os.close(fd)
    kernel32 = ctypes.windll.kernel32
    kernel32.OpenMutexW.restype = ctypes.c_void_p
    handle = kernel32.OpenMutexW(0x00100000, False, f"Local\\{name}")
    if handle:
        kernel32.CloseHandle(ctypes.c_void_p(handle))
        return True
    return False


def is_admin() -> bool:
    """Return True if the current process has Administrator privileges."""
    if not IS_WINDOWS:
        return os.geteuid() == 0
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def append_log(path: Path, message: str, max_bytes: int = 1_048_576) -> None:
    """Append timestamped log line with simple single-backup rotation."""
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if path.is_file() and path.stat().st_size > max_bytes:
            bak = path.with_suffix(path.suffix + ".1")
            if bak.is_file():
                bak.unlink()
            path.rename(bak)
    except Exception:
        pass
    stamp = time.strftime("%m-%d %H:%M:%S")
    try:
        with path.open("a", encoding="utf-8") as fh:
            fh.write(f"{stamp} {message}\n")
    except Exception:
        pass


def fetch_opencode_aaaa_pool() -> list[str]:
    """Gather live IPv6 addresses for opencode.ai via DoH, system DNS, and fallback."""
    pool: set[str] = set()

    for doh_url in (
        "https://1.1.1.1/dns-query?name=opencode.ai&type=AAAA",
        "https://1.0.0.1/dns-query?name=opencode.ai&type=AAAA",
        "https://dns.google/resolve?name=opencode.ai&type=AAAA",
    ):
        try:
            req = urllib.request.Request(doh_url, headers={"Accept": "application/dns-json"})
            with urllib.request.urlopen(req, timeout=3.5) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            for ans in data.get("Answer", []):
                if ans.get("type") == 28:
                    ip = str(ans.get("data", "")).strip()
                    ipaddress.IPv6Address(ip)
                    pool.add(ip)
        except Exception:
            pass

    import socket

    for host in ("opencode.ai", "api.opencode.ai"):
        try:
            for info in socket.getaddrinfo(host, 443, socket.AF_INET6, socket.SOCK_STREAM):
                ip = info[4][0].split("%", 1)[0]
                ipaddress.IPv6Address(ip)
                pool.add(ip)
        except Exception:
            pass

    pool.update(_FALLBACK_OPENCODE_AAAA)
    return sorted(pool)


def hop_once(warp_bin: str, max_reg_tries: int = 3) -> str:
    """Perform one WARP rotation and return the new external IPv6 ('' when it failed)."""
    new_ip = _hop_once_inner(warp_bin, max_reg_tries)
    if new_ip:
        bump_egress_epoch()
    return new_ip


def _hop_once_inner(warp_bin: str, max_reg_tries: int = 3) -> str:
    # 1. Gentle non-destructive rotation first: rotate cryptographic keys & reset endpoint.
    # This forces Cloudflare Anycast to negotiate a new peer session WITHOUT wiping the account/device registration!
    run_warp(["tunnel", "rotate-keys"], warp_bin=warp_bin)
    run_warp(["tunnel", "endpoint", "reset"], warp_bin=warp_bin)
    run_warp(["disconnect"], warp_bin=warp_bin)
    time.sleep(1.0)
    run_warp(["connect"], warp_bin=warp_bin)

    leaks = 0
    for _ in range(8):
        time.sleep(1.5)
        connected, _, _ = warp_status(warp_bin)
        if connected:
            v6 = get_egress_v6(timeout=5.0)
            if v6:
                return v6
            if warp_path_leaking(max_age=30):
                # "Connected", but traffic leaves with the real IP. Waiting won't fix it: reconnect.
                leaks += 1
                if leaks in (2, 5):
                    run_warp(["disconnect"], warp_bin=warp_bin)
                    time.sleep(1.0)
                    run_warp(["connect"], warp_bin=warp_bin)
                continue
            local_v6 = get_warp_local_v6()
            if local_v6 and is_cloudflare_v6(local_v6):
                return local_v6

    # 2. Only if the client is not connected AND registration is explicitly missing:
    connected, _, raw_status = warp_status(warp_bin)
    raw_lower = (raw_status or "").lower()
    if not connected and ("registration missing" in raw_lower or "not registered" in raw_lower):
        registered = False
        for attempt in range(max_reg_tries):
            rc, _ = run_warp(["registration", "new"], warp_bin=warp_bin)
            if rc == 0:
                registered = True
                break
            time.sleep(4)
        if not registered:
            return ""

    apply_warp_mode(current_warp_scope(), warp_bin=warp_bin)
    run_warp(["connect"], warp_bin=warp_bin)

    # MASQUE in proxy mode can sit in "Connecting" (e.g. "Validating SOCKS proxy configuration") for a while.
    # Giving up then made the next try rotate the keys again and start the handshake over, so the
    # reports showed "tunnel repair failed" several times in a row. Wait longer while it's still connecting.
    started = time.time()
    while True:
        time.sleep(2)
        connected, _, raw = warp_status(warp_bin)
        if connected:
            v6 = get_egress_v6(timeout=5.0)
            if v6:
                return v6
            local_v6 = get_warp_local_v6()
            if local_v6 and is_cloudflare_v6(local_v6):
                return local_v6
        waited = time.time() - started
        still_connecting = "connecting" in (raw or "").lower()
        if waited >= 45 or (waited >= 16 and not still_connecting):
            return ""


# ---------------------------------------------------------------------------
# Language: one setting for the whole app (app_settings.json "language": auto | en | es).
# "auto" = Spanish when Windows is in Spanish (any es-*), English otherwise.
# ---------------------------------------------------------------------------
LANGUAGES = ("auto", "en", "es")
_LANG_CACHE: dict = {"mtime": -1.0, "value": "auto"}


def system_is_spanish() -> bool:
    """True when the Windows display language (LANG/LC_* on Linux) is Spanish."""
    if IS_WINDOWS:
        try:
            return (ctypes.windll.kernel32.GetUserDefaultUILanguage() & 0x3FF) == 0x0A
        except Exception:
            return False
    for var in ("LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"):
        val = os.environ.get(var, "")
        if val:
            return val.lower().startswith("es")
    return False


def language_setting() -> str:
    """What the user picked: auto | en | es. Re-read whenever app_settings.json changes."""
    path = DEST_DIR / "app_settings.json"
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    if mtime != _LANG_CACHE["mtime"]:
        value = "auto"
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and raw.get("language") in LANGUAGES:
                value = raw["language"]
        except Exception:
            pass
        _LANG_CACHE.update(mtime=mtime, value=value)
    return _LANG_CACHE["value"]


def forget_language() -> None:
    """Read app_settings.json again on the next call (after this process saved a new language)."""
    _LANG_CACHE["mtime"] = -1.0


def ui_lang() -> str:
    """The language openhop shows right now: "es" or "en"."""
    pick = language_setting()
    if pick in ("en", "es"):
        return pick
    return "es" if system_is_spanish() else "en"


def L(en: str, es: str) -> str:
    """Pick the text for the current language (user-visible messages only; logs stay in English)."""
    return es if ui_lang() == "es" else en
