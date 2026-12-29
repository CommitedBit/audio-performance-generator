#!/usr/bin/env python3
"""Start the account app on macOS using a private WebKit window on this Mac."""
from __future__ import annotations

import argparse
import asyncio
import os
import platform
import select
import subprocess
import sys
import tempfile
import uuid
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WINDOW = ROOT / "macos/Story Theater.app/Contents/MacOS/StoryTheater"


@contextmanager
def identity(parent=None):
    """Use a fresh end-entity certificate on each run, without installing a CA."""
    with tempfile.TemporaryDirectory(dir=parent, prefix="story-window-") as tmp:
        work = Path(tmp)
        config, cert, key = work / "config", work / "server.pem", work / "server.key"
        config.write_text(
            "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=leaf\n[dn]\nCN=127.0.0.1\n"
            "[leaf]\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n"
            "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
        )
        subprocess.run(
            ["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "7",
             "-config", str(config), "-keyout", str(key), "-out", str(cert)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=30, check=True, env={"PATH": "/usr/bin:/bin"},
        )
        key.chmod(0o600)
        yield cert, key


def profile(data: Path) -> str:
    # The validated marker outlives certificate rotation. A replacement catalog
    # at the same address must never inherit somebody else's offline library.
    marker = (data / ".native-catalog").read_bytes()
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "story-theater/" + marker.hex()))


async def show(url: str, data: Path, cert: Path, key: Path, env: dict, probe: bool):
    # HTTPS readiness already completed. Uvicorn has the private key in memory.
    key.unlink()
    options = ["--probe"] if probe else ["--profile", profile(data)]
    while True:
        window = await asyncio.create_subprocess_exec(
            str(WINDOW), url, str(cert), *options,
            env=env, stdin=asyncio.subprocess.DEVNULL, start_new_session=True,
        )
        try:
            if await window.wait():
                raise RuntimeError("The private Story Theater window closed unexpectedly.")
        finally:
            if window.returncode is None:
                window.terminate()
                try:
                    await asyncio.wait_for(window.wait(), 5)
                except asyncio.TimeoutError:
                    window.kill()
                    await window.wait()
        if probe or not sys.stdin.isatty():
            return
        print("Your project server is still running. Press Return to reopen the window or Control-C to stop.",
              flush=True)
        while not select.select([sys.stdin], [], [], 0)[0]:
            await asyncio.sleep(0.25)
        if not sys.stdin.readline():
            return


def main():
    from native_projects import launch

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--resources", type=Path, required=True)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8743)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--initialize", action="store_true", help="Create a new library and its first administrator")
    mode.add_argument("--probe", action="store_true", help="Check the sign-in window without entering an account")
    args = parser.parse_args()
    if (platform.system() != "Darwin" or platform.machine() != "arm64"
            or not WINDOW.is_file() or WINDOW.resolve() != WINDOW or not os.access(WINDOW, os.X_OK)):
        raise SystemExit("Build the Apple Silicon window first with macos/build.sh on macOS 14 or newer.")
    # The model service replaces its environment. Keep only normal OS paths
    # for the local window, excluding provider settings and access tokens.
    env = {k: os.environ[k] for k in ("HOME", "TMPDIR", "LOGNAME", "USER", "LANG") if k in os.environ}
    env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
    try:
        with identity() as (cert, key):
            args.cert, args.key, args.open = cert, key, False

            async def open_window(url):
                await show(url, args.data.absolute(), cert, key, env, args.probe)

            launch(args, on_ready=open_window)
    except (OSError, RuntimeError, subprocess.SubprocessError):
        raise SystemExit("Could not start the private Mac window. Check the build, library and local HTTPS setup.") from None


if __name__ == "__main__":
    os.umask(0o077)
    sys.path[:0] = [str(ROOT / "backend"), str(ROOT / "scripts")]
    main()
