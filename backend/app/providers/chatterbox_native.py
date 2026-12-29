"""Offline Chatterbox 0.1.7 with built-in English conditioning and MPS synthesis."""
from __future__ import annotations

import os
from contextlib import contextmanager
from importlib.metadata import version
from pathlib import Path

from ..config import get_settings
from .native_files import verify_files

_MANIFEST_PATH = Path(__file__).with_name("chatterbox_native_weights.json")


def preflight() -> Path:
    # PyTorch reads its fallback setting at import. Require a fresh worker
    # started with the native profile before any model libraries are imported.
    if os.getenv("PYTORCH_ENABLE_MPS_FALLBACK") != "0":
        raise RuntimeError("native Chatterbox requires PYTORCH_ENABLE_MPS_FALLBACK=0")
    if os.getenv("HF_HUB_OFFLINE") != "1" or os.getenv("TRANSFORMERS_OFFLINE") != "1":
        raise RuntimeError("native Chatterbox requires HF_HUB_OFFLINE=1 and TRANSFORMERS_OFFLINE=1")
    root = os.getenv("CHATTERBOX_LOCAL_DIR")
    if not root or not root.strip():
        raise RuntimeError("native Chatterbox requires CHATTERBOX_LOCAL_DIR")
    settings = get_settings()
    if os.getenv("DEVICE") != "mps" or settings.device != "mps" or settings.max_concurrent_jobs != 1:
        raise RuntimeError("native Chatterbox requires DEVICE=mps and MAX_CONCURRENT_JOBS=1")
    if settings.providers != "chatterbox" or settings.dev_stub or settings.allow_cloud_default:
        raise RuntimeError("native Chatterbox requires PROVIDERS=chatterbox, DEV_STUB=0 and ALLOW_CLOUD_DEFAULT=0")
    if version("chatterbox-tts") != "0.1.7":
        raise RuntimeError("native Chatterbox requires chatterbox-tts==0.1.7")

    import torch
    from huggingface_hub.constants import HF_HUB_OFFLINE
    from transformers.utils.hub import is_offline_mode

    if not HF_HUB_OFFLINE or not is_offline_mode():
        raise RuntimeError("restart Chatterbox with Hugging Face and Transformers offline")
    mps = getattr(torch.backends, "mps", None)
    if mps is None or not mps.is_available():
        raise RuntimeError("native Chatterbox requires MPS and cannot fall back to CPU")
    return Path(root)


def _validate(model) -> dict:
    if model.conds is None:
        raise RuntimeError("native Chatterbox requires built-in voice conditioning")
    devices = {name: sorted({p.device.type for p in getattr(model, name).parameters()})
               for name in ("t3", "s3gen", "ve")}
    if str(model.device) != "mps" or any(types != ["mps"] for types in devices.values()):
        raise RuntimeError("native Chatterbox requires all model parameters on MPS")
    return devices


def load() -> tuple[object, dict]:
    root = preflight()
    checkpoints = verify_files(root, _MANIFEST_PATH)
    # from_pretrained would download files and silently select CPU without MPS.
    from chatterbox.tts import ChatterboxTTS

    model = ChatterboxTTS.from_local(root, device="mps")
    return model, {
        "requested_device": "mps", "parameter_devices": _validate(model),
        "checkpoints": checkpoints, "last_generation": None,
    }


@contextmanager
def _observe(module, name: str, run: dict):
    # Chatterbox transfers the waveform to CPU for Perth watermarking. Observe
    # the speech tokens and decoded waveform before that intentional transfer.
    original = module.inference
    instance_method = "inference" in vars(module)

    def guarded(*args, **kwargs):
        result = original(*args, **kwargs)
        tensor = result[0] if name == "s3gen" else result
        if tensor.device.type != "mps":
            raise RuntimeError(f"native Chatterbox {name} output must be on MPS")
        run[name] = "mps"
        return result

    module.inference = guarded
    try:
        yield
    finally:
        # Restore class lookup without leaving a bound method cycle on the model.
        if instance_method:
            module.inference = original
        else:
            del module.inference


@contextmanager
def synthesis(model, execution: dict):
    # The provider holds its voice lock until the original methods are restored.
    execution["last_generation"] = {"status": "running"}
    run = {"status": "failed"}
    try:
        preflight()
        _validate(model)
        with _observe(model.t3, "t3", run), _observe(model.s3gen, "s3gen", run):
            yield
        _validate(model)
        if "t3" not in run or "s3gen" not in run:
            raise RuntimeError("native Chatterbox did not observe both MPS inference stages")
        run["status"] = "succeeded"
    finally:
        execution["last_generation"] = run
