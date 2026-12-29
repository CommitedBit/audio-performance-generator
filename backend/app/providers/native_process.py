"""Isolate incompatible native runtimes and return unified memory after every take."""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import math
import os
import platform
import re
import secrets
import subprocess
import tempfile
import threading
import time
import wave
from dataclasses import asdict, dataclass, replace
from pathlib import Path

from ..config import get_settings
from ..story_audio import generated_duration
from .base import AudioResult, Capability, GenerateRequest, ParamSpec, Provider, SilentOutputError, VoiceInfo
from .native_files import read_manifest

PROJECT = Path(__file__).resolve().parents[3]
# The app can only select these installed runtimes. Requests cannot name paths,
# executable files, Python modules or environment variables.
MODELS = {"acestep": "acestep", "chatterbox": "chatterbox", "moss-sfx-mlx": "moss"}
GIB = 2**30
STOPPING = threading.Event()


class LoadFailed(RuntimeError):
    """A new job would have to repeat the same failed model load."""


class WorkerSilent(SilentOutputError):
    """The loaded model explicitly reported a silent output before the worker exited."""


@dataclass
class JobBudget:
    deadline: float
    initial_swap: int | None = None


def studio_providers() -> list[Provider]:
    settings = get_settings()
    names = [s.strip() for s in settings.providers.split(",")]
    root = Path(os.environ["STORY_NATIVE_ROOT"])
    if (not root.is_absolute() or settings.max_concurrent_jobs != 1 or settings.device != "mps"
            or settings.dev_stub or settings.allow_cloud_default or set(names) - MODELS.keys()):
        raise RuntimeError("invalid native studio configuration")
    providers = [NativeProcess(name, root) for name in names]
    for provider in providers:
        provider.check_runtime()
    return providers


def descriptor(name: str) -> Provider:
    from .acestep_mlx import AceMlxProvider
    from .chatterbox import ChatterboxProvider
    from .moss_sfx import MossSfxProvider

    return {"chatterbox": lambda: ChatterboxProvider(native=True), "moss-sfx-mlx": MossSfxProvider,
            "acestep": AceMlxProvider}[name]()


def runtime(root: Path, key: str) -> Path:
    name = "acestep-mlx" if key == "acestep" else MODELS[key] + "-native"
    return root / "backend" / "venv" / name / "bin" / "python"


def checkpoint(root: Path, key: str) -> Path:
    return root / "backend" / "models" / (MODELS[key] + "-native")


def manifest(key: str) -> dict:
    return read_manifest(Path(__file__).with_name(MODELS[key] + "_native_weights.json"))


def worker_env(key: str, root: Path, work: Path) -> dict[str, str]:
    # Files contain literal key=value pairs, never shell commands. Do not inherit
    # API credentials, CUDA knobs, global Python paths or a user's Hub cache.
    profile_name = "ace-mlx" if key == "acestep" else MODELS[key]
    profile = PROJECT / "profiles" / f"native-{profile_name}.env"
    env = dict(line.split("=", 1) for line in profile.read_text().splitlines()
               if line.strip() and not line.startswith("#"))
    required = {
        "acestep": {"ACESTEP_REQUIRE_MLX": "1", "ACESTEP_MODEL": "acestep-v15-turbo",
                    "ACESTEP_LM_MODEL": "none", "ACESTEP_BACKEND": "mlx-staged"},
        # The default unified-memory cache can retain several gigabytes of
        # old attention buffers during narration. Keep the hard limit intact.
        "chatterbox": {"CHATTERBOX_REQUIRE_MPS": "1", "PYTORCH_MPS_LOW_WATERMARK_RATIO": "0.15"},
        "moss-sfx-mlx": {"MOSS_REQUIRE_MLX": "1"},
    }[key]
    required.update(PROVIDERS=key, REQUIRED_PROVIDERS=key, DEV_STUB="0", ALLOW_CLOUD_DEFAULT="0",
                    DEVICE="mps", MAX_CONCURRENT_JOBS="1")
    if not required.items() <= env.items():
        raise RuntimeError("unsafe native profile")
    location = {"acestep": "ACESTEP_PROJECT_ROOT", "chatterbox": "CHATTERBOX_LOCAL_DIR",
                "moss-sfx-mlx": "MOSS_LOCAL_DIR"}[key]
    env = required
    env[location] = str(checkpoint(root, key))
    env.update(PATH="/usr/bin:/bin:/usr/sbin:/sbin", HOME=str(work), TMPDIR=str(work),
               DATA_DIR=str(work / "data"), HF_HOME=str(work / "hf"), HF_HUB_OFFLINE="1",
               TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1", HF_HUB_DISABLE_TELEMETRY="1",
               PYTORCH_ENABLE_MPS_FALLBACK="0", OMP_NUM_THREADS="2", OPENBLAS_NUM_THREADS="1",
               TOKENIZERS_PARALLELISM="false", PYTHONUNBUFFERED="1")
    return env


