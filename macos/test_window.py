"""Test only a new, disposable loopback service. This never opens a visible window."""
import contextlib
import http.server
import json
import os
import ssl
import subprocess
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent
APP = ROOT / "Story Theater.app/Contents/MacOS/StoryTheater"


def certificate(directory, label, san="IP:127.0.0.1"):
    conf = directory / (label + ".ini")
    conf.write_text(f"""[req]
prompt=no
distinguished_name=dn
x509_extensions=v3
[dn]
CN=127.0.0.1
[v3]
{("subjectAltName=" + san) if san else ""}
basicConstraints=critical,CA:FALSE
extendedKeyUsage=serverAuth
keyUsage=critical,digitalSignature,keyEncipherment
""")
    cert = directory / (label + ".pem")
    key = directory / (label + ".key")
    subprocess.run(["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                    "-days", "1", "-sha256", "-config", str(conf), "-keyout", str(key),
                    "-out", str(cert)], capture_output=True, check=True)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, key)
    key.unlink()
    return cert, ctx


@contextlib.contextmanager
def service(ctx, html):
    visits = []
    class Site(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            visits.append(self.path)
            if self.path == "/account":
                data = html()
                mime = "text/html"
            elif self.path == "/story-worker.js":
                data = "self.addEventListener('install', e=>e.waitUntil(fetch('/worker-fetch', {credentials:'omit', mode:'same-origin', cache:'no-store'}))); self.addEventListener('activate', e => e.waitUntil(clients.claim()));"
                mime = "text/javascript"
            else:
                data = "OK"
                mime = "text/plain"
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(data.encode())))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data.encode())

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Site) as srv:
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            yield f"https://127.0.0.1:{srv.server_port}/account", visits
        finally:
            srv.shutdown()
            t.join(5)


def window(url, cert, expect, env=None, options=('--probe',)):
    result = subprocess.run([str(APP), url, str(cert), *options], capture_output=True,
                            timeout=40, check=False, cwd=ROOT, env=env)
    print("exit", result.returncode, result.stdout[:240], result.stderr[:180], flush=True)
    if expect:
        assert result.returncode == 0
        report = json.loads(result.stdout)
        for key in ("loaded", "pinned", "secure", "signIn", "bodyReady", "account", "titleMatches"):
            assert report[key] is True, key
        return report
    assert result.returncode in (1, 64)


def run():
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix=".build-", dir=ROOT) as temp:
        directory = Path(temp)
        cert, tls = certificate(directory, "loopback")
        wrong, _ = certificate(directory, "different")
        bad, invalid = certificate(directory, "mismatch", "IP:127.0.0.2")
        no_san, missing = certificate(directory, "missing", "")
        der = directory / "public.der"
        der.write_bytes(ssl.PEM_cert_to_DER_cert(cert.read_text()))
        for flags in ((), ("--profile",), ("--profile", "not-an-id"), ("--probe", "extra")):
            window("https://127.0.0.1:8743/account", cert, False, options=flags)
        for invalid_url in ("http://127.0.0.1:8723/account", "https://localhost:8723/account",
                            "https://127.0.0.1:8723/account?x", "https://127.0.0.1:443/account",
                            "https://127.0.0.1:8723/admin", "https://127.0.0.1:8723/account#test",
                            "https://user@127.0.0.1:8723/account"):
            window(invalid_url, cert, False)
        with service(tls, lambda: "") as (other, foreign):
            def html():
                return f"""<!DOCTYPE html><html><head><title>Audio Performance Generator</title></head>
<body><div id="root"><h1>Account</h1><form><input type="password">
<button type="submit">Sign in</button></form></div>
<script>navigator.serviceWorker?.register('/story-worker.js').catch(()=>{{}});
fetch('/local').catch(()=>{{}}); fetch('{other}').catch(()=>{{}});
setTimeout(()=>{{window.location='{other}'}},150);</script></body></html>"""
            with service(tls, html) as (url, seen):
                window(url, wrong, False)
                assert not seen, seen
                details = window(url, cert, True)
                print("Worker observed", seen)
                assert details["activated"] and "/worker-fetch" in seen, details
                window(url, der, True)
                print("local visits", seen)
                assert seen.count("/account") == 2 and seen.count("/local") == 2, seen
                assert not foreign, foreign
            # A native probe declines every destructive action after loading
            # the page. A React route change can leave a pending project save.
            # Keep the original document alive when Reload or Leave is rejected.
            def pending_edits():
                return """<!doctype html><html><head><title>Story Theater</title></head>
<body><div id="root"><h1>Account</h1><form><input type="password"></form></div>
<script>
addEventListener('load', () => {
  setTimeout(() => {
    history.replaceState(null, '', '/projects');
    location.reload();
  }, 100);
  setTimeout(() => {
    history.replaceState(null, '', '/settings');
    location.assign('/invitations');
  }, 300);
  setTimeout(() => {
    history.replaceState(null, '', '/account');
    fetch('/still-open');
  }, 500);
});
</script></body></html>"""

            with service(tls, pending_edits) as (url, seen):
                window(url, cert, True)
                assert "/still-open" in seen and not {"/projects", "/invitations"}.intersection(seen), seen
            with service(invalid, html) as (url, seen):
                window(url, bad, False)
                assert not seen, seen
            with service(missing, html) as (url, seen):
                window(url, no_san, False)
                assert not seen, seen
    print("Loopback window checks passed")


if __name__ == "__main__":
    run()
