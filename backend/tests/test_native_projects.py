"""Real HTTPS, catalog, gateway and active model service. No actual inference in CI."""
from __future__ import annotations

import getpass
import os
import runpy
import secrets
import select
import shutil
import socket
import ssl
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[2]


def certificate(folder):
    key, cert = folder / "tls.key", folder / "tls.pem"
    config = folder / "tls.cnf"
    config.write_text(
        "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=leaf\n[dn]\nCN=127.0.0.1\n"
        "[leaf]\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n"
        "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
    )
    def openssl(*args):
        subprocess.run(["openssl", *args], cwd=folder, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # A browser can trust the issuing CA without the server shipping its root
    # in the TLS chain. The launcher's readiness check sees only the leaf.
    openssl("req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1", "-subj", "/CN=Story Test CA",
            "-keyout", "issuer.key", "-out", "issuer.pem")
    openssl("req", "-new", "-nodes", "-newkey", "rsa:2048", "-config", str(config), "-keyout", str(key),
            "-out", "leaf.csr")
    openssl("x509", "-req", "-in", "leaf.csr", "-CA", "issuer.pem", "-CAkey", "issuer.key", "-set_serial", "2",
            "-days", "1", "-extfile", str(config), "-extensions", "leaf", "-out", str(cert))
    key.chmod(0o600)
    return cert, key


@pytest.fixture
def installation(tmp_path, monkeypatch):
    root = tmp_path.resolve()
    scripts = root / "scripts"
    scripts.mkdir()
    for name in ("native_projects.py", "native_catalog.py", "native_studio.py"):
        shutil.copyfile(ROOT / "scripts" / name, scripts / name)
    app = root / "backend/app"
    shutil.copytree(ROOT / "backend/app", app, ignore=shutil.ignore_patterns("__pycache__"))
    (root / "backend/venv").mkdir()
    (root / "backend/models").mkdir()
    # Keep the actual lifespan, native descriptors, one-use relays and admission
    # rules. Only this disposable checkout omits the three Mac hardware probes.
    with (app / "providers/native_process.py").open("a") as f:
        f.write("\nNativeProcess._files_issue = lambda self: ''\nNativeProcess.check_runtime = lambda self: None\n")
    with (app / "main.py").open("a") as f:
        f.write("""
import os
assert not {"API_KEY", "HF_TOKEN", "ELEVENLABS_API_KEY", "HTTPS_PROXY", "UPSTREAMS"}.intersection(os.environ)
assert os.environ["DEV_STUB"] == os.environ["ALLOW_CLOUD_DEFAULT"] == "0"
assert os.environ["STORY_ORIGIN"].startswith("https://127.0.0.1:")
assert os.environ["STORY_CATALOG"].endswith("/private/catalog.sqlite3")
assert os.environ["DATA_DIR"].endswith("/media")
@app.middleware("http")
async def note_test_port(request, call_next):
    from pathlib import Path
    Path("test-port").write_text(str(request.url.port))
    return await call_next(request)
""")
    dist = root / "frontend/dist"
    (dist / "assets").mkdir(parents=True)
    for name in ("story-worker.js", "favicon.svg", "assets/index-a.js", "assets/index-a.css", "secret"):
        (dist / name).write_text(name)
    (dist / "index.html").write_text('<script src="/assets/index-a.js"></script><link href="/assets/index-a.css">')
    cert, key = certificate(root)
    with socket.socket() as web:
        web.bind(("127.0.0.1", 0))
        port = web.getsockname()[1]
    origin = f"https://127.0.0.1:{port}"
    store = runpy.run_path(str(scripts / "native_catalog.py"))["account_store"]
    password = secrets.token_urlsafe(24)
    with monkeypatch.context() as m:
        m.setattr(sys, "stdin", SimpleNamespace(isatty=lambda: True))
        m.setattr("builtins.input", lambda _: "director")
        m.setattr(getpass, "getpass", lambda _: password)
        with store(root / "library", origin, initialize=True):
            pass
    args = [sys.executable, "-IB", str(scripts / "native_projects.py"), "--data", str(root / "library"),
            "--resources", str(root), "--port", str(port), "--cert", str(cert), "--key", str(key)]
    return SimpleNamespace(root=root, cert=cert, key=key, origin=origin, args=args, password=password)


@contextmanager
def service(site):
    env = dict(os.environ, HTTPS_PROXY="ignored", HF_TOKEN="ignored", ELEVENLABS_API_KEY="ignored", API_KEY="ignored",
               STORY_CATALOG="ignored", STORY_ORIGIN="ignored", DEV_STUB="1", ALLOW_CLOUD_DEFAULT="1")
    with subprocess.Popen(site.args, cwd=site.root, env=env, stdout=subprocess.PIPE, text=True,
                          stdin=subprocess.DEVNULL) as child:
        try:
            assert select.select([child.stdout], [], [], 30)[0]
            assert child.stdout.readline().strip() == "PROJECTS_URL=" + site.origin + "/account"
            ctx = ssl.create_default_context(cafile=str(site.root / "issuer.pem"))
            with httpx.Client(base_url=site.origin, verify=ctx, trust_env=False) as client:
                yield client
        finally:
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=12)
        assert child.returncode == 0


