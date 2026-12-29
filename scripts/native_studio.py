#!/usr/bin/env python3
"""Serve the built editor and native providers on a private Mac loopback origin.

Run with backend/.venv/bin/python, the base environment, not a model environment.
"""
from __future__ import annotations

import argparse
import asyncio
import errno
import os
import re
import secrets
import select
import signal
import socket
import ssl
import subprocess
import sys
import threading
import time
from contextlib import suppress
from pathlib import Path

import httpx
import uvicorn
from fastapi import FastAPI, Response
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "frontend/dist"
HOST = "127.0.0.1"
PROVIDERS = "acestep,chatterbox,moss-sfx-mlx"
HEADER = "X-Studio-Token"
JOB = r"v1/jobs/native:[0-9a-f]{32}"
API = {
    "GET": rf"health(?:/ready)?|v1/(?:session|models|voices|jobs|audio/[0-9a-f]{{32}})|{JOB}",
    "POST": r"v1/audio/(?:music|speech|sfx)",
    "DELETE": JOB,
}
SHELL = {"/", "/index.html", "/projects", "/settings", "/account", "/invitations"}


def environment(resources: Path, data: Path, providers: str) -> dict[str, str]:
    # Both processes import settings at module load. Do not inherit credentials,
    # proxy settings, account catalogs, or a previous test's provider choices.
    return {
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(data), "NO_PROXY": "*",
        "DATA_DIR": str(data), "DEVICE": "mps", "DEV_STUB": "0",
        "PROVIDERS": providers, "REQUIRED_PROVIDERS": providers,
        "MAX_CONCURRENT_JOBS": "1", "MODEL_IDLE_TIMEOUT": "0",
        "STORY_NATIVE_ROOT": str(resources), "CORS_ORIGINS": "",
        "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "ALLOW_CLOUD_DEFAULT": "0",
        "LOG_LEVEL": "WARNING",
    }


def private_store(path: Path) -> Path:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    marker = path / ".native-studio"
    if path.is_symlink() or path.stat().st_uid != os.getuid():
        raise SystemExit("Use an owned, private studio data directory.")
    if not any(path.iterdir()):
        path.chmod(0o700)
        marker.touch(exist_ok=False)
    if (path.stat().st_mode & 0o077 or not marker.is_file()
            or any((path / name).is_symlink() for name in ("audio", "voices", marker.name))):
        raise SystemExit("Use an empty, private directory or an existing native studio store.")
    return path.resolve()


def worker(token: str):
    from app.main import app

    @app.middleware("http")
    async def authenticate(request, call_next):
        supplied = request.headers.getlist(HEADER)
        if len(supplied) != 1 or not secrets.compare_digest(supplied[0].encode(), token.encode()):
            return Response(status_code=403)
        return await call_next(request)

    return app


def public_assets() -> set[str]:
    # Vite emits exactly one script and stylesheet. Serve only the files in
    # this build, never a stray file or a symlink under dist.
    index = DIST / "index.html"
    message = "Build frontend/dist first (npm run build in frontend)."
    if not index.is_file() or index.resolve() != index:
        raise SystemExit(message)
    assets = set(re.findall(r'"(/assets/[\w-]+\.(?:js|css))"', index.read_text()))
    if len(assets) != 2 or {Path(name).suffix for name in assets} != {".js", ".css"}:
        raise SystemExit(message)
    assets.update(("/favicon.svg", "/story-worker.js"))
    for name in assets:
        path = DIST / name[1:]
        if not path.is_file() or path.resolve() != path:
            raise SystemExit(message)
    return assets


