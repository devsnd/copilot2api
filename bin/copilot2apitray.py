#!/usr/bin/env python3
"""System tray supervisor for copilot2api: starts and stops bin/copilot2api.js.

Run with: uv run bin/copilot2apitray.py
"""

import json
import os
import shutil
import signal
import sys
from pathlib import Path

from PyQt6.QtCore import QProcess, QRect, Qt, QTimer
from PyQt6.QtGui import QAction, QColor, QFont, QIcon, QPainter, QPixmap
from PyQt6.QtWidgets import QApplication, QMenu, QSystemTrayIcon

APP_ID = "copilot2apitray"
SCRIPT = Path(__file__).resolve()
SERVER_JS = SCRIPT.parent / "copilot2api.js"
REPO = SCRIPT.parent.parent
STOP_TIMEOUT_MS = 5000


def xdg_dir(var, fallback):
    return Path(os.environ.get(var) or Path.home() / fallback)


def config_path():
    return xdg_dir("XDG_CONFIG_HOME", ".config") / "copilot2api" / "tray.json"


def desktop_path():
    return (
        xdg_dir("XDG_DATA_HOME", ".local/share") / "applications" / f"{APP_ID}.desktop"
    )


def load_config():
    path = config_path()
    try:
        cfg = json.loads(path.read_text())
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as err:
        print(f"{APP_ID}: ignoring unreadable {path}: {err}", file=sys.stderr)
        return {}
    return cfg if isinstance(cfg, dict) else {}


def save_config(cfg):
    path = config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg, indent=2) + "\n")
    tmp.replace(path)


def desktop_quote(arg):
    # Desktop Entry spec: escape " ` $ \ inside a quoted arg, then the key-file
    # string escape doubles every backslash; a literal % must be %%.
    quoted = "".join("\\" + c if c in '"`$\\' else c for c in arg)
    return '"' + quoted.replace("\\", "\\\\").replace("%", "%%") + '"'


def write_desktop_file():
    """Write the app-menu entry once; later runs leave the user's copy alone."""
    path = desktop_path()
    if path.exists():
        return
    # `uv run` exports its own path as UV; desktop sessions often lack ~/.local/bin on PATH.
    uv = os.environ.get("UV") or shutil.which("uv") or "uv"
    exec_line = " ".join(
        map(desktop_quote, [uv, "run", "--project", str(REPO), str(SCRIPT)])
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=copilot2api tray\n"
        "Comment=Start and stop the copilot2api server from the system tray\n"
        f"Exec={exec_line}\n"
        "Icon=network-server\n"
        "Terminal=false\n"
        "Categories=Development;\n"
    )


def make_icon(running):
    pm = QPixmap(64, 64)
    pm.fill(Qt.GlobalColor.transparent)
    p = QPainter(pm)
    p.setRenderHint(QPainter.RenderHint.Antialiasing)
    p.setPen(Qt.PenStyle.NoPen)
    p.setBrush(QColor("#2e7d32" if running else "#555555"))
    p.drawRoundedRect(0, 0, 64, 64, 10, 10)
    font = QFont()
    font.setBold(True)
    font.setPixelSize(26)
    p.setFont(font)
    p.setPen(QColor("white"))
    p.drawText(QRect(0, 2, 64, 30), Qt.AlignmentFlag.AlignCenter, "CO2")
    p.drawText(QRect(0, 32, 64, 30), Qt.AlignmentFlag.AlignCenter, "API")
    p.end()
    return QIcon(pm)


class Tray(QSystemTrayIcon):
    def __init__(self):
        super().__init__()
        self.cfg = load_config()
        # nvm/volta node is only on PATH in interactive shells, so remember the
        # path found at the first terminal launch for later desktop launches.
        if not self.cfg.get("node") and (node := shutil.which("node")):
            self.update_config(node=node)
        self.stopping = False

        self.proc = QProcess(self)
        self.proc.setProcessChannelMode(QProcess.ProcessChannelMode.ForwardedChannels)
        self.proc.setWorkingDirectory(str(REPO))
        self.proc.stateChanged.connect(self.refresh)
        self.proc.finished.connect(self.on_finished)
        self.proc.errorOccurred.connect(self.on_error)

        self.menu = QMenu()
        self.start_action = self.add_action("Start", self.start)
        self.stop_action = self.add_action("Stop", self.stop)
        self.menu.addSeparator()
        self.launch_action = self.add_action(
            "Start server on launch", self.on_launch_toggled
        )
        self.launch_action.setCheckable(True)
        self.launch_action.setChecked(self.cfg.get("start_on_launch", True))
        self.menu.addSeparator()
        self.add_action("Shut down and quit", self.shutdown_and_quit)
        self.setContextMenu(self.menu)

        self.refresh()
        self.show()
        if self.launch_action.isChecked():
            self.start()

    def add_action(self, text, slot):
        action = QAction(text, self.menu)
        action.triggered.connect(slot)
        self.menu.addAction(action)
        return action

    def update_config(self, **changes):
        self.cfg.update(changes)
        try:
            save_config(self.cfg)
        except OSError as err:
            self.showMessage(
                "copilot2api",
                f"Could not save {config_path()}: {err}",
                QSystemTrayIcon.MessageIcon.Warning,
            )

    def running(self):
        return self.proc.state() != QProcess.ProcessState.NotRunning

    def refresh(self, *_):
        running = self.running()
        self.start_action.setEnabled(not running)
        self.stop_action.setEnabled(running)
        self.setIcon(make_icon(running))
        self.setToolTip(f"copilot2api: {'running' if running else 'stopped'}")

    def start(self):
        if self.running():
            return
        self.stopping = False
        self.proc.start(self.cfg.get("node") or "node", [str(SERVER_JS)])

    def stop(self):
        if not self.running():
            return
        self.stopping = True
        self.proc.terminate()  # SIGTERM: copilot2api.js closes the server and adapter
        if not self.proc.waitForFinished(STOP_TIMEOUT_MS):
            self.proc.kill()
            self.proc.waitForFinished()

    def on_finished(self, code, status):
        if not self.stopping:
            self.showMessage(
                "copilot2api",
                f"Server exited unexpectedly (exit code {code}).",
                QSystemTrayIcon.MessageIcon.Warning,
            )
        self.stopping = False

    def on_error(self, error):
        if error == QProcess.ProcessError.FailedToStart:
            self.showMessage(
                "copilot2api",
                f"Could not start node: {self.proc.errorString()}. "
                f'Set "node" in {config_path()}.',
                QSystemTrayIcon.MessageIcon.Critical,
            )

    def on_launch_toggled(self, checked):
        self.update_config(start_on_launch=checked)

    def shutdown_and_quit(self):
        self.stop()
        QApplication.quit()


def main():
    app = QApplication(sys.argv)
    app.setApplicationName(APP_ID)
    app.setQuitOnLastWindowClosed(False)
    # Quit cleanly (stopping the server) on Ctrl+C / SIGTERM; the timer lets
    # Python run its signal handlers while Qt's event loop is in control.
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: QApplication.quit())
    timer = QTimer()
    timer.timeout.connect(lambda: None)
    timer.start(500)

    if not QSystemTrayIcon.isSystemTrayAvailable():
        sys.exit(f"{APP_ID}: no system tray available")
    try:
        write_desktop_file()
    except OSError as err:
        print(f"{APP_ID}: could not write {desktop_path()}: {err}", file=sys.stderr)

    tray = Tray()
    app.aboutToQuit.connect(tray.stop)
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
