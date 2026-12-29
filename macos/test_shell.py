"""Use the built login page with its real signed-out gateway on disposable local HTTPS."""
import hashlib
import os
import socket
import sys
import tempfile
import threading
import time
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT.parent
sys.path[:0] = [str(ROOT), str(SOURCE / "backend"), str(SOURCE / "scripts")]


def run():
    import native_projects
    import native_studio
    from test_window import certificate, window

    os.umask(0o077)
    assets = native_studio.public_assets()
    with tempfile.TemporaryDirectory(prefix=".build-", dir=ROOT) as temp, socket.socket() as listener, socket.socket() as unused:
        folder = Path(temp)
        listener.bind(("127.0.0.1", 0))
        unused.bind(("127.0.0.1", 0))
        host = "127.0.0.1:" + str(listener.getsockname()[1])
        origin = "https://" + host
        cert, ctx = certificate(folder, "loopback")
        launch = {k: v for k, v in os.environ.items() if k in
                  {"HOME", "TMPDIR", "PATH", "USER", "LOGNAME", "LANG"}}
        os.environ.clear()
        os.environ.update(native_studio.environment(folder, folder / "data", native_studio.PROVIDERS),
                          STORY_ORIGIN=origin, STORY_CATALOG=str(folder / "empty.sqlite3"),
                          UPSTREAMS="native=http://127.0.0.1:" + str(unused.getsockname()[1]))
        from app import catalog
        catalog.migrate(Path(os.environ["STORY_CATALOG"]))
        app = native_projects.projects(host, assets)
        seen = []

        @app.middleware("http")
        async def record(request, call_next):
            response = await call_next(request)
            path = request.scope["path"]
            seen.append((path if path in assets | {"/account", "/api/v1/session"} else "other",
                         response.status_code))
            return response

        config = uvicorn.Config(app, access_log=False, log_level="warning", proxy_headers=False, ws="none")
        config.load()
        config.ssl = ctx
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(0.05)
            assert server.started
            report = window(origin + "/account", cert, True, env=launch)
            print("Public shell", sorted(seen))
            assert all(report[k] for k in ("serviceWorker", "activated", "indexedDB", "locks"))
            assert ("/api/v1/session", 401) in seen
            assert ("/story-worker.js", 200) in seen
            print("Public shell worker SHA-256", hashlib.sha256((native_studio.DIST / "story-worker.js").read_bytes()).hexdigest())
        finally:
            server.should_exit = True
            thread.join(timeout=10)
            assert not thread.is_alive()
    print("Isolated signed-out shell passed.")


if __name__ == "__main__":
    run()
