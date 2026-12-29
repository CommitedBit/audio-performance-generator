"""Exercise the real gateway and launcher with a disposable loopback model."""
from __future__ import annotations

import errno
import os
import runpy
import select
import shutil
import signal
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/native_studio.py"
MODEL = """
import os
from pathlib import Path

from fastapi import FastAPI, Request

app = FastAPI()
data = Path(os.environ["DATA_DIR"])
assert os.environ["DEVICE"] == "mps"
assert os.environ["DEV_STUB"] == os.environ["MODEL_IDLE_TIMEOUT"] == "0"
assert os.environ["MAX_CONCURRENT_JOBS"] == os.environ["HF_HUB_OFFLINE"] == "1"
assert Path(os.environ["STORY_NATIVE_ROOT"]).is_absolute()
assert not {"STORY_CATALOG", "STORY_ORIGIN", "ELEVENLABS_API_KEY", "HF_TOKEN", "API_KEY",
            "HTTPS_PROXY", "UPSTREAMS"}.intersection(os.environ)

@app.get("/v1/models")
def models(request: Request):
    (data / "worker").write_text(str(request.url.port))
    (data / "worker.pid").write_text(str(os.getpid()))
    return {"providers": [{"id": "acestep", "available": True, "capability": "music"}]}

@app.post("/v1/audio/music")
def music():
    (data / "audio" / ("b" * 32 + ".wav")).write_bytes(b"private test recording")
    return {"id": "a" * 32}

@app.get("/v1/jobs/{job_id}")
def job(job_id: str):
    return {"id": job_id, "audio_id": "b" * 32}
"""


@pytest.fixture
def studio(tmp_path):
    script = tmp_path / "scripts/native_studio.py"
    script.parent.mkdir()
    shutil.copyfile(SCRIPT, script)
    app = tmp_path / "backend/app"
    shutil.copytree(ROOT / "backend/app", app, ignore=shutil.ignore_patterns("__pycache__"))
    (app / "main.py").write_text(MODEL)
    dist = tmp_path / "frontend/dist"
    (dist / "assets").mkdir(parents=True)
    for name in ("index.html", "story-worker.js", "favicon.svg", "assets/index-test.js", "assets/index-test.css"):
        (dist / name).write_text(name)
    (dist / "index.html").write_text('<script src="/assets/index-test.js"></script><link href="/assets/index-test.css">')
    (dist / "secret").write_text("private")
    (dist / "assets/index-link.js").symlink_to(script)
    (tmp_path / "backend/venv").mkdir()
    (tmp_path / "backend/models").mkdir()
    return [sys.executable, "-I", str(script), "--resources", str(tmp_path)]


def test_studio_limits_public_routes_and_protects_model(studio, tmp_path):
    env = dict(os.environ, STORY_CATALOG="ignored", STORY_ORIGIN="ignored", API_KEY="ignored",
               HF_TOKEN="ignored", HTTPS_PROXY="ignored", ELEVENLABS_API_KEY="ignored")
    with subprocess.Popen([*studio, "--providers", "acestep"], stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, env=env) as process:
        try:
            assert select.select([process.stdout], [], [], 20)[0], "no launch response"
            line = process.stdout.readline().strip()
            assert line.startswith("STUDIO_URL=http://127.0.0.1:") and line.endswith("/")
            url = line.split("=", 1)[1]
            origin = {"Origin": url.rstrip("/")}
            with httpx.Client(base_url=url, trust_env=False) as client:
                assert "index-test.js" in client.get("/settings").text
                assert client.get("/index.html").headers["cache-control"] == "no-cache"
                assert client.get("/assets/index-test.js").text == "assets/index-test.js"
                assert client.get("/story-worker.js").headers["cache-control"] == "no-cache"
                assert client.get("/api/health").json()["upstreams"] == {"native": "up"}
                assert client.get("/api/health/ready").json()["ready"] is True
                assert client.get("/api/v1/session").status_code == 404
                models = client.get("/api/v1/models")
                assert models.json()["defaults"]["music"] == "acestep"
                assert models.headers["cache-control"] == "no-store"
                for path in ("/secret", "/assets/index-link.js", "/%2e%2e/scripts/native_studio.py",
                             "/docs", "/api/docs", "/api/openapi.json", "/api/v1/storage",
                             "/api/v1/projects", "/api/v1/jobs/native:.."):
                    assert client.get(path).status_code == 404, path
                assert client.get("/", headers={"Host": "other.test"}).status_code == 403
                assert client.post("/api/v1/voices", headers=origin).status_code == 404
                for headers in ({}, {"Origin": "null"}, {"Origin": "http://localhost"},
                                {**origin, "Sec-Fetch-Site": "cross-site"},
                                {**origin, "X-Studio-Token": "forged"}):
                    assert client.post("/api/v1/audio/music", headers=headers,
                                       json={"prompt": "test"}).status_code == 403
                reply = client.post("/api/v1/audio/music", headers=origin, json={"prompt": "test"})
                assert reply.json() == {"id": "native:" + "a" * 32}
                data = tmp_path / "data/native-studio"
                assert data.stat().st_mode & 0o077 == 0
                job = client.get("/api/v1/jobs/" + reply.json()["id"]).json()
                audio = "/api/v1/audio/" + job["audio_id"]
                assert client.get(audio).content == b"private test recording"
                link = data / "audio" / ("c" * 32 + ".wav")
                link.symlink_to(tmp_path / "frontend/dist/secret")
                assert client.get("/api/v1/audio/" + link.stem).status_code == 404
                worker = "http://127.0.0.1:" + (data / "worker").read_text()
                assert client.get(worker + "/v1/models").status_code == 403
                assert client.get(worker + "/v1/models", headers={"X-Studio-Token": "bad"}).status_code == 403
                assert client.post(worker + "/v1/audio/music", headers=origin).status_code == 403
        finally:
            process.terminate()
            stdout, stderr = process.communicate(timeout=12)
        assert not stdout and worker not in stderr
        with httpx.Client(trust_env=False) as client, pytest.raises(httpx.ConnectError):
            client.get(worker + "/v1/models")


