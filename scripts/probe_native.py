#!/usr/bin/env python3
"""Run one original, fixed Mac test and retain the WAV plus machine observations."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(PROJECT / "backend"), str(PROJECT / "scripts")]

from verify_native_wav import verify  # noqa: E402

from app.providers.base import Capability, GenerateRequest  # noqa: E402
from app.providers.native_process import NativeProcess, generate_once, request_json  # noqa: E402

REQUESTS = {
    "acestep": GenerateRequest(
        "An original instrumental miniature. Clean pizzicato viola pulses, gentle brushed percussion, "
        "a few bright glockenspiel replies, open winter air, 88 bpm, no vocals.",
        Capability.MUSIC, seconds=10, seed=241126,
    ),
    "chatterbox": GenerateRequest(
        "At dawn, the little ferry left the harbor. A bell rang twice in the mist.",
        Capability.VOICE, voice_id="default", seed=241127,
    ),
    "moss-sfx-mlx": GenerateRequest(
        "A single heavy wooden door creaks slowly open and clicks to a stop. Close microphone, "
        "quiet room, no speech or music.",
        Capability.SFX, seconds=3, seed=241128, params={"inference_steps": 100, "guidance_scale": 4.0},
    ),
}


def main() -> int:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("provider", choices=REQUESTS)
    cli.add_argument("--resources", type=Path, default=PROJECT, help="directory containing backend/venv and backend/models")
    cli.add_argument("--output", type=Path, required=True, help="a new private evidence directory")
    args = cli.parse_args()
    os.umask(0o077)
    root = args.resources.resolve()
    output = args.output.absolute()
    try:
        output.mkdir(parents=True)
    except FileExistsError:
        cli.error("choose a new output directory")
    key = args.provider
    provider = NativeProcess(key, root)
    if issue := provider.unavailable_reason():
        print(issue, file=sys.stderr)
        return 1
    req = REQUESTS[key]
    try:
        when = datetime.now(timezone.utc).isoformat()
        print("Checking", key, "on this Mac. Local files only.", flush=True)
        _, receipt = generate_once(key, req, root, output, diagnostic=True)
        signal = verify(output / "take.wav", req.seconds, music=key == "acestep")
        if not signal["ok"] or signal["sha256"] != receipt["sha256"]:
            (output / "signal.json").write_text(json.dumps(signal, indent=2))
            raise RuntimeError("the recording did not pass the WAV checks")
        hardware = subprocess.check_output(["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string", "hw.memsize"],
                                           text=True, timeout=5).splitlines()
        paths = [*sorted((PROJECT / "backend/app").rglob("*.py")), *sorted((PROJECT / "profiles").glob("*.env")),
                 *sorted((PROJECT / "backend/app/providers").glob("*_weights.json")),
                 Path(__file__), PROJECT / "scripts/verify_native_wav.py"]
        receipt.update(scope="single native Apple generation", signal=signal, started=when,
                       request=json.loads(request_json(key, req)), chip=hardware[0], ram_bytes=int(hardware[1]),
                       macos=platform.mac_ver()[0], machine=platform.machine(),
                       sources={str(p.relative_to(PROJECT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in paths})
        with (output / "passed.json").open("x") as f:
            json.dump(receipt, f, indent=2, allow_nan=False)
        print(json.dumps({"passed": key, "signal": signal, "routes": receipt["execution"]["last_generation"],
                          "wall_seconds": receipt["process"]["wall_seconds"]}))
        return 0
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        print("Mac probe incomplete:", exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