def test_full_app_reopens_projects_and_requires_account(installation):
    site = installation
    for first in (True, False):
        with service(site) as client:
            for page in ("/", "/projects", "/account", "/settings", "/invitations"):
                response = client.get(page)
                assert response.status_code == 200 and "index-a.js" in response.text
                assert "frame-ancestors 'none'" in response.headers["content-security-policy"]
                # WebKit sends Origin: null on same-origin login with no-referrer.
                assert response.headers["referrer-policy"] == "same-origin"
            for asset in ("/story-worker.js", "/favicon.svg", "/assets/index-a.css"):
                assert client.get(asset).headers["cache-control"] == "no-cache"
            assert client.get("/api/health/ready").json()["ready"] is True
            for route in ("session", "models", "projects"):
                assert client.get("/api/v1/" + route).status_code == 401
            headers = {"Origin": site.origin}
            session = client.post("/api/v1/session", headers=headers, json={"login": "director", "password": site.password})
            assert session.status_code == 200
            assert session.json()["admin"] is True
            assert "secure" in session.headers["set-cookie"].lower()
            assert "no-store" in session.headers["cache-control"]
            headers["X-Story-Account"] = session.json()["id"]
            models = client.get("/api/v1/models", headers=headers).json()["providers"]
            assert {p["id"] for p in models} == {"acestep", "chatterbox", "moss-sfx-mlx"}
            assert all(p["available"] and not p["remote"] for p in models)
            if first:
                result = client.post("/api/v1/projects", headers=headers, json={"title": "A rehearsal"})
                assert result.is_success and result.json()["role"] == "owner"
            listing = client.get("/api/v1/projects", headers=headers)
            assert listing.is_success and "A rehearsal" in listing.text
            assert client.delete("/api/v1/session", headers=headers).status_code == 204
            assert client.get("/api/v1/projects", headers=headers).status_code == 401


def test_https_shell_boundaries_and_private_worker(installation):
    site = installation
    with service(site) as client:
        for route in ("/secret", "/api/docs", "/api/_story/v1/models", "/api/openapi.json", "/api/redoc"):
            assert client.get(route).status_code == 404
        for key, value in (("host", "other.invalid"), ("origin", "https://other.invalid"),
                           ("sec-fetch-site", "same-site"), ("sec-fetch-site", "cross-site"),
                           ("X-Story-Relay", "forged"), ("X-Story-Service", "native"), ("X-Studio-Token", "forged")):
            assert client.get("/api/health", headers={key: value}).status_code == 403
        assert client.post("/api/v1/session", json={}).status_code == 403
        assert client.post("/api/v1/session", json={}, headers=[
            ("origin", site.origin), ("origin", site.origin)]).status_code == 403
        port = int((site.root / "test-port").read_text())
        with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False) as model:
            for route in ("/v1/models", "/v1/session", "/_story/v1/storage", "/docs"):
                assert model.get(route).status_code == 403
            for header in ("cookie", "authorization"):
                assert model.get("/_story/v1/models", headers={header: "anything"}).status_code == 403
            assert model.get("/_story/v1/models").status_code == 401
    with pytest.raises(OSError):
        socket.create_connection(("127.0.0.1", port), timeout=1)


def test_project_mode_requires_private_tls_and_stable_origin(installation):
    for flags in (["--port", "0"], ["--port", "443"], ["--port", "65536"]):
        result = subprocess.run([*installation.args, *flags], stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
        assert result.returncode and b"PROJECTS_URL=" not in result.stdout
    installation.key.chmod(0o644)
    result = subprocess.run(installation.args, stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
    assert result.returncode and b"private" in result.stderr.lower()


@pytest.mark.asyncio
async def test_reopening_browser_cannot_cache_a_failed_discovery():
    import asyncio

    studio = runpy.run_path(str(ROOT / "scripts/native_studio.py"))
    started = asyncio.Event()

    class Server:
        should_exit = False
        started = False

        async def serve(self, *, sockets):
            started.set()
            self.should_exit = True

        def stop(self):
            self.should_exit = True

    # A reconnecting tab can contact the fixed port as soon as it listens.
    # Do not serve a health or model request during the worker's long preflight.
    control, child = socket.socketpair()
    with control, child, socket.socket() as web, socket.socket() as model:
        model.bind(("127.0.0.1", 0))
        server = Server()
        task = asyncio.create_task(studio["supervise"](server, web, model, control, "", False))
        try:
            await asyncio.sleep(0.05)
            assert not started.is_set()
            model.listen()
            await asyncio.wait_for(started.wait(), 2)
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, 2)
