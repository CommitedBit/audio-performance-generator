"""Exercise bundle publication using an existing local build and temporary directories."""
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def run():
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix=".build-", dir=ROOT) as temp:
        sample = Path(temp)
        for name in ("build.sh", "build_window.py", "Window.swift", "Info.plist"):
            if (ROOT / name).exists():
                shutil.copy2(ROOT / name, sample / name)
        app = sample / "Story Theater.app"
        app.mkdir()
        extra = app / "private"
        extra.write_bytes(b"untouched")
        assert subprocess.run(["./build.sh"], cwd=sample).returncode != 0
        assert extra.read_bytes() == b"untouched" and list(app.iterdir()) == [extra]
        extra.unlink()
        app.rmdir()
        app.symlink_to(ROOT / "Story Theater.app")
        assert subprocess.run(["./build.sh"], cwd=sample).returncode != 0
        assert app.is_symlink()
        app.unlink()
        shutil.copytree(ROOT / "Story Theater.app", app)
        assert subprocess.run(["./build.sh"], cwd=sample).returncode != 0
        shutil.copy2(ROOT / ".story-window.sha256", sample)
        extra.write_bytes(b"untouched")
        assert subprocess.run(["./build.sh"], cwd=sample).returncode != 0
        assert extra.read_bytes() == b"untouched"
        extra.unlink()
        subprocess.run(["./build.sh"], cwd=sample, check=True)
        assert (app / "Contents/MacOS/StoryTheater").is_file()
    print("Foreign bundles, redirects and stale files refused. Clean rebuild passed.")


if __name__ == "__main__":
    run()
