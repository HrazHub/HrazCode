"""Zen Lane for Windows: launches opencode through an ephemeral WARP IPv6-pinned proxy."""

from __future__ import annotations

import collections
import ctypes
import os
import queue
import secrets
import signal
import socket
import subprocess
import sys
import threading
import time

from ouc_common import (
    _native_desktop_exe,
    cli_lane_env,
    ensure_cli_mcp_config,
    find_opencode_cli,
    find_opencode_desktop,
    find_warp_cli,
    get_warp_local_v6,
    register_lane_server,
    run_warp,
    unregister_lane_server,
)
from zen_proxy import start_proxy_server

_NO_STANDALONE_CMDS = {
    "service",
    "upgrade",
    "update",
    "uninstall",
    "debug",
    # `mcp list` queries the already-running service. A private standalone
    # server races MCP startup and wrongly reports "No MCP servers configured".
    "mcp",
}
_INFO_FLAGS = {"--help", "-h", "--version", "-v", "--completions"}
_SERVER_READY_TIMEOUT = 20.0
_SERVER_START_ATTEMPTS = 3
_CREATE_NO_WINDOW = 0x08000000


def _needs_tunnel(args: list[str]) -> bool:
    if any(a in _INFO_FLAGS or a.startswith("--completions=") for a in args):
        return False
    for a in args:
        if not a.startswith("-"):
            return a not in _NO_STANDALONE_CMDS
    return True


def _needs_private_server(args: list[str]) -> bool:
    """True when the CLI should run against HrazCode's own private server.

    OpenCode 2.6.x's `--standalone` spawns `serve --stdio --port 0`, whose child crashes
    with 0xC0000409 in a real console ("Standalone server exited before reporting
    readiness"). Starting `serve` ourselves on a loopback port and pointing the CLI at
    it with `--server` gives the same isolated, proxied server without that crash.
    """
    if any(
        a in ("--standalone", "--server") or a.startswith("--server=")
        for a in args
    ):
        return False
    return _needs_tunnel(args)


def _ensure_tunnel_up() -> bool:
    """Ensure upstream network lane (WARP, Tor, or Custom Proxy) is accessible."""
    try:
        from proxy_chain import get_egress_config
        cfg = get_egress_config()
        mode = cfg.get("mode", "warp")
        if mode in ("tor", "custom"):
            return True
        from ouc_common import current_warp_scope
        scope = current_warp_scope()
        if scope == "isolated":
            import socket
            try:
                with socket.create_connection(("127.0.0.1", 40000), timeout=0.5):
                    return True
            except OSError:
                pass
    except Exception:
        pass

    v6 = get_warp_local_v6()
    if v6:
        return True

    warp = find_warp_cli()
    if not warp:
        return True  # zen-proxy provides seamless dual-stack fallback

    from ouc_common import LANE_DIR
    is_strict = os.environ.get("OUC_STRICT_PROXY") == "1" or (LANE_DIR / "strict_proxy.flag").is_file()
    if not is_strict:
        return True  # zen-proxy auto-routes with resilient direct fallback

    return False


