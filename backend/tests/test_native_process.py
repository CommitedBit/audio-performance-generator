"""Apple workers are isolated even when selected through the same UI."""
import sys

import pytest
from helpers import reload_settings

from app.providers import native_process as np
from app.providers.base import Capability, GenerateRequest


@pytest.fixture
def native(tmp_path, monkeypatch):
    monkeypatch.setattr(np.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(np.platform, "machine", lambda: "arm64")
    reload_settings(monkeypatch, DEVICE="mps", MAX_CONCURRENT_JOBS="1", DEV_STUB="0", ALLOW_CLOUD_DEFAULT="0",
                    STORY_NATIVE_ROOT=str(tmp_path), PROVIDERS="acestep,chatterbox,moss-sfx-mlx")
    return tmp_path


def test_discovery_incomplete_means_no_fallback(native):
    from app.registry import Registry
    providers = Registry().all()
    assert {p.id for p in providers} == {"acestep", "chatterbox", "moss-sfx-mlx"}
    assert all(isinstance(p, np.NativeProcess) and not p.remote and not p.available() for p in providers)
    assert not any(p.loaded for p in providers)
    assert [v.id for v in next(p for p in providers if p.id == "chatterbox").voices()] == ["default"]
    model = next(p for p in providers if p.id == "acestep")
    assert model.info()["params"][0]["default"] == 10
    assert model.params()[0].maximum == 30 and model.params()[0].minimum == 5


@pytest.mark.parametrize("key", ["acestep", "chatterbox", "moss-sfx-mlx"])
def test_environment_drops_credentials_and_shell_settings(native, key, monkeypatch):
    monkeypatch.setenv("HF_TOKEN", "do-not-inherit")
    monkeypatch.setenv("PYTHONPATH", "/untrusted")
    monkeypatch.setenv("PYTORCH_ENABLE_MPS_FALLBACK", "1")
    env = np.worker_env(key, native, native / "temp")
    assert not set(env) & {"HF_TOKEN", "PYTHONPATH", "STORY_NATIVE_ROOT", "API_KEY", "ELEVENLABS_API_KEY"}
    assert env["PYTORCH_ENABLE_MPS_FALLBACK"] == "0"
    assert env["DEVICE"] == "mps" and env["MAX_CONCURRENT_JOBS"] == "1"
    assert env["PROVIDERS"] == key
    assert env["HF_HUB_OFFLINE"] == env["TRANSFORMERS_OFFLINE"] == "1"
    assert env["DEV_STUB"] == env["ALLOW_CLOUD_DEFAULT"] == "0"
    assert env["DATA_DIR"].startswith(str(native))
    if key == "acestep":
        assert env["ACESTEP_MODEL"] == "acestep-v15-turbo"
        assert env["ACESTEP_LM_MODEL"] == "none" and env["ACESTEP_REQUIRE_MLX"] == "1"
        assert np.runtime(native, key) == native / "backend/venv/acestep-mlx/bin/python"


@pytest.mark.parametrize("provider,req", [
    ("chatterbox", GenerateRequest("test", Capability.VOICE, voice_id="clone:someone")),
    ("chatterbox", GenerateRequest("test", Capability.VOICE, params={"audio_prompt_path": "x"})),
    ("chatterbox", GenerateRequest("test", Capability.MUSIC)),
    ("acestep", GenerateRequest("test", Capability.MUSIC, seconds=60)),
    ("acestep", GenerateRequest("test", Capability.MUSIC, seconds=float("inf"))),
    ("acestep", GenerateRequest("test", Capability.MUSIC, seconds=2)),
    ("acestep", GenerateRequest("test", Capability.MUSIC, params={"lyrics": "not allowed"})),
    ("acestep", GenerateRequest("test", Capability.MUSIC, params={"batch_size": 2})),
    ("moss-sfx-mlx", GenerateRequest("test", Capability.SFX, seconds=float("nan"))),
    ("moss-sfx-mlx", GenerateRequest("test", Capability.SFX, params={"inference_steps": 1.5})),
    ("moss-sfx-mlx", GenerateRequest("test", Capability.SFX, seconds=500)),
])
def test_invalid_controls_blocked_before_spawn(native, provider, req):
    with pytest.raises(ValueError):
        np.request_json(provider, req)


def test_safe_seed_and_ten_seconds(native):
    import json
    v = json.loads(np.request_json("acestep", GenerateRequest("breeze", Capability.MUSIC, seed=0)))
    assert v["seconds"] == 10 and v["seed"] == 0
    assert json.loads(np.request_json("acestep", GenerateRequest("storm", Capability.MUSIC, seconds=30)))["seconds"] == 30
    assert v["params"] == {"inference_steps": 8, "guidance_scale": 1.0}


def test_exclusive_lock_even_across_different_jobs(native):
    with np.slot(native), pytest.raises(RuntimeError, match="busy"), np.slot(native):
        pytest.fail()
    with np.slot(native):
        pass


def test_fresh_process_deadline_and_owned_exit(native, monkeypatch):
    import subprocess
    monkeypatch.setattr(np, "resources", lambda pid: {"rss": 10, "swap": 0, "pressure": 1})
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(10)"])
    try:
        with pytest.raises(TimeoutError):
            np.supervise(proc, .05)
        assert proc.poll() is not None
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


@pytest.mark.parametrize("field,limit", [("pressure", 4), ("rss", 24*2**30)])
def test_memory_limit_reaps_own_child(native, monkeypatch, field, limit):
    import subprocess
    monkeypatch.setattr(np, "resources", lambda pid: {"rss": 10, "swap": 0, "pressure": 1, field: limit})
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(10)"])
    try:
        with pytest.raises(RuntimeError):
            np.supervise(proc, 3)
        assert proc.poll() is not None
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_macos_only(native, monkeypatch):
    monkeypatch.setattr(np.platform, "machine", lambda: "x86_64")
    assert "Apple Silicon" in np.NativeProcess("chatterbox", native).unavailable_reason()


def test_provider_rejects_forged_output(native):
    with pytest.raises(RuntimeError, match="evidence"):
        np.accept("acestep", native, {"provider": "chatterbox", "status": "succeeded"}, {})


def test_invalid_studio_config_is_loud(native, monkeypatch):
    from app.registry import Registry
    reload_settings(monkeypatch, DEVICE="mps", DEV_STUB="1", STORY_NATIVE_ROOT=str(native), PROVIDERS="chatterbox")
    with pytest.raises(RuntimeError):
        Registry()


def test_probe_incomplete_resources_are_reported_without_loading(native, tmp_path):
    import subprocess
    from pathlib import Path
    probe = Path(__file__).resolve().parents[2] / "scripts/probe_native.py"
    out = tmp_path / "run"
    p = subprocess.run([sys.executable, "-IB", str(probe), "acestep", "--resources", str(native),
                        "--output", str(out)], text=True, capture_output=True)
    assert p.returncode == 1
    assert "missing native Python" in p.stderr or "Apple Silicon" in p.stderr
    assert not (out / "passed.json").exists()


def test_probe_never_overwrites_a_take(native, tmp_path):
    import subprocess
    from pathlib import Path
    probe = Path(__file__).resolve().parents[2] / "scripts/probe_native.py"
    out = tmp_path / "run"
    out.mkdir()
    original = out / "take.wav"
    original.write_bytes(b"previous")
    p = subprocess.run([sys.executable, "-IB", str(probe), "chatterbox", "--resources", str(native),
                        "--output", str(out)], text=True, capture_output=True)
    assert p.returncode != 0 and "new output" in p.stderr
    assert original.read_bytes() == b"previous"


def test_never_spawn_after_shutdown(native):
    np.STOPPING.set()
    try:
        with pytest.raises(RuntimeError, match="stopping"):
            np.generate_once("acestep", GenerateRequest("test", Capability.MUSIC), native, native)
    finally:
        np.STOPPING.clear()


def test_worker_failure_enters_cooldown_and_stops_queued_takes(native, monkeypatch):
    count = 0

    def fails(*args, **kwargs):
        nonlocal count
        count += 1
        raise np.LoadFailed("/private/fixture-path")

    p = np.NativeProcess("chatterbox", native)
    monkeypatch.setattr(np.NativeProcess, "unavailable_reason", lambda self: "")
    monkeypatch.setattr(np, "generate_once", fails)
    for _ in range(2):
        with pytest.raises(RuntimeError) as err:
            p.load()
            p.generate(GenerateRequest("hello", Capability.VOICE))
        assert "fixture-path" not in str(err.value)
    assert not p.available() and p.load_failure()
    assert count == 1
    p._load_failed_at -= 1000000
    assert p.available()


@pytest.mark.parametrize("damage", ["rate", "duration", "dit", "vae", "seed", "repository", "requested", "tampered", None])
def test_take_must_match_the_job_and_apple_components(native, damage):
    import hashlib

    from helpers import make_wav
    weights = np.manifest("acestep")
    data = make_wav(10 if damage != "duration" else .1, 48000 if damage != "rate" else 16000, channels=2)
    (native / "take.wav").write_bytes(data)
    checkpoint = dict(repository=weights["repository"], revision=weights["revision"],
                      verified_bytes=weights["total_bytes"], verified_files=len(weights["files"]))
    routes = dict(status="succeeded", text_encoder=["mlx-gpu"], dit=["mlx-gpu"], vae=["mlx-gpu"], steps=8)
    receipt = dict(provider="acestep", duration=10 if damage != "duration" else .1, sample_rate=48000,
                   seed=15, requested_seconds=10, status="succeeded", sha256=hashlib.sha256(data).hexdigest(),
                   execution=dict(last_generation=routes, checkpoints=checkpoint, requested_device="mps"))
    if damage in ("dit", "vae"):
        routes[damage] = ["cpu"]
    if damage == "seed":
        receipt["seed"] += 1
    if damage == "repository":
        checkpoint["repository"] = "wrong"
    if damage == "requested":
        receipt["requested_seconds"] = 11
    if damage == "tampered":
        receipt["sha256"] = "0" * 64
    job = dict(seed=15, seconds=10)
    if damage is not None:
        with pytest.raises(RuntimeError):
            np.accept("acestep", native, receipt, job)
    else:
        assert np.accept("acestep", native, receipt, job).audio == data


def test_metal_required_on_boot(native, monkeypatch):
    import subprocess

    def fake_run(args, **kwargs):
        assert args[0].endswith("/backend/venv/chatterbox-native/bin/python")
        assert kwargs["env"]["HF_HUB_OFFLINE"] == "1"
        return subprocess.CompletedProcess(args, 1)

    monkeypatch.setattr(np.subprocess, "run", fake_run)
    monkeypatch.setattr(np.NativeProcess, "_files_issue", lambda self: "")
    p = np.NativeProcess("chatterbox", native)
    p.check_runtime()
    assert "preflight" in p.unavailable_reason()
    assert not p.available()


@pytest.mark.parametrize("key,flag", [("chatterbox","CHATTERBOX_REQUIRE_MPS"),
                                       ("chatterbox","PYTORCH_MPS_LOW_WATERMARK_RATIO"),
                                       ("acestep","ACESTEP_REQUIRE_MLX"),
                                       ("moss-sfx-mlx","MOSS_REQUIRE_MLX"),
                                       ("acestep","ACESTEP_MODEL"),
                                       ("acestep","ACESTEP_LM_MODEL"),
                                       ("acestep","ACESTEP_BACKEND")])
def test_profile_cannot_turn_off_native_checks(native, monkeypatch, key, flag):
    import re
    from pathlib import Path
    read = Path.read_text
    monkeypatch.setattr(Path, "read_text", lambda p: re.sub(rf"(?m)^{flag}=.*$", flag + "=mismatch", read(p)))
    with pytest.raises(RuntimeError):
        np.worker_env(key, native, native)


@pytest.mark.parametrize("seed", [-1, 2**80, True, 0.4])
def test_seed_bounds_before_spawn(seed):
    with pytest.raises(ValueError):
        np.request_json("acestep", GenerateRequest("breeze", Capability.MUSIC, seed=seed))


def test_apple_music_must_use_staged_mlx_for_all_components():
    stages = dict(status="succeeded", text_encoder=["mlx-gpu"], dit=["mlx-gpu"], vae=["mlx-gpu"], steps=8)
    assert np.observed("acestep", stages)
    for name in ("text_encoder", "dit", "vae"):
        for route in ([], ["cpu"], ["pytorch-mps"]):
            assert not np.observed("acestep", {**stages, name: route})
    assert not np.observed("acestep", {**stages, "steps": 7})


def test_voice_and_moss_require_every_component():
    voice = {"status": "succeeded", "t3": "mps", "s3gen": "mps"}
    assert np.observed("chatterbox", voice)
    assert not np.observed("chatterbox", {**voice, "t3": "cpu"})
    assert not np.observed("chatterbox", {**voice, "s3gen": "cpu"})
    effects = {"status": "succeeded", "text_encoder": ["mlx-gpu"], "dit": ["mlx-gpu"], "vae": ["mlx-gpu"]}
    assert np.observed("moss-sfx-mlx", effects)
    assert not np.observed("moss-sfx-mlx", {**effects, "text_encoder": []})
    assert not np.observed("moss-sfx-mlx", {**effects, "dit": ["mlx-cpu"]})


def test_mac_profile_memory_budget(native):
    assert np.worker_env("acestep", native, native)["ACESTEP_BACKEND"] == "mlx-staged"


@pytest.mark.parametrize("key", ["acestep", "chatterbox", "moss-sfx-mlx"])
def test_mps_cache_soft_target_is_local_to_chatterbox(native, monkeypatch, key):
    monkeypatch.setenv("PYTORCH_MPS_LOW_WATERMARK_RATIO", "0")
    monkeypatch.setenv("PYTORCH_MPS_HIGH_WATERMARK_RATIO", "0")
    env = np.worker_env(key, native, native)
    assert "PYTORCH_MPS_HIGH_WATERMARK_RATIO" not in env
    assert env.get("PYTORCH_MPS_LOW_WATERMARK_RATIO") == ("0.15" if key == "chatterbox" else None)
    assert env.get("PYTORCH_ENABLE_MPS_FALLBACK") == "0"


def test_memory_failure_keeps_private_numeric_samples(native, monkeypatch):
    import subprocess
    monkeypatch.setattr(np, "resources", lambda pid: {"pressure": 4, "rss": 0, "swap": 1})
    proc = subprocess.Popen([sys.executable, "-c", "import time;time.sleep(5)"])
    track = {}
    try:
        with pytest.raises(RuntimeError):
            np.supervise(proc, 3, track=track)
        assert track["peak"]["pressure"] == 4
        assert track["exit"] != 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_mlx_label_matches_actual_provider(native):
    from app.providers.acestep_mlx import AceMlxProvider
    provider = np.NativeProcess("acestep", native)
    assert (provider.name, provider.license) == (AceMlxProvider.name, AceMlxProvider.license)


@pytest.mark.parametrize("error", [TimeoutError, RuntimeError])
@pytest.mark.parametrize("loaded", [True, False])
def test_supervision_failure_before_load_triggers_cooldown(native, monkeypatch, error, loaded):
    from types import SimpleNamespace
    (native / "backend/models").mkdir(parents=True)
    attempts = []

    def spawn(*args, cwd, **kwargs):
        attempts.append(True)
        if loaded:
            (cwd / "loaded").touch()
        return SimpleNamespace(pid=1, returncode=-15)

    def limited(*args, **kwargs):
        raise error("memory limit")

    provider = np.NativeProcess("chatterbox", native)
    monkeypatch.setattr(np.NativeProcess, "_files_issue", lambda self: "")
    monkeypatch.setattr(np.subprocess, "Popen", spawn)
    monkeypatch.setattr(np, "supervise", limited)
    monkeypatch.setattr(np, "resources", lambda pid: {"pressure": 1, "swap": 0})
    for _ in range(2):
        with pytest.raises((RuntimeError, TimeoutError)):
            provider.generate(GenerateRequest("hello", Capability.VOICE))
    assert provider.available() is loaded
    assert len(attempts) == (2 if loaded else 1)


def test_missing_rss_must_not_silently_be_zero(native, monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr(np.subprocess, "check_output", lambda *a, **k: "used = 3.3M\n1\n")
    monkeypatch.setattr(np.subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=1, stdout=""))
    with pytest.raises(RuntimeError, match="RSS"):
        np.resources(10)


def test_no_stale_take_if_monitor_misses_worker_exit(native, monkeypatch):
    from types import SimpleNamespace
    polls = iter([None, 0, 0, 0])
    proc = SimpleNamespace(pid=10, poll=lambda: next(polls), returncode=0)
    baseline = {"rss": 10, "swap": 0, "pressure": 1}

    def resources(pid):
        if pid == 10:
            raise RuntimeError("missing RSS")
        return baseline

    monkeypatch.setattr(np, "resources", resources)
    assert np.supervise(proc, 3, baseline)["exit"] == 0


@pytest.mark.parametrize(("error", "reason"), [(RuntimeError, "runtime"), (ValueError, "input"),
                                                (OSError, "files"), (ZeroDivisionError, "unexpected")])
def test_failure_evidence_never_publishes_prompt_or_paths(native, monkeypatch, error, reason):
    from app import native_worker

    def fail(pid):
        raise error("private text at /private/voice-recording.wav")

    monkeypatch.chdir(native)
    monkeypatch.setattr(native_worker, "_run", fail)
    with pytest.raises(error):
        native_worker.run(42)
    assert (native / "failure").read_text() == reason
    assert "private" not in str(np.worker_failure("acestep", native, 1))


def test_silent_audio_failure_is_actionable(native, monkeypatch):
    from app import native_worker
    from app.providers.base import SilentOutputError

    def fail(pid):
        raise SilentOutputError("private text")

    monkeypatch.chdir(native)
    monkeypatch.setattr(native_worker, "_run", fail)
    with pytest.raises(SilentOutputError):
        native_worker.run(42)
    assert "silent" in str(np.worker_failure("acestep", native, 1))
    assert "Try a new take." in str(np.worker_failure("acestep", native, 1))
    assert "private" not in str(np.worker_failure("acestep", native, 1))
    (native / "failure").write_text("private")
    assert "private" not in str(np.worker_failure("acestep", native, 1))
    (native / "failure").write_text("private text at /private/voice-recording.wav")
    assert "private" not in str(np.worker_failure("acestep", native, 1))


def test_zero_cfg_is_rejected_before_spawning_on_apple(native):
    provider = np.NativeProcess("chatterbox", native)
    assert next(p for p in provider.params() if p.name == "cfg_weight").minimum == .01
    with pytest.raises(ValueError, match="cfg_weight"):
        np.request_json("chatterbox", GenerateRequest("test", Capability.VOICE, params={"cfg_weight": 0}))


def test_mac_music_allows_fractional_editor_length(native):
    import json

    from app.main import _validate_params
    provider = np.NativeProcess("acestep", native)
    params = {}
    seconds = _validate_params(provider, 8.5, params)
    assert seconds == 8.5
    assert json.loads(np.request_json("acestep", GenerateRequest("rain", Capability.MUSIC, seconds=seconds,
                                                                params=params)))["seconds"] == 8.5


@pytest.mark.parametrize(("key", "kind", "seed", "failure", "exit_code", "expected"), [
    ("moss-sfx-mlx", Capability.SFX, None, "silent", 1, 2),
    ("moss-sfx-mlx", Capability.SFX, 0, "silent", 1, 1),
    ("moss-sfx-mlx", Capability.SFX, 123, "silent", 1, 1),
    ("moss-sfx-mlx", Capability.SFX, None, "silent", -15, 1),
    ("moss-sfx-mlx", Capability.SFX, None, "runtime", 1, 1),
    ("moss-sfx-mlx", Capability.SFX, None, "files", 1, 1),
    ("moss-sfx-mlx", Capability.SFX, None, "input", 1, 1),
    ("moss-sfx-mlx", Capability.SFX, None, "private", 1, 1),
    ("chatterbox", Capability.VOICE, None, "silent", 1, 1),
    ("acestep", Capability.MUSIC, None, "silent", 1, 1),
])
def test_only_silent_unseeded_moss_gets_one_fresh_attempt(
        native, monkeypatch, key, kind, seed, failure, exit_code, expected):
    import json
    from types import SimpleNamespace

    (native / "backend/models").mkdir(parents=True)
    attempts = []

    def spawn(*args, cwd, stdin, **kwargs):
        attempts.append((cwd, json.load(stdin)))
        (cwd / "loaded").touch()
        (cwd / "failure").write_text(failure)
        return SimpleNamespace(pid=1, returncode=exit_code)

    monkeypatch.setattr(np.subprocess, "Popen", spawn)
    monkeypatch.setattr(np, "supervise", lambda *a, **k: None)
    monkeypatch.setattr(np, "resources", lambda pid: {"pressure": 1, "swap": 0})
    monkeypatch.setattr(np.secrets, "randbits", lambda bits: 2**bits - 1)
    provider = np.NativeProcess(key, native)
    request = GenerateRequest("knock", kind, seed=seed)
    with pytest.raises(RuntimeError, match="stopped") as error:
        provider.generate(request)
    assert "private" not in str(error.value)
    assert provider.execution is None and request.seed == seed
    assert len(attempts) == len({p for p, _ in attempts}) == expected
    assert len({job["seed"] for _, job in attempts}) == expected
    assert all(not path.exists() and 0 <= job["seed"] < 2**31 for path, job in attempts)
    if seed is not None:
        assert attempts[0][1]["seed"] == seed


@pytest.mark.parametrize("first_silent", [True, False])
def test_moss_reports_silent_retry_and_shares_deadline(native, monkeypatch, first_silent):
    times = [100.0]
    calls = []
    result = object()

    def generate(key, req, root, work, *, budget):
        calls.append((req.seed, budget.deadline))
        times[0] += 80
        if first_silent and len(calls) == 1:
            raise np.WorkerSilent("silent")
        return result, {"execution": {"last_generation": {"status": "succeeded"}}}

    provider = np.NativeProcess("moss-sfx-mlx", native)
    monkeypatch.setattr(np, "generate_once", generate)
    monkeypatch.setattr(np, "time", type("Clock", (), {"monotonic": lambda: times[0]}))
    assert provider.generate(GenerateRequest("knock", Capability.SFX)) is result
    assert provider.execution["silent_retries"] == int(first_silent)
    assert provider.execution["last_generation"]["status"] == "succeeded"
    assert [value for _, value in calls] == ([1000, 1000] if first_silent else [1000])


def test_moss_expired_deadline_does_not_retry(native, monkeypatch):
    from app.providers.base import SilentOutputError
    calls = []

    def fail(*args, **kwargs):
        calls.append(True)
        raise np.WorkerSilent("silent")

    provider = np.NativeProcess("moss-sfx-mlx", native)
    monkeypatch.setattr(np, "generate_once", fail)
    monkeypatch.setattr(np, "time", type("Clock", (), {"monotonic": lambda: 901 * len(calls)}))
    with pytest.raises(SilentOutputError):
        provider.generate(GenerateRequest("knock", Capability.SFX))
    assert len(calls) == 1 and provider.execution is None


def test_validation_error_in_parent_does_not_retry(native, monkeypatch):
    from app.providers.base import SilentOutputError
    calls = []

    def fail(*a, **kw):
        calls.append(True)
        raise SilentOutputError("parent rejected WAV")

    monkeypatch.setattr(np, "generate_once", fail)
    with pytest.raises(SilentOutputError):
        np.NativeProcess("moss-sfx-mlx", native).generate(GenerateRequest("knock", Capability.SFX))
    assert len(calls) == 1


@pytest.mark.parametrize("stop", ["shutdown", "preflight", "swap", "normal"])
def test_retry_observes_shutdown_and_cumulative_resource_limits(native, monkeypatch, stop):
    from types import SimpleNamespace
    (native / "backend/models").mkdir(parents=True)
    clock = [10.0]
    attempts = []
    budgets = []
    monkeypatch.setattr(np, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(np, "STOPPING", np.threading.Event())

    def resources(pid):
        if attempts:
            clock[0] += 840 if stop == "preflight" else 20
        swap = 100
        if attempts:
            swap += (3 if stop == "swap" else 1) * np.GIB
        return {"pressure": 1, "swap": swap, "rss": 500}

    def spawn(*args, cwd, **kwargs):
        attempts.append(True)
        clock[0] += 10
        (cwd / "loaded").touch()
        (cwd / "failure").write_text("silent")
        return SimpleNamespace(pid=1, returncode=1)

    def supervise(proc, timeout, before, **kwargs):
        budgets.append((timeout, kwargs["swap_baseline"]))
        clock[0] += 60
        if stop == "shutdown":
            np.STOPPING.set()

    monkeypatch.setattr(np, "resources", resources)
    monkeypatch.setattr(np.subprocess, "Popen", spawn)
    monkeypatch.setattr(np, "supervise", supervise)
    provider = np.NativeProcess("moss-sfx-mlx", native)
    expected_error = np.WorkerSilent if stop in ("shutdown", "normal") else (RuntimeError, TimeoutError)
    with pytest.raises(expected_error):
        provider.generate(GenerateRequest("knock", Capability.SFX))
    assert provider.execution is None and not provider.load_failure()
    assert len(attempts) == (2 if stop == "normal" else 1)
    assert budgets == ([(890, 100), (800, 100)] if stop == "normal" else [(890, 100)])


def test_cumulative_swap_increase_reaps_second_worker(native, monkeypatch):
    import subprocess
    sample = {"rss": 10, "swap": 3 * np.GIB, "pressure": 1}
    monkeypatch.setattr(np, "resources", lambda pid: sample)
    proc = subprocess.Popen([sys.executable, "-c", "import time;time.sleep(5)"])
    try:
        with pytest.raises(RuntimeError, match="memory limit"):
            np.supervise(proc, .2, sample, swap_baseline=10)
        assert proc.poll() is not None
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
