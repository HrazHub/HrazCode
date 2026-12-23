"""Run the post-update checks without starting openhop or touching its installed files."""
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

with tempfile.TemporaryDirectory(prefix="openhop-post-update-") as test_dir:
    with (patch.dict(os.environ, {"LOCALAPPDATA": test_dir, "XDG_DATA_HOME": test_dir}),
          patch.object(sys, "argv", [sys.argv[0], "--doctor"])):
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
        import openhop_app as app
        import updater


class PostUpdateChecks(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        root = Path(tmp)
        self.api = object.__new__(app.AvatarControlApi)
        self.api._tray = None
        self.api._post_update_lock = threading.Lock()
        stamp = root / "worker_version.txt"
        stamp.write_text("new-workers", encoding="utf-8")
        self.enterContext(patch.multiple(app, DEST_DIR=root, _STAMP_FILE=stamp,
                                         _bundle_fingerprint=lambda: "new-workers",
                                         _settings_intact=lambda: (True, "Settings load"),
                                         _is_mutex_held=lambda name: True))
        self.enterContext(patch.multiple(updater, UPDATE_DIR=root, LAST_CHECK=root / "last_check.json",
                                         ORIGINAL_CHECK=root / "last_update_check.json",
                                         JUST_UPDATED=root / "just_updated.json", frozen=lambda: True,
                                         own_sha=lambda: "expected"))

    def mark_update(self):
        updater.JUST_UPDATED.write_text(json.dumps({
            "from": "4.0.2", "to": app.VERSION, "at": int(app.time.time()), "sha256": "expected",
        }), encoding="utf-8")

    def test_startup_retries_actual_connection(self):
        self.mark_update()
        with (patch.object(app, "_port_open", side_effect=[False, True, True]),
              patch.object(app, "_probe_http", side_effect=[(False, "upstream"), (True, "ok")]) as probe,
              patch.object(app.time, "sleep")):
            report = self.api.run_post_update_checks(notify=True)
        self.assertTrue(report["ok"])
        self.assertEqual(report["total"], 8)
        self.assertEqual(updater.post_update_report(original=True), report)
        self.assertEqual(probe.call_count, 2)
        probe.assert_called_with(app.PROBE_URL, f"http://127.0.0.1:{app.SERVICE_PROXY_PORT}")

    def test_manual_checks_keep_original_and_verify_file_again(self):
        self.mark_update()
        with patch.object(app, "_port_open", return_value=False):
            original = self.api.run_post_update_checks()
        self.assertFalse(original["ok"])
        with (patch.object(app, "_port_open", return_value=True),
              patch.object(app, "_probe_http", return_value=(True, "ok")),
              patch.object(updater, "own_sha", return_value="different")):
            manual = self.api.run_post_update_checks()
        self.assertEqual([c["key"] for c in manual["checks"] if not c["ok"]], ["file"])
        self.assertEqual(manual["total"], 8)
        self.assertEqual(updater.post_update_report(original=True), original)
        self.assertEqual(updater.post_update_report(), manual)

    def test_open_port_does_not_pass_connection(self):
        with (patch.object(app, "_port_open", return_value=True),
              patch.object(app, "_probe_http", return_value=(False, "timeout"))):
            result = self.api.run_update_checks()
        self.assertFalse(result["ok"])
        self.assertEqual([c["key"] for c in result["report"]["checks"] if not c["ok"]], ["connection"])
        self.assertIn("opencode.ai", result["message"])

    def test_inherited_bundle_home_detection(self):
        own_home = Path(tempfile.gettempdir()) / "_MEI4321999"
        stale_home = Path(tempfile.gettempdir()) / "_MEI987654"
        with patch.object(app.sys, "frozen", True, create=True), \
                patch.object(app.os, "getppid", return_value=4321), \
                patch.dict(app.os.environ, {"_PYI_APPLICATION_HOME_DIR": str(own_home)}):
            self.assertEqual(app._inherited_bundle_home(), "")
        with patch.object(app.sys, "frozen", True, create=True), \
                patch.object(app.os, "getppid", return_value=4321), \
                patch.dict(app.os.environ, {"_PYI_APPLICATION_HOME_DIR": str(stale_home)}):
            self.assertEqual(app._inherited_bundle_home(), str(stale_home))
        with patch.object(app.sys, "frozen", False, create=True), \
                patch.dict(app.os.environ, {"_PYI_APPLICATION_HOME_DIR": str(stale_home)}):
            self.assertEqual(app._inherited_bundle_home(), "")
        with patch.dict(app.os.environ, {}, clear=True):
            self.assertEqual(app._inherited_bundle_home(), "")

    def test_start_clean_copy_spawns_detached_without_pyi_env(self):
        env = {"_PYI_ARCHIVE_FILE": "x", "_PYI_APPLICATION_HOME_DIR": "y", "_PYI_PARENT_PROCESS_LEVEL": "1",
               "_PYI_SPLASH_IPC": "0", "_MEIPASS2": "y", "KEEP_ME": "1"}
        with patch.dict(app.os.environ, env), patch.object(app.subprocess, "Popen") as popen:
            rc = app._start_clean_copy()
        passed = popen.call_args.kwargs.get("env", {}) if popen.call_count == 1 else {}
        flags = popen.call_args.kwargs.get("creationflags", 0) if popen.call_count == 1 else 0
        self.assertEqual(rc, 0)
        self.assertEqual(popen.call_count, 1)
        self.assertEqual(popen.call_args.args[0][1:], app.sys.argv[1:])
        self.assertEqual(flags, 0x208)
        self.assertEqual(passed.get("PYINSTALLER_RESET_ENVIRONMENT"), "1")
        self.assertFalse(any(k.startswith("_PYI_") or k == "_MEIPASS2" for k in passed))
        self.assertEqual(passed.get("KEEP_ME"), "1")
        with patch.object(app.subprocess, "Popen", side_effect=OSError("no")):
            self.assertEqual(app._start_clean_copy(), -1)


if __name__ == "__main__":
    unittest.main()