def _build_cmd(target: str, args: list[str]) -> list[str]:
    cmd = [target, *args]
    if target.lower().endswith((".cmd", ".bat")):
        cmd = [os.environ.get("COMSPEC", "cmd.exe"), "/c", *cmd]
    return cmd


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _win_kill_on_close_job(proc: subprocess.Popen) -> int | None:
    """Put the private server in a Job Object so Windows kills it if this process dies."""
    if sys.platform != "win32":
        return None
    try:
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.argtypes = (wintypes.LPVOID, wintypes.LPCWSTR)
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.SetInformationJobObject.argtypes = (
            wintypes.HANDLE,
            ctypes.c_int,
            wintypes.LPVOID,
            wintypes.DWORD,
        )
        kernel32.SetInformationJobObject.restype = wintypes.BOOL
        kernel32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
        kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
        kernel32.CloseHandle.restype = wintypes.BOOL

        class _IoCounters(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_ulonglong),
                ("WriteOperationCount", ctypes.c_ulonglong),
                ("OtherOperationCount", ctypes.c_ulonglong),
                ("ReadTransferCount", ctypes.c_ulonglong),
                ("WriteTransferCount", ctypes.c_ulonglong),
                ("OtherTransferCount", ctypes.c_ulonglong),
            ]

        class _BasicLimits(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_longlong),
                ("PerJobUserTimeLimit", ctypes.c_longlong),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class _ExtendedLimits(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", _BasicLimits),
                ("IoInfo", _IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            return None
        info = _ExtendedLimits()
        info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not kernel32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
            kernel32.CloseHandle(job)
            return None
        if not kernel32.AssignProcessToJobObject(job, int(proc._handle)):  # type: ignore[attr-defined]
            kernel32.CloseHandle(job)
            return None
        return int(job)
    except Exception:
        return None


def _close_win_job(job: int | None) -> None:
    if not job or sys.platform != "win32":
        return
    try:
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
        kernel32.CloseHandle.restype = wintypes.BOOL
        kernel32.CloseHandle(job)
    except Exception:
        pass


def _stop_server(proc: subprocess.Popen | None, job: int | None) -> None:
    if proc is not None:
        try:
            if proc.poll() is None:
                if sys.platform != "win32":
                    try:
                        os.killpg(proc.pid, signal.SIGTERM)
                    except Exception:
                        pass
                proc.terminate()
                try:
                    proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    try:
                        proc.wait(timeout=2.0)
                    except Exception:
                        pass
        except Exception:
            pass
        try:
            if proc.stdout is not None:
                proc.stdout.close()
        except Exception:
            pass
    _close_win_job(job)


def _start_private_server(
    target: str, env: dict[str, str], password: str
) -> tuple[subprocess.Popen, int | None, int]:
    """Start `opencode serve` on a free loopback port; raise RuntimeError with its output if it fails."""
    last_lines: list[str] = []
    exited = False
    for _attempt in range(_SERVER_START_ATTEMPTS):
        port = _free_port()
        srv_env = env.copy()
        srv_env["OPENCODE_PASSWORD"] = password
        popen_kwargs: dict = {}
        if sys.platform == "win32":
            popen_kwargs["creationflags"] = _CREATE_NO_WINDOW
        else:
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(
            _build_cmd(target, ["serve", "--port", str(port), "--hostname", "127.0.0.1"]),
            env=srv_env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            **popen_kwargs,
        )
        job = _win_kill_on_close_job(proc)
        tail: collections.deque[str] = collections.deque(maxlen=40)
        lines: queue.Queue[str | None] = queue.Queue()

        def _pump(proc: subprocess.Popen = proc, lines: queue.Queue = lines, tail: collections.deque = tail) -> None:
            try:
                for raw in iter(proc.stdout.readline, b""):
                    text = raw.decode("utf-8", "replace").rstrip("\r\n")
                    tail.append(text)
                    lines.put(text)
            except Exception:
                pass
            finally:
                lines.put(None)

        threading.Thread(target=_pump, daemon=True).start()
        deadline = time.monotonic() + _SERVER_READY_TIMEOUT
        ready = False
        exited = False
        try:
            while time.monotonic() < deadline:
                try:
                    line = lines.get(timeout=0.2)
                except queue.Empty:
                    if proc.poll() is not None:
                        exited = True
                        break
                    continue
                if line is None:
                    exited = True
                    break
                if "listening on" in line.lower():
                    for _ in range(10):
                        try:
                            with socket.create_connection(("127.0.0.1", port), timeout=1.0):
                                ready = True
                                break
                        except OSError:
                            time.sleep(0.1)
                    if ready:
                        break
        except BaseException:
            _stop_server(proc, job)
            raise
        if ready:
            return proc, job, port
        _stop_server(proc, job)
        last_lines = list(tail)
        if not exited:
            break  # timed out: don't repeat the long wait

    detail = "\n".join(f"  {line}" for line in last_lines[-8:] if line)
    if exited:
        message = "OpenCode's private server exited before reporting readiness."
    else:
        message = f"OpenCode's private server did not report readiness within {_SERVER_READY_TIMEOUT:.0f}s."
    if detail:
        message += "\n" + detail
    raise RuntimeError(message)


def _run_child(target: str, args: list[str], env: dict[str, str]) -> int:
    try:
        return subprocess.run(
            _build_cmd(target, args),
            env=env,
            stdin=sys.stdin,
            stdout=sys.stdout,
            stderr=sys.stderr,
        ).returncode
    except KeyboardInterrupt:
        return 130


def _run_with_private_server(target: str, args: list[str], env: dict[str, str]) -> int:
    password = secrets.token_urlsafe(32)
    try:
        server, job, port = _start_private_server(target, env, password)
    except KeyboardInterrupt:
        return 130
    except RuntimeError as exc:
        print(f"[zen-lane] {exc}", file=sys.stderr)
        return 1

    client_env = env.copy()
    client_env["OPENCODE_PASSWORD"] = password
    client_args = ["--server", f"http://127.0.0.1:{port}", *args]
    # Let auto-resume send 'continue' through this exact server, so the TUI connected to it shows
    # the continue and carries on live (the default CLI service would run it invisibly in parallel).
    try:
        try:
            lane_cwd = os.getcwd()
        except OSError:
            lane_cwd = ""
        register_lane_server(server.pid, port, password, lane_cwd)
        return _run_child(target, client_args, client_env)
    finally:
        unregister_lane_server(server.pid)
        _stop_server(server, job)


def _desktop_launch_args(target: str, args: list[str], proxy_url: str) -> list[str]:
    """Extra switches for launching OpenCode Desktop through the lane.

    Electron builds (up to 2.5.x) take Chromium's --proxy-server. The native app (2.6+) has no Chromium switches
    and does not need them: its engine takes the proxy from the HTTPS_PROXY/HTTP_PROXY environment it inherits.
    """
    if _native_desktop_exe(target):
        return list(args)
    return [f"--proxy-server={proxy_url}", *args]


def main() -> int:
    args = sys.argv[1:]

    desktop_mode = False
    if args and args[0] == "--ouc-desktop":
        desktop_mode = True
        args = args[1:]

    if desktop_mode:
        target = find_opencode_desktop()
        if not target:
            print("OpenCode Desktop app not found.", file=sys.stderr)
            return 1
    else:
        ensure_cli_mcp_config()
        target = find_opencode_cli()
        if not target:
            print(
                "opencode CLI binary not found — set OUC_REAL_BIN or reinstall OpenCode.",
                file=sys.stderr,
            )
            return 1

    from ouc_common import is_openhop_off
    # Always run OpenCode against the normal CLI profile/DB, even when this process inherited the
    # desktop app's engine environment (its integrated terminal sets XDG_*_HOME and OPENCODE_* markers).
    lane_env = cli_lane_env()
    if is_openhop_off():   # master switch off: plain OpenCode on the normal connection
        launch = [target, *args]
        if target.lower().endswith((".cmd", ".bat")):
            launch = [os.environ.get("COMSPEC", "cmd.exe"), "/c", *launch]
        return subprocess.run(launch, env=lane_env, stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr).returncode

    if not _needs_tunnel(args) and not desktop_mode:
        cmd = [target, *args]
        if target.lower().endswith((".cmd", ".bat")):
            cmd = [os.environ.get("COMSPEC", "cmd.exe"), "/c", *cmd]
        return subprocess.run(cmd, env=lane_env, stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr).returncode

    if not _ensure_tunnel_up():
        print(
            "[zen-lane] Network tunnel is not accessible (fail-closed strict mode is active).\n"
            "Disable Strict Mode or run: hrazcode-doctor",
            file=sys.stderr,
        )
        return 1

    srv, port, _edge = start_proxy_server(0)
    proxy_url = f"http://127.0.0.1:{port}"
    env = lane_env
    env["HTTPS_PROXY"] = proxy_url
    env["HTTP_PROXY"] = proxy_url
    env["https_proxy"] = proxy_url
    env["http_proxy"] = proxy_url
    env["NO_PROXY"] = "127.0.0.1,localhost,::1"
    env["no_proxy"] = "127.0.0.1,localhost,::1"

    launch_args = list(args)
    try:
        if desktop_mode:
            launch_args = _desktop_launch_args(target, launch_args, proxy_url)
            return _run_child(target, launch_args, env)
        if _needs_private_server(launch_args):
            return _run_with_private_server(target, launch_args, env)
        # Caller chose its own server or passed --standalone: run as-is with the lane proxy.
        return _run_child(target, launch_args, env)
    finally:
        srv.shutdown()
        srv.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
