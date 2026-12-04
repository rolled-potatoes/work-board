"""Show the folder panel on the Mac that owns the board paths."""
import json
from pathlib import Path
import subprocess
import sys

from .db import BoardError, require


PANEL = r"""
ObjC.import("AppKit");
function run(argv) {
    const app = $.NSApplication.sharedApplication;
    app.setActivationPolicy($.NSApplicationActivationPolicyRegular);
    app.finishLaunching;
    const panel = $.NSOpenPanel.openPanel;
    panel.canChooseDirectories = true;
    panel.canChooseFiles = false;
    panel.allowsMultipleSelection = argv[0] === "work";
    panel.title = argv[0] === "work" ? "작업 폴더 추가" : "프로젝트 폴더 선택";
    panel.prompt = "선택";
    if (argv[1]) panel.directoryURL = $.NSURL.fileURLWithPath(argv[1]);
    app.activateIgnoringOtherApps(true);
    if (Number(panel.runModal) !== Number($.NSModalResponseOK)) return "[]";
    const paths = [];
    for (let i = 0; i < panel.URLs.count; i++) {
        paths.push(ObjC.unwrap(panel.URLs.objectAtIndex(i).path));
    }
    return JSON.stringify(paths);
}
"""


def pick(kind, path=""):
    require(kind in ("project", "work"), "폴더 용도를 확인하세요.", "invalid")
    if sys.platform != "darwin":
        raise BoardError("기본 폴더 선택 창은 macOS 호스트에서 사용할 수 있습니다.")
    initial = Path(path)
    start = str(initial) if initial.is_absolute() and initial.is_dir() else ""
    result = subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", "-e", PANEL, kind, start],
                            capture_output=True, text=True)
    if result.returncode:
        raise BoardError("Mac에서 폴더 선택 창을 열 수 없습니다. 로그인한 데스크톱을 확인하세요.")
    return [str(Path(path).resolve()) for path in json.loads(result.stdout)]
