#!/usr/bin/env python3
"""Run the signed-in Story Theater app and all three Apple models on loopback HTTPS."""
from __future__ import annotations

import argparse
import os
import re
import socket
import ssl
import stat
import sys
import threading
from pathlib import Path

from fastapi import FastAPI, Response
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parents[1]
if __name__ == "__main__":
    # Run under -I, even on the first start before the catalog exists.
    sys.path[:0] = [str(ROOT / "backend"), str(ROOT / "scripts")]

import native_studio as studio  # noqa: E402
from native_catalog import account_store  # noqa: E402

RELAY = re.compile(r"/_story/v1/(?:models|jobs(?:/[0-9a-f]{32})?|audio/(?:speech|sfx|music))")


def worker():
    from app.main import app

    @app.middleware("http")
    async def private_routes(request, call_next):
        # The existing account middleware redeems a one-use reference. Never
        # accept browser credentials or serve raw media on the model socket.
        if ("cookie" in request.headers or "authorization" in request.headers
                or not RELAY.fullmatch(request.scope["path"])):
            return Response(status_code=403)
        return await call_next(request)

    return app


def projects(host: str, assets: set[str]):
    from app import gateway

    shell = FastAPI(openapi_url=None)
    shell.mount("/api", gateway.app)
    shell.mount("/", StaticFiles(directory=studio.DIST))

    @shell.middleware("http")
    async def restrict(request, call_next):
        headers, method = request.headers, request.method
        path = request.scope["path"]
        origins = headers.getlist("origin")
        api = path.startswith("/api/")
        if (headers.getlist("host") != [host]
                or ((origins or method != "GET") and origins != [f"https://{host}"])
                or any(name in headers for name in ("x-story-relay", "x-story-service", studio.HEADER))
                or (api and headers.get("sec-fetch-site") in {"cross-site", "same-site"})):
            return Response(status_code=403)
        if api:
            if (method not in {"GET", "POST", "PUT", "DELETE"}
                    or not (path.startswith("/api/v1/") or path in {"/api/health", "/api/health/ready"})):
                return Response(status_code=404)
        elif method == "GET" and path in studio.SHELL:
            request.scope["path"] = "/index.html"
        elif method != "GET" or path not in assets:
            return Response(status_code=404)
        response = await call_next(request)
        # Only versioned public assets belong in the offline editor cache.
        response.headers["Cache-Control"] = "no-store" if api else "no-cache"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        # WebKit needs the same-origin referrer policy to send a verifiable
        # Origin on sign-in and other authenticated writes.
        response.headers["Referrer-Policy"] = "same-origin"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; "
            "style-src 'self' 'unsafe-inline'; media-src 'self' blob:; worker-src 'self' blob:"
        )
        return response

    return shell


def check_tls(cert: Path, key: Path) -> None:
    try:
        info = key.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or info.st_nlink != 1):
            raise SystemExit("Use a private TLS key owned by this user, with mode 0600.")
        # Refuse unusable pairs before prompting for a new administrator.
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(cert, key, password=b"")
    except OSError:
        raise SystemExit("Check the HTTPS certificate and its private key.") from None


def launch(args, *, on_ready=None):
    if not 1024 <= args.port <= 65535:
        raise SystemExit("Choose a fixed HTTPS port between 1024 and 65535.")
    assets = studio.public_assets()
    resources = args.resources.resolve()
    if not all((resources / "backend" / name).is_dir() for name in ("venv", "models")):
        raise SystemExit("--resources must contain backend/venv and backend/models.")
    check_tls(args.cert, args.key)
    host = f"{studio.HOST}:{args.port}"
    origin = "https://" + host
    with socket.socket() as web, socket.socket() as model:
        # Refuse a port collision. An automatic fallback would orphan the
        # browser's local drafts, service worker and project downloads.
        web.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            web.bind((studio.HOST, args.port))
        except OSError:
            raise SystemExit("The local project port is unavailable. Close the other instance first.") from None
        model.bind((studio.HOST, 0))
        with account_store(args.data, origin, initialize=args.initialize) as path:
            env = studio.environment(resources, args.data.absolute() / "media", studio.PROVIDERS)
            env.update(STORY_CATALOG=str(path), STORY_ORIGIN=origin)
            os.environ.clear()
            os.environ.update(env, UPSTREAMS=f"native=http://{studio.HOST}:{model.getsockname()[1]}")
            studio.run_services(web, model, env, projects(host, assets), __file__, origin + "/", args.open,
                                tls=(args.cert, args.key), on_ready=on_ready)


def run_worker(fd):
    with socket.socket(fileno=fd) as listener:
        if (listener.getsockname()[0] != studio.HOST or os.getpgrp() != os.getpid()
                or not os.environ.get("STORY_CATALOG") or not os.environ.get("STORY_ORIGIN")):
            raise SystemExit("Invalid private listener.")
        from app.providers.native_process import STOPPING

        threading.Thread(target=studio.watch_parent, args=(STOPPING,), daemon=True).start()
        studio.StudioServer(worker(), STOPPING.set).run(sockets=[listener])


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:2] == ["--worker"]:
        run_worker(int(sys.argv[2]))
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("--resources", type=Path, required=True, help="Checkout with backend/venv and backend/models")
        parser.add_argument("--data", type=Path, required=True, help="Private project store, separate from Studio")
        parser.add_argument("--initialize", action="store_true", help="Create a new store and prompt for the first login")
        parser.add_argument("--port", type=int, default=8743)
        parser.add_argument("--cert", type=Path, required=True, help="PEM certificate for 127.0.0.1")
        parser.add_argument("--key", type=Path, required=True, help="Private matching PEM key")
        parser.add_argument("--open", action="store_true", help="Open Account in the default browser")
        launch(parser.parse_args())