def editor(host: str, token: str, assets: set[str]):
    from app import gateway, media_access

    # The no-accounts relay normally sends no credentials. Add the launch
    # credential only on the gateway's own requests, never in a URL or argv.
    upstream = media_access.upstream_request

    async def authenticated(*args, **kwargs):
        route, headers = await upstream(*args, **kwargs)
        return route, {**headers, HEADER: token}

    media_access.upstream_request = authenticated
    app = FastAPI(openapi_url=None)
    app.mount("/api", gateway.app)
    app.mount("/", StaticFiles(directory=DIST))

    @app.middleware("http")
    async def restrict(request, call_next):
        headers, method = request.headers, request.method
        path = request.scope["path"]
        origins = headers.getlist("origin")
        if (headers.getlist("host") != [host] or HEADER in headers
                or ((origins or method != "GET") and origins != [f"http://{host}"])
                or (path.startswith("/api/") and headers.get("sec-fetch-site") in {"cross-site", "same-site"})):
            return Response(status_code=403)
        if path.startswith("/api/"):
            if method not in API or not re.fullmatch(API[method], path[5:]):
                return Response(status_code=404)
            if method == "GET" and path.startswith("/api/v1/audio/"):
                # The legacy gateway accepts any extension and follows links.
                # A native take consists only of a WAV and its JSON sidecar.
                audio = gateway.settings.audio_dir
                matches = audio.glob(path.rsplit("/", 1)[1] + ".*")
                if audio.resolve() != audio or any(
                    p.is_symlink() or not p.is_file() or p.suffix not in {".wav", ".json"} for p in matches
                ):
                    return Response(status_code=404)
        elif method == "GET" and path in SHELL:
            request.scope["path"] = "/index.html"
        elif method != "GET" or path not in assets:
            return Response(status_code=404)
        response = await call_next(request)
        # The service worker rejects no-store for pinned public shell assets.
        response.headers["Cache-Control"] = "no-store" if path.startswith("/api/") else "no-cache"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; frame-ancestors 'none'; object-src 'none'; "
            "style-src 'self' 'unsafe-inline'; media-src 'self' blob:; worker-src 'self' blob:"
        )
        return response

    return app


class StudioServer(uvicorn.Server):
    def __init__(self, app, stop, *, tls=None):
        super().__init__(uvicorn.Config(
            app, host=HOST, proxy_headers=False, access_log=False, log_level="warning",
            ws="none", timeout_graceful_shutdown=2,
            ssl_certfile=str(tls[0]) if tls else None, ssl_keyfile=str(tls[1]) if tls else None,
        ))
        self.stop = stop

    def handle_exit(self, sig, frame):
        # Uvicorn drains HTTP requests before returning control to the caller.
        self.stop()
        super().handle_exit(sig, frame)


def listening(model):
    try:
        with socket.create_connection(model.getsockname(), timeout=0.2):
            return True
    except OSError:
        return False


async def supervise(server, web, model, control, url, launch_browser, *, tls=None, on_ready=None):
    # The account window reuses a fixed port. A returning tab can ask for
    # /health before discovery works and poison the readiness cache.
    deadline = time.monotonic() + 190
    while not listening(model):
        if server.should_exit:
            return
        if select.select([control], [], [], 0)[0] or time.monotonic() >= deadline:
            raise SystemExit("Native model service failed to start.")
        await asyncio.sleep(0.1)
    task = asyncio.create_task(server.serve(sockets=[web]))
    pending = None
    announced = False
    try:
        while not task.done() and not server.should_exit:
            if select.select([control], [], [], 0)[0] and not server.should_exit:
                raise SystemExit("Native model service stopped.")
            if pending is not None and pending.done():
                pending.result()
                break
            if not announced and server.started:
                verify = True
                if tls:
                    # The operator supplies the serving certificate, which may
                    # omit its issuer. Pin it for this probe and still verify IP.
                    verify = ssl.create_default_context(cafile=str(tls[0]))
                    verify.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
                async with httpx.AsyncClient(trust_env=False, verify=verify) as client:
                    ready = await client.get(url + "api/health/ready", timeout=15)
                if server.should_exit:
                    break
                if ready.status_code != 200 or ready.json().get("ready") is not True:
                    raise SystemExit("Native providers are not ready. Check local resources and --providers.")
                target = url + "account" if tls else url
                print(("PROJECTS_URL=" if tls else "STUDIO_URL=") + target, flush=True)
                print("Press Control-C in this terminal to stop the studio and its model jobs.", file=sys.stderr)
                announced = True
                if on_ready:
                    pending = asyncio.create_task(on_ready(target))
                elif launch_browser:
                    subprocess.run(["/usr/bin/open", target], check=False)
            await asyncio.sleep(0.2)
    finally:
        server.stop()
        server.should_exit = True
        if pending is not None and not pending.done():
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
        await task


