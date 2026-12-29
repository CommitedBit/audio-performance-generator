"""Single local generation. Each heavy dependency set lives in a separate Python process."""
from __future__ import annotations

import contextlib
import gc
import hashlib
import importlib.util
import json
import os
import platform
import sys
import threading
import time
from importlib.metadata import version
from pathlib import Path

from .providers.base import Capability, GenerateRequest, SilentOutputError
from .registry import get_registry
from .story_audio import generated_duration


def offline(event: str, args: tuple) -> None:
    # Block accidental Python network calls in addition to the Hub's offline flags.
    # This isn't a network sandbox for arbitrary native code.
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto"):
        raise PermissionError("native generation requires offline files")


def meters(clear: bool = False) -> dict:
    values = {}
    if "torch" in sys.modules:
        import torch

        torch.mps.synchronize()
        if clear:
            torch.mps.empty_cache()
        values.update(mps_tensors=torch.mps.current_allocated_memory(),
                      mps_driver=torch.mps.driver_allocated_memory())
    if "mlx.core" in sys.modules:
        import mlx.core as mx

        mx.synchronize()
        if clear:
            mx.clear_cache()
        values.update(mlx_active=mx.get_active_memory(), mlx_cache=mx.get_cache_memory(),
                      mlx_peak=mx.get_peak_memory())
    return values


def validate_runtime() -> None:
    """Lightweight check for installed libraries and usable Apple acceleration."""
    sys.addaudithook(offline)
    key = os.environ["PROVIDERS"]
    packages = {
        "acestep": ("acemusic", "mlx", "transformers", "numpy"),
        "chatterbox": ("chatterbox", "torch", "torchaudio", "perth", "transformers"),
        "moss-sfx-mlx": ("moss_sfx_mlx", "mlx", "mlx_lm", "transformers", "ftfy"),
    }[key]
    if any(importlib.util.find_spec(package) is None for package in packages):
        raise RuntimeError("incomplete local runtime")
    if "torch" in packages:
        import torch

        if not torch.backends.mps.is_available():
            raise RuntimeError("MPS unavailable")
    if "mlx" in packages:
        import mlx.core as mx

        if not mx.metal.is_available() or mx.default_device().type != mx.gpu:
            raise RuntimeError("MLX GPU unavailable")


def watch_parent(parent_pid: int) -> None:
    # A killed coordinator cannot run its timeout handler or release a job.
    while os.getppid() == parent_pid:
        time.sleep(0.5)
    os._exit(125)


def run(parent_pid: int) -> None:
    os.umask(0o077)
    try:
        _run(parent_pid)
    except Exception as exc:
        # Provider errors may include text supplied by the user or paths on
        # this Mac. Only a fixed category can cross the process boundary.
        classes = [(SilentOutputError, "silent"), (OSError, "files"),
                   (ValueError, "input"), (RuntimeError, "runtime")]
        reason = next((label for kind, label in classes if isinstance(exc, kind)), "unexpected")
        with contextlib.suppress(OSError), Path("failure").open("x") as marker:
            marker.write(reason)
        raise


def _run(parent_pid: int) -> None:
    threading.Thread(target=watch_parent, args=(parent_pid,), daemon=True).start()
    sys.addaudithook(offline)
    started = time.monotonic()
    key = os.environ["PROVIDERS"]
    data = json.load(sys.stdin)
    data["capability"] = Capability(data["capability"])
    request = GenerateRequest(**data)
    provider = get_registry().resolve(request.capability, key)
    if provider.remote or key.startswith("stub") or len(get_registry().all()) != 1:
        raise RuntimeError("expected one native provider")
    stats = {}
    print("loading", key, flush=True)
    with provider.in_use():
        provider.load()
        stats["loaded"] = meters()
        Path("loaded").touch(exist_ok=False)
        loaded = time.monotonic()
        print("generating", key, flush=True)
        result = provider.generate(request)
        stats["generated"] = meters()
        generated = time.monotonic()
        execution = provider.info()["execution"]
    if result.provider_id != key or execution["last_generation"]["status"] != "succeeded":
        raise RuntimeError("missing accelerator execution evidence")
    duration = generated_duration(result)
    provider.unload()
    stats["unloaded"] = meters()
    gc.collect()
    stats["released"] = meters(clear=True)
    versions = {"python": platform.python_version()}
    for distribution, module in (("acemusic", "acemusic"), ("torch", "torch"), ("mlx", "mlx.core"),
                                 ("transformers", "transformers"), ("chatterbox-tts", "chatterbox"),
                                 ("moss-sfx-mlx", "moss_sfx_mlx")):
        if module in sys.modules:
            versions[distribution] = version(distribution)
    receipt = {
        "provider": key, "status": "succeeded", "seed": request.seed,
        "requested_seconds": request.seconds, "sample_rate": result.sample_rate,
        "duration": duration, "sha256": hashlib.sha256(result.audio).hexdigest(),
        "execution": execution, "versions": versions, "allocations": stats,
        "load_seconds": round(loaded - started, 3), "generate_seconds": round(generated - loaded, 3),
        "unload_seconds": round(time.monotonic() - generated, 3), "listening": "not_assessed",
    }
    with Path("take.wav").open("xb") as f:
        f.write(result.audio)
    with Path("result.json").open("x") as f:
        json.dump(receipt, f, indent=2, allow_nan=False)
    print("completed", key, flush=True)


if __name__ == "__main__":
    run(os.getppid())
