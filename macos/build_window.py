"""Build a clean local bundle. Never sign a pre-existing directory in place."""
import ctypes
import fcntl
import hashlib
import os
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
APP = ROOT / "Story Theater.app"
RECEIPT = ROOT / ".story-window.sha256"
FILES = ("Contents/Info.plist", "Contents/MacOS/StoryTheater", "Contents/_CodeSignature/CodeResources")


def require(condition):
    if not condition:
        raise SystemExit("Unrecognized Story Theater build. Move it aside before rebuilding.")


def digest(app):
    expected = {app / name for name in FILES}
    layout = expected | {file.parent for file in expected}
    require(not app.is_symlink() and app.is_dir() and set(app.rglob("*")) == layout)
    for path in layout | {app}:
        info = path.lstat()
        require(info.st_uid == os.getuid() and not info.st_mode & 0o022)
        if path in expected:
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        else:
            require(stat.S_ISDIR(info.st_mode))
    subprocess.run(["/usr/bin/codesign", "--verify", "--strict", '-R=identifier "local.storytheater.window"', app],
                   check=True)
    return "".join(hashlib.sha256((app / name).read_bytes()).hexdigest() + "\n" for name in FILES)


def build(folder):
    prior = APP.exists() or APP.is_symlink()
    if RECEIPT.exists() or RECEIPT.is_symlink():
        info = RECEIPT.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and info.st_size == 65 * len(FILES) and not info.st_mode & 0o077)
    if prior:
        require(RECEIPT.is_file() and digest(APP) == RECEIPT.read_text())

    app = folder / APP.name
    binary = app / FILES[1]
    binary.parent.mkdir(parents=True)
    shutil.copyfile(ROOT / "Info.plist", app / FILES[0])
    subprocess.run(["/usr/bin/xcrun", "swiftc", "-target", "arm64-apple-macosx14.0", "-swift-version", "5",
                    "-parse-as-library", "-module-cache-path", folder / "modules",
                    "-o", binary, ROOT / "Window.swift"], check=True)
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none", app], check=True)
    receipt = folder / "receipt"
    receipt.write_text(digest(app))

    # macOS can exchange two complete directories atomically. Refuse to
    # overwrite a bundle that arrived while the compiler was running.
    if prior:
        require(digest(APP) == RECEIPT.read_text())
    swap, exclusive = 0x2, 0x4  # RENAME_SWAP and RENAME_EXCL from sys/stdio.h
    rename = ctypes.CDLL(None, use_errno=True).renamex_np
    if rename(os.fsencode(app), os.fsencode(APP), swap if prior else exclusive) != 0:
        raise SystemExit(f"Unable to publish the local window. {os.strerror(ctypes.get_errno())}")
    receipt.replace(RECEIPT)
    print("Story Theater.app is ready.")


if __name__ == "__main__":
    os.umask(0o077)
    lock = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(prefix=".build-", dir=ROOT) as stage:
            build(Path(stage))
    finally:
        os.close(lock)