def finish_group(child, control):
    # Never poll/wait the session leader until the last real signal. Even if
    # the leader exits early, its unreaped PID still pins our process group.
    select.select([control], [], [], 5)
    denied = None
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError as exc:
        # macOS can report EPERM for a group with only an unreaped leader.
        # Keep the failure unless wait and a later ESRCH prove it is gone.
        if exc.errno != errno.EPERM:
            raise
        denied = exc
    try:
        child.wait(timeout=5)
    except subprocess.TimeoutExpired as exc:
        if denied:
            raise denied from exc
        raise
    # Orphaned descendants are reaped by the OS. After wait we only probe,
    # never signal a potentially reused group.
    for _ in range(100):
        try:
            os.killpg(child.pid, 0)
        except ProcessLookupError:
            return
        except PermissionError as exc:
            if exc.errno != errno.EPERM:
                raise
            denied = denied or exc
        time.sleep(0.02)
    if denied:
        raise denied
    raise SystemExit("Native model process group did not finish shutdown.")


def launch(args):
    assets = public_assets()
    resources = args.resources.resolve()
    if not all((resources / "backend" / name).is_dir() for name in ("venv", "models")):
        raise SystemExit("--resources must contain backend/venv and backend/models.")
    names = args.providers.split(",")
    if len(names) != len(set(names)) or not set(names) <= set(PROVIDERS.split(",")):
        raise SystemExit(f"Choose distinct --providers from {PROVIDERS}.")
    os.umask(0o077)
    env = environment(resources, private_store(args.data), args.providers)
    os.environ.clear()
    os.environ.update(env)
    with socket.socket() as web, socket.socket() as model:
        web.bind((HOST, args.port))
        model.bind((HOST, 0))
        host = f"{HOST}:{web.getsockname()[1]}"
        os.environ["UPSTREAMS"] = f"native=http://{HOST}:{model.getsockname()[1]}"
        token = secrets.token_urlsafe(32)

        run_services(web, model, env, editor(host, token, assets), __file__, f"http://{host}/", args.open, token=token)


def run_services(web, model, env, app, worker_script, url, launch_browser, *, tls=None, token=None, on_ready=None):
    """The model service accepts only inherited sockets and private control input."""
    control, receiver = socket.socketpair()
    with control, receiver:
        def stop_worker():
            with suppress(OSError):
                control.shutdown(socket.SHUT_WR)

        server = StudioServer(app, stop_worker, tls=tls)

        # Uvicorn re-raises captured signals after shutdown. Keep control until
        # the model process group (including active generation) has stopped.
        def shutdown(*_):
            stop_worker()
            server.should_exit = True

        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, shutdown)
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        fd = model.fileno()
        with subprocess.Popen(
            [sys.executable, "-I", "-B", str(worker_script), "--worker", str(fd)], env=env,
            pass_fds=(fd,), stdin=receiver, start_new_session=True,
        ) as child:
            receiver.close()
            try:
                if token is not None:
                    control.sendall(token.encode() + b"\n")
                asyncio.run(supervise(server, web, model, control, url, launch_browser, tls=tls, on_ready=on_ready))
            finally:
                stop_worker()
                finish_group(child, control)


def watch_parent(stopping):
    # EOF covers both requested shutdown and abrupt launcher death. Close
    # admission before a dying generation releases its lane to the next job.
    with suppress(OSError):
        os.read(sys.stdin.fileno(), 1)
    stopping.set()
    os.killpg(os.getpid(), signal.SIGTERM)


if __name__ == "__main__":
    sys.path.insert(0, str(ROOT / "backend"))
    if sys.argv[1:2] == ["--worker"]:
        with socket.socket(fileno=int(sys.argv[2])) as listener:
            key = sys.stdin.buffer.readline().decode().strip()
            if listener.getsockname()[0] != HOST or not key or os.getpgrp() != os.getpid():
                raise SystemExit("Invalid private listener.")
            from app.providers.native_process import STOPPING

            threading.Thread(target=watch_parent, args=(STOPPING,), daemon=True).start()
            StudioServer(worker(key), STOPPING.set).run(sockets=[listener])
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("--resources", type=Path, required=True)
        parser.add_argument("--data", type=Path, default=ROOT / "data/native-studio")
        parser.add_argument("--port", type=int, default=0)
        parser.add_argument("--providers", default=PROVIDERS)
        parser.add_argument("--open", action="store_true")
        launch(parser.parse_args())