def test_live_model_does_not_qualify_missing_required_providers(studio):
    result = subprocess.run(studio, capture_output=True, text=True, timeout=20)
    assert result.returncode and "STUDIO_URL" not in result.stdout
    assert "ready" in result.stderr


def test_rejects_unknown_providers_and_foreign_data(studio, tmp_path):
    foreign = tmp_path / "existing-project"
    foreign.mkdir(mode=0o700)
    (foreign / "recording.wav").touch()
    for args, message in ((["--providers", "acestep,elevenlabs-voice"], "--providers"),
                          (["--data", str(foreign)], "private directory")):
        result = subprocess.run(studio + args, capture_output=True, text=True, timeout=10)
        assert result.returncode and "STUDIO_URL" not in result.stdout
        assert message in result.stderr
    assert [p.name for p in foreign.iterdir()] == ["recording.wav"]


def test_no_orphaned_worker_after_abrupt_gateway_exit(studio, tmp_path):
    with subprocess.Popen([*studio, "--providers", "acestep"], stdout=subprocess.PIPE, text=True) as process:
        try:
            assert select.select([process.stdout], [], [], 20)[0]
            assert process.stdout.readline().startswith("STUDIO_URL=")
            data = tmp_path / "data/native-studio"
            pid = int((data / "worker.pid").read_text())
            assert os.getpgid(pid) == pid
            process.kill()
            # Only the child can still hold the inherited stdout writer.
            if not select.select([process.stdout], [], [], 4)[0]:
                os.killpg(pid, signal.SIGTERM)
                pytest.fail("model service survived abrupt launcher exit")
        finally:
            process.terminate()
            process.wait(timeout=10)


def test_incomplete_frontend_cannot_announce_ready(studio, tmp_path):
    (tmp_path / "frontend/dist/assets/index-test.css").unlink()
    result = subprocess.run(studio, capture_output=True, text=True, timeout=10)
    assert "frontend/dist" in result.stderr
    assert result.returncode and "STUDIO_URL" not in result.stdout


def test_shutdown_blocks_queued_work_and_releases_group_lock(studio, tmp_path):
    import fcntl

    app = tmp_path / "backend/app"
    (app / "main.py").write_text(MODEL + """
import subprocess, sys, threading, time
from app.providers.native_process import STOPPING

def spawn(script):
    return subprocess.Popen([sys.executable, "-I", "-c", script], cwd=data,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

# The active process ending releases a lane while Uvicorn drains requests.
active = spawn("import time; open('active', 'w').close(); time.sleep(8)")
def queued():
    active.wait()
    (data / "queued").write_text("blocked" if STOPPING.is_set() else "started")

threading.Thread(target=queued, daemon=True).start()
# Simulate a generation descendant which outlives the worker's graceful exit.
holder = spawn("import fcntl, signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
               "lock = open('slot', 'w'); fcntl.flock(lock, fcntl.LOCK_EX); "
               "open('locked', 'w').close(); time.sleep(8)")
for _ in range(200):
    if (data / "active").exists() and (data / "locked").exists():
        break
    time.sleep(.01)
else:
    raise RuntimeError("synthetic jobs did not start")
""")
    with subprocess.Popen([*studio, "--providers", "acestep"], stdout=subprocess.PIPE, text=True) as process:
        try:
            assert select.select([process.stdout], [], [], 20)[0]
            assert process.stdout.readline().startswith("STUDIO_URL=")
        finally:
            process.terminate()
            process.wait(timeout=10)
    data = tmp_path / "data/native-studio"
    assert process.returncode == 0
    assert (data / "queued").read_text() == "blocked"
    with (data / "slot").open() as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)


@pytest.mark.parametrize("group", ["gone", "disappearing", "live", "inaccessible", "leader-stuck"])
def test_shutdown_eperm_requires_proof_of_absence(group):
    # Synthetic signals only. Keep even the probe independent of real PIDs.
    finish = runpy.run_path(str(SCRIPT))["finish_group"]
    calls = []

    def killpg(pid, sig):
        assert pid == 123
        calls.append(sig)
        if sig == signal.SIGKILL:
            raise PermissionError(errno.EPERM, "group kill denied")
        assert sig == 0
        if group == "inaccessible" or (group == "disappearing" and calls.count(0) == 1):
            raise PermissionError(errno.EPERM, "probe denied")
        if group != "live":
            raise ProcessLookupError(errno.ESRCH, "group gone")

    def wait(timeout):
        calls.append("wait")
        if group == "leader-stuck":
            raise subprocess.TimeoutExpired("worker", timeout)

    finish.__globals__.update(os=SimpleNamespace(killpg=killpg), select=SimpleNamespace(select=lambda *_: None),
                              time=SimpleNamespace(sleep=lambda _: None))
    child = SimpleNamespace(pid=123, wait=wait)
    if group in {"gone", "disappearing"}:
        finish(child, None)
    else:
        with pytest.raises(PermissionError, match="group kill denied"):
            finish(child, None)
    assert calls[:2] == [signal.SIGKILL, "wait"]
    if group != "leader-stuck":
        assert calls[2:] and set(calls[2:]) == {0}
    if group == "disappearing":
        assert calls.count(0) == 2
