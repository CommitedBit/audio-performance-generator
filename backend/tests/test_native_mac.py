"""The launcher must keep the server key out of the window and preserve offline storage."""
import asyncio
import os
import runpy
import ssl
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def launcher(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "scripts"))
    return runpy.run_path(str(ROOT / "scripts/native_mac.py"))


def test_ephemeral_identity_is_private_and_valid_for_loopback(launcher, tmp_path):
    with launcher["identity"](tmp_path) as (certificate, key):
        assert certificate.is_file() and key.is_file()
        assert not key.stat().st_mode & 0o077
        assert not certificate.parent.stat().st_mode & 0o077
        assert b"PRIVATE" not in certificate.read_bytes()
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certificate, key)
        public = certificate.read_bytes()
    assert not key.exists() and not certificate.exists()
    with launcher["identity"](tmp_path) as (fresh, _):
        assert fresh.read_bytes() != public


def test_browser_identity_is_bound_to_catalog_not_login_or_leaf(launcher, tmp_path):
    profile = launcher["profile"]
    marker = tmp_path / ".native-catalog"
    marker.write_bytes(os.urandom(72))
    first = profile(tmp_path)
    assert first == profile(tmp_path)
    marker.write_bytes(os.urandom(72))
    assert first != profile(tmp_path)


@pytest.mark.asyncio
async def test_private_key_removed_before_opening_and_only_public_inputs_forwarded(launcher, tmp_path, monkeypatch):
    calls = []
    cert, key = tmp_path / "public.pem", tmp_path / "private.key"
    key.touch()
    (tmp_path / ".native-catalog").write_bytes(os.urandom(72))

    async def start(*args, **kwargs):
        assert not key.exists()
        calls.append((args, kwargs))
        return type("Process", (), {"returncode": 0, "wait": lambda _: asyncio.sleep(0, result=0)})()

    monkeypatch.setattr(asyncio, "create_subprocess_exec", start)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)
    url = "https://127.0.0.1:8743/account"
    await launcher["show"](url, tmp_path, cert, key, {"LANG": "C"}, False)
    args, kwargs = calls.pop()
    assert args[1:] == (url, str(cert), "--profile", launcher["profile"](tmp_path))
    assert kwargs["env"] == {"LANG": "C"}
    assert kwargs["stdin"] == asyncio.subprocess.DEVNULL
    assert kwargs["start_new_session"] is True