def request_json(key: str, req: GenerateRequest) -> bytes:
    provider = NativeProcess(key, Path("."))
    provider.validate_request(req)
    payload = asdict(req)
    controls = payload["params"]
    for spec in provider.params():
        if spec.name == "seconds":
            duration = controls.pop("seconds", spec.default)
            payload["seconds"] = req.seconds if req.seconds is not None else duration
    if key == "acestep":
        controls.update(inference_steps=8, guidance_scale=1.0)
    if req.seed is None:
        payload["seed"] = secrets.randbits(31)
    return json.dumps(payload, allow_nan=False).encode()


@contextlib.contextmanager
def slot(root: Path):
    import fcntl

    # Also cover two independently opened Studios and command-line probes.
    with (root / ".studio-lock").open("a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError("Apple GPU is busy in another Story Theater session") from exc
        yield lock


def resources(pid: int) -> dict:
    raw = subprocess.check_output(
        ["/usr/sbin/sysctl", "-n", "vm.swapusage", "kern.memorystatus_vm_pressure_level"],
        text=True, timeout=4,
    ).splitlines()
    swap = re.search(r"used =\s*([\d.]+)([KMG])", raw[0])
    if not swap:
        raise RuntimeError("cannot read macOS swap usage")
    rss = subprocess.run(["/bin/ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True, timeout=4)
    if rss.returncode or not rss.stdout.strip().isdigit():
        raise RuntimeError("cannot read native worker RSS")
    return {"rss": int(rss.stdout.strip()) * 1024,
            "swap": int(float(swap[1]) * {"K": 1024, "M": 2**20, "G": GIB}[swap[2]]),
            "pressure": int(raw[-1])}


def supervise(proc: subprocess.Popen, timeout: float, baseline: dict | None = None, *,
              track: dict | None = None, swap_baseline: int | None = None) -> dict:
    start = time.monotonic()
    report = track if track is not None else {}
    try:
        before = baseline or resources(proc.pid)
        report['before'] = before
        swap = before["swap"] if swap_baseline is None else min(swap_baseline, before["swap"])
        peaks = before.copy()
        warnings = 0
        while proc.poll() is None:
            try:
                sample = resources(proc.pid)
            except RuntimeError:
                # Normal exit may race the sample. Never permit a blind
                # interval while a live worker could still allocate memory.
                if proc.poll() is not None:
                    break
                raise
            peaks = {k: max(v, sample[k]) for k, v in peaks.items()}
            report["peak"] = peaks
            warnings = warnings + 1 if sample["pressure"] > 1 else 0
            if (sample["pressure"] >= 4 or warnings >= 10 or sample["rss"] > 21 * GIB
                    or sample["swap"] - swap > 2 * GIB):
                raise RuntimeError("native job stopped at its Mac memory limit")
            left = timeout - (time.monotonic() - start)
            if left <= 0:
                raise TimeoutError("native job exceeded its time limit")
            with contextlib.suppress(subprocess.TimeoutExpired):
                proc.wait(timeout=min(left, 0.5))
        return report
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=4)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        report.update(wall_seconds=round(time.monotonic() - start, 3), exit=proc.returncode,
                      after=resources(os.getpid()))


def observed(key: str, stage: dict) -> bool:
    if stage.get("status") != "succeeded":
        return False
    if key == "chatterbox":
        return stage.get("t3") == stage.get("s3gen") == "mps"
    if key == "acestep" and stage.get("steps") != 8:
        return False
    return key in {"acestep", "moss-sfx-mlx"} and all(
        stage.get(name) == ["mlx-gpu"] for name in ("text_encoder", "dit", "vae")
    )


def accept(key: str, work: Path, receipt: dict, job: dict) -> AudioResult:
    evidence = receipt.get("execution") or {}
    generation = evidence.get("last_generation") or {}
    checkpoints = evidence.get("checkpoints") or {}
    expected = manifest(key)
    if (receipt.get("provider") != key or receipt.get("status") != "succeeded"
            or not observed(key, generation) or evidence.get("requested_device") != "mps"
            or receipt.get("seed") != job.get("seed") or receipt.get("requested_seconds") != job.get("seconds")
            or checkpoints.get("repository") != expected["repository"]
            or checkpoints.get("revision") != expected["revision"]
            or checkpoints.get("verified_bytes") != expected["total_bytes"]
            or checkpoints.get("verified_files") != len(expected["files"])):
        raise RuntimeError("native generation evidence missing or inconsistent")
    with (work / "take.wav").open("rb") as f:
        audio = f.read(16 * 1024 * 1024 + 1)
    if len(audio) > 16 * 1024 * 1024 or hashlib.sha256(audio).hexdigest() != receipt["sha256"]:
        raise RuntimeError("native output does not match its receipt")
    rate = 24000 if key == "chatterbox" else 48000
    try:
        with wave.open(io.BytesIO(audio), "rb") as stream:
            if (stream.getframerate() != rate or receipt["sample_rate"] != rate or stream.getsampwidth() != 2
                    or stream.getnchannels() != (2 if key == "acestep" else 1)):
                raise RuntimeError("unexpected native output format")
    except (wave.Error, EOFError) as exc:
        raise RuntimeError("invalid native output") from exc
    seconds = job.get("seconds")
    if not math.isfinite(receipt["duration"]) or (seconds is not None and abs(receipt["duration"] - seconds) > .15):
        raise RuntimeError("native output differs from requested duration")
    result = AudioResult(audio, rate, receipt["duration"], key)
    if abs(generated_duration(result) - result.duration) > 0.01:
        raise RuntimeError("native output duration differs from its receipt")
    return result


def worker_failure(key: str, work: Path, code: int) -> RuntimeError:
    messages = {
        "silent": "The generated recording was silent or incomplete. Try a new take.",
        "files": "Check local model files and free disk space.",
        "input": "Check the prompt and generation controls.",
        "runtime": "Model execution failed. Run the native probe for details.",
    }
    marker = work / "failure"
    reason = ""
    if marker.is_file() and not marker.is_symlink() and marker.stat().st_size <= 16:
        reason = marker.read_text(errors="replace")
    detail = messages.get(reason, "Unknown worker error." if reason else "No worker diagnostic available.")
    error = WorkerSilent if code == 1 and reason == "silent" else RuntimeError
    return error(f"{key} stopped (exit {code}). {detail}")


def generate_once(key: str, req: GenerateRequest, root: Path, work: Path, *, diagnostic: bool = False,
                  budget: JobBudget | None = None) -> tuple[AudioResult, dict]:
    budget = budget or JobBudget(time.monotonic() + 900)
    if STOPPING.is_set():
        raise RuntimeError("native worker is stopping")
    request = request_json(key, req)
    if not work.is_absolute() or any(work.iterdir()):
        raise ValueError("a fresh private job directory is required")
    before = resources(os.getpid())
    if before["pressure"] != 1:
        raise RuntimeError("wait for normal memory pressure before starting a model")
    if budget.initial_swap is None:
        budget.initial_swap = before["swap"]
    if before["swap"] - budget.initial_swap > 2 * GIB:
        raise RuntimeError("native job stopped at its Mac memory limit")
    # -I ignores PYTHONPATH and user packages. The worker sees only selected
    # resources, its temporary directory, and this checkout's backend.
    command = [str(runtime(root, key)), "-IBu", "-c",
               "import sys;sys.path.insert(0,sys.argv[1]);from app.native_worker import run;run(int(sys.argv[2]))",
               str(PROJECT / "backend"), str(os.getpid())]
    with slot(root / "backend" / "models") as lock, contextlib.ExitStack() as stack:
        env = worker_env(key, root, work)
        log = stack.enter_context((work / "worker.log").open("xb")) if diagnostic else subprocess.DEVNULL
        with tempfile.TemporaryFile() as control:
            control.write(request)
            control.seek(0)
            if STOPPING.is_set():
                raise RuntimeError("native worker is stopping")
            if time.monotonic() >= budget.deadline:
                raise TimeoutError("native job exceeded its time limit")
            proc = subprocess.Popen(command, cwd=work, env=env, stdin=control,
                                    stdout=log, stderr=subprocess.STDOUT, pass_fds=(lock.fileno(),))
            stats = {}
            try:
                supervise(proc, budget.deadline - time.monotonic(), before, track=stats,
                          swap_baseline=budget.initial_swap)
            except (RuntimeError, OSError, subprocess.SubprocessError) as exc:
                if not STOPPING.is_set() and not (work / "loaded").is_file():
                    raise LoadFailed(f"{key} stopped during load: {exc}") from exc
                raise
            finally:
                if diagnostic:
                    (work / "monitor.json").write_text(json.dumps(stats, indent=2))
    if proc.returncode and not (work / "loaded").is_file():
        raise LoadFailed(f"{key} model failed to load")
    if proc.returncode:
        raise worker_failure(key, work, proc.returncode)
    receipt = json.loads((work / "result.json").read_text())
    receipt["process"] = stats
    return accept(key, work, receipt, json.loads(request)), receipt


class NativeProcess(Provider):
    """Lazy one-take workers avoid keeping three ML stacks and their caches resident."""

    def __init__(self, key: str, root: Path):
        super().__init__()
        self.root = root
        self.spec = descriptor(key)
        self.id, self.name = key, self.spec.name
        self.capability, self.license = self.spec.capability, self.spec.license
        self.description = {
            "chatterbox": "Built-in English voice. Up to 350 characters.",
            "acestep": "ACE-Step 1.5 Turbo. Instrumental, 5 to 30 seconds.",
            "moss-sfx-mlx": "MOSS SoundEffect. Native Apple GPU, 48 kHz.",
        }[key]
        self.max_prompt_chars = 350 if key == "chatterbox" else 800
        self.require_mps = True
        self.execution = None
        self.issue = ""

    def check_runtime(self) -> None:
        # Only at startup, before opening the socket. Keep HTTP discovery cheap
        # and leave the large model files to the first explicitly requested take.
        if self._files_issue():
            return
        code = ("import sys;sys.path.insert(0,sys.argv[1]);"
                "from app.native_worker import validate_runtime;validate_runtime()")
        with tempfile.TemporaryDirectory(prefix="story-preflight-") as folder:
            try:
                result = subprocess.run(
                    [str(runtime(self.root, self.id)), "-IB", "-c", code, str(PROJECT / "backend")],
                    cwd=folder, env=worker_env(self.id, self.root, Path(folder)),
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=55,
                )
                if not result.returncode:
                    return
            except (OSError, subprocess.TimeoutExpired):
                pass
        self.issue = f"{self.id} Apple runtime preflight failed"

    def unavailable_reason(self) -> str:
        return self.issue or self._files_issue()

    def _files_issue(self) -> str:
        if platform.system() != "Darwin" or platform.machine() != "arm64":
            return "Apple Silicon and native arm64 Python are required"
        if not os.access(runtime(self.root, self.id), os.X_OK):
            return f"missing native Python environment for {self.id}"
        root = checkpoint(self.root, self.id)
        if self.id == "acestep":
            root /= "checkpoints"
        for entry in manifest(self.id)["files"]:
            path = root / entry["path"]
            if not path.is_file() or path.is_symlink() or path.stat().st_size != entry["bytes"]:
                return f"missing or incomplete local {self.id} checkpoints"
        return ""

    def available(self) -> bool:
        return not self.unavailable_reason()

    def params(self) -> list[ParamSpec]:
        return self.spec.params()

    def voices(self) -> list[VoiceInfo]:
        return [VoiceInfo("default", "Chatterbox default")] if self.capability == Capability.VOICE else []

    def _load(self) -> object:
        if problem := self.unavailable_reason():
            raise RuntimeError(problem)
        return None

    @property
    def loaded(self) -> bool:
        # The parent only holds a description. No tensors survive the child.
        return False

    def info(self) -> dict:
        return {
            **super().info(), "native_apple": True, "supports_voice_cloning": False,
            "max_prompt_chars": self.max_prompt_chars, "execution": self.execution,
        }

    def validate_request(self, req: GenerateRequest) -> None:
        """Apply the same limits at HTTP admission and before spawning a worker."""
        if (req.capability != self.capability or req.voice_id not in (None, "default")
                or not req.prompt.strip() or len(req.prompt) > self.max_prompt_chars):
            raise ValueError("unsupported native request, voice or prompt length")
        if req.seed is not None and (type(req.seed) is not int or not 0 <= req.seed < 2**31):
            raise ValueError("native seed must be an integer in [0, 2147483647]")
        specs = {s.name: s for s in self.params()}
        controls = req.params.copy()
        if req.seconds is not None:
            # True compares equal to 1. Validate both aliases before choosing one.
            if type(req.seconds) not in (int, float) or controls.get("seconds", req.seconds) != req.seconds:
                raise ValueError("invalid or conflicting native durations")
            controls.setdefault("seconds", req.seconds)
        for name, value in controls.items():
            spec = specs.get(name)
            if spec is None:
                raise ValueError("unsupported native control")
            if (type(value) not in (int, float) or not spec.minimum <= value <= spec.maximum
                    or spec.type == "int" and int(value) != value):
                raise ValueError(f"invalid native {name}")

    def _take(self, req: GenerateRequest, budget: JobBudget) -> tuple[AudioResult, dict]:
        try:
            with tempfile.TemporaryDirectory(prefix="story-native-") as scratch:
                return generate_once(self.id, req, self.root, Path(scratch), budget=budget)
        except LoadFailed:
            with self._load_lock:
                self._load_error = f"native {self.id} failed to load"
                self._load_failed_at = time.monotonic()
            raise RuntimeError(self._load_error) from None

    def generate(self, req: GenerateRequest) -> AudioResult:
        self.execution = None
        if problem := self.load_failure():
            raise RuntimeError(problem)
        # Short MOSS effects occasionally decode to silence.
        # Preserve explicit seeds, and never retry other errors or a second silence.
        retryable = self.id == "moss-sfx-mlx" and req.seed is None
        if retryable:
            req = replace(req, seed=secrets.randbits(31))
        budget = JobBudget(time.monotonic() + 900)
        retries = 0
        try:
            result, receipt = self._take(req, budget)
        except WorkerSilent:
            if not retryable or time.monotonic() >= budget.deadline or STOPPING.is_set():
                raise
            retries = 1
            req = replace(req, seed=(req.seed + 1) % (2**31))
            result, receipt = self._take(req, budget)
        self.execution = {**receipt["execution"], "silent_retries": retries}
        return result
