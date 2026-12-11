"""Run with: uv run python -m unittest test/copilot2apitray_test.py"""

import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent.parent / "bin" / "copilot2apitray.py"
spec = importlib.util.spec_from_file_location("copilot2apitray", SCRIPT)
tray = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tray)


class TrayFilesTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        env = {
            "XDG_CONFIG_HOME": str(self.tmp / "cfg"),
            "XDG_DATA_HOME": str(self.tmp / "data"),
        }
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_config_round_trip_keeps_other_keys(self):
        self.assertEqual(tray.load_config(), {})
        tray.save_config({"start_on_launch": False, "node": "/x/node"})
        path = self.tmp / "cfg" / "copilot2api" / "tray.json"
        self.assertEqual(
            json.loads(path.read_text()), {"start_on_launch": False, "node": "/x/node"}
        )
        self.assertEqual(tray.load_config()["start_on_launch"], False)

    def test_corrupt_config_falls_back_to_defaults(self):
        path = tray.config_path()
        path.parent.mkdir(parents=True)
        path.write_text("[1, 2")
        self.assertEqual(tray.load_config(), {})

    def test_desktop_file_written_once(self):
        tray.write_desktop_file()
        path = self.tmp / "data" / "applications" / "copilot2apitray.desktop"
        text = path.read_text()
        self.assertIn(f'"{tray.SCRIPT}"', text)
        path.write_text("user edited")
        tray.write_desktop_file()
        self.assertEqual(path.read_text(), "user edited")

    def test_desktop_quote(self):
        self.assertEqual(tray.desktop_quote("/a b/50%"), '"/a b/50%%"')
        # Quote-level escape \" then the key-file escape doubles the backslash: \\"
        self.assertEqual(tray.desktop_quote('a"$\\'), '"a\\\\"\\\\$\\\\\\\\"')


if __name__ == "__main__":
    unittest.main()
