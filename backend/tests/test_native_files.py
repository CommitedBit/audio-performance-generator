"""Exercise local integrity and the opt-in public fetcher without a network."""
from __future__ import annotations

import hashlib
import http.client
import io
import json
import os
import runpy
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.providers.native_files import verify_files

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "fetch_native_weights.py"
REVISION = "9" * 40
CONFIG = b"{}"
WEIGHTS = b"x" * (1024 * 1024) + b"y"


@pytest.fixture
def bundle(tmp_path):
    root = tmp_path / "private-model"
    (root / "nested").mkdir(parents=True)
    (root / "config.json").write_bytes(CONFIG)
    (root / "nested/model.bin").write_bytes(WEIGHTS)
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({
        "repository": "Example/Fixture",
        "revision": REVISION,
        "public": True,
        "gated": False,
        "files": [
            {"path": "config.json", "bytes": 2, "sha256": None,
             "git_blob_sha1": hashlib.sha1(b"blob 2\0{}").hexdigest()},
            {"path": "nested/model.bin", "bytes": len(WEIGHTS),
             "sha256": hashlib.sha256(WEIGHTS).hexdigest()},
        ],
        "total_bytes": len(WEIGHTS) + 2,
    }))
    return root, manifest


@pytest.mark.parametrize(("platform", "support", "expected_calls"), [
    ("darwin", "available", 1), ("darwin", "unsupported", 1),
    ("darwin", "no-constant", 0), ("darwin", "no-module", 0), ("linux", "available", 0),
])
def test_cache_hint_precedes_large_reads_without_weakening_hashes(
    bundle, monkeypatch, platform, support, expected_calls,
):
    calls = []

    def advise(fd, command, value):
        calls.append((os.fstat(fd).st_size, os.lseek(fd, 0, os.SEEK_CUR), command, value))
        if support == "unsupported":
            raise OSError("unsupported on this filesystem")

    module = SimpleNamespace(fcntl=advise)
    if support != "no-constant":
        module.F_NOCACHE = 48
    monkeypatch.setattr(sys, "platform", platform)
    monkeypatch.setitem(sys.modules, "fcntl", None if support == "no-module" else module)
    assert verify_files(*bundle)["verified_files"] == 2
    assert calls == [(len(WEIGHTS), 0, 48, 1)] * expected_calls
    (bundle[0] / "nested/model.bin").write_bytes(WEIGHTS[:-1] + b"z")
    with pytest.raises(RuntimeError, match="hash mismatch"):
        verify_files(*bundle)


def test_cache_hint_never_suppresses_read_errors(bundle, monkeypatch):
    from app.providers import native_files

    def fail_on_weights(stream, entry):
        if entry["bytes"] == len(WEIGHTS):
            raise OSError("disk read failed")

    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(native_files, "check_stream", fail_on_weights)
    with pytest.raises(RuntimeError, match="unreadable"):
        verify_files(*bundle)


def test_receipt_and_sha256_priority(bundle):
    root, manifest = bundle
    expected = {"repository": "Example/Fixture", "revision": REVISION,
                "verified_files": 2, "verified_bytes": len(WEIGHTS) + 2}
    assert verify_files(*bundle) == expected
    doc = json.loads(manifest.read_text())
    doc["files"][0]["sha256"] = "0" * 64
    manifest.write_text(json.dumps(doc))
    with pytest.raises(RuntimeError, match="hash"):
        verify_files(root, manifest)


@pytest.mark.parametrize("damage", [
    "missing", "truncated", "last-byte", "redirect", "shadow", "directory", "file-link",
    "root-link", "parent-link", "directory-link", "fifo", "hardlink",
])
def test_checkpoint_failures_are_private(bundle, damage):
    root, manifest = bundle
    model = root / "nested/model.bin"
    outside = root.parent / "sensitive"
    if damage == "missing":
        model.unlink()
    elif damage == "truncated":
        model.write_bytes(WEIGHTS[:-1])
    elif damage == "last-byte":
        model.write_bytes(WEIGHTS[:-1] + b"z")
    elif damage in ("redirect", "shadow"):
        (root / ("adapter_config.json" if damage == "redirect" else "nested/sensitive.py")).touch()
    elif damage == "directory":
        (root / "sensitive").mkdir()
    elif damage == "parent-link":
        outside.symlink_to(root.parent)
        root = outside / root.name
    elif damage.endswith("-link"):
        target = {"root-link": root, "file-link": model, "directory-link": model.parent}[damage]
        target.rename(outside)
        target.symlink_to(outside)
    elif damage == "fifo":
        model.unlink()
        os.mkfifo(model)
    else:
        os.link(model, outside)
    with pytest.raises(RuntimeError) as exc:
        verify_files(root, manifest)
    assert "sensitive" not in str(exc.value)
    assert str(root) not in str(exc.value)


@pytest.mark.parametrize(("key", "value"), [
    ("repository", "../other"), ("revision", "main"), ("total_bytes", 0), ("public", False),
    ("gated", True), ("files", []), ("path", "../escape"), ("path", "adapter_config.json"),
    ("path", "/absolute"), ("path", "file?secret"), ("path", "nested/model.bin"), ("sha256", ""),
])
def test_invalid_manifest_rejected_before_io(bundle, key, value):
    _, manifest = bundle
    doc = json.loads(manifest.read_text())
    (doc["files"][0] if key in ("path", "sha256") else doc)[key] = value
    manifest.write_text(json.dumps(doc))
    with pytest.raises(RuntimeError, match="manifest"):
        verify_files(*bundle)


class Response(io.BytesIO):
    def __init__(self, data=b"", status=200, location=None):
        super().__init__(data)
        self.status = status
        self.headers = {"Location": location}

    def read(self, size=-1):
        assert 0 < size <= 1024 * 1024
        return super().read(size)


@pytest.fixture
def fetch(bundle, monkeypatch):
    _, manifest = bundle
    destination = manifest.parent / "new"
    requests = []
    replies = []

    class HTTPS:
        def __init__(self, host, timeout):
            assert 0 < timeout <= 120
            self.host = host

        def request(self, method, path):
            assert method == "GET"
            requests.append((self.host, path))

        def getresponse(self):
            response = replies.pop(0)
            if isinstance(response, Exception):
                raise response
            return response

        def close(self):
            pass

    monkeypatch.setenv("HF_TOKEN", "private")
    monkeypatch.setattr(http.client, "HTTPSConnection", HTTPS)
    monkeypatch.setattr(shutil, "disk_usage", lambda _: SimpleNamespace(free=50 * 2**30))
    monkeypatch.syspath_prepend(str(SCRIPT.parents[1] / "backend"))
    module = runpy.run_path(str(SCRIPT))
    monkeypatch.setitem(module["MANIFESTS"], "moss", manifest)

    def invoke(*args):
        return module["main"](["moss", str(destination), *args])

    return SimpleNamespace(invoke=invoke, requests=requests, replies=replies, root=destination)


def test_offline_by_default_and_verified_resume(fetch, bundle, capsys):
    assert fetch.invoke() == 1
    assert not fetch.requests and not fetch.root.exists()
    fetch.replies.extend([Response(CONFIG), TimeoutError("signed-url-private")])
    assert fetch.invoke("--download") == 1
    assert (fetch.root / "config.json").read_bytes() == CONFIG
    assert not (fetch.root / "nested/model.bin").exists()
    assert "private" not in capsys.readouterr().err
    assert fetch.invoke("--download") == 1
    fetch.replies.extend([Response(status=302, location="https://cas-bridge.xethub.hf.co/file?signed"),
                          Response(WEIGHTS)])
    assert fetch.invoke("--download", "--resume") == 0
    assert fetch.invoke() == 0
    prefix = f"/Example/Fixture/resolve/{REVISION}/"
    assert fetch.requests == [("huggingface.co", prefix + "config.json"),
                              ("huggingface.co", prefix + "nested/model.bin"),
                              ("huggingface.co", prefix + "nested/model.bin"),
                              ("cas-bridge.xethub.hf.co", "/file?signed")]
    assert verify_files(fetch.root, bundle[1])["verified_files"] == 2


@pytest.mark.parametrize("reply", [
    Response(b"x"), Response(b"xx"), Response(b"{}x"), Response(CONFIG, 206),
    Response(status=302, location="https://huggingface.co.attacker.test/file"),
    Response(status=302, location="https://token@huggingface.co/"),
    Response(status=302, location="http://cas-bridge.xethub.hf.co/"),
    Response(status=302, location="/other/repo/resolve/main/file"),
])
def test_no_unverified_publication_or_arbitrary_redirect(fetch, reply):
    fetch.replies.append(reply)
    assert fetch.invoke("--download") == 1
    assert len(fetch.requests) == 1
    assert not list(fetch.root.rglob("*"))


def test_refuse_drift_even_when_resuming(fetch):
    fetch.root.mkdir()
    target = fetch.root / "config.json"
    target.write_bytes(b"xx")
    assert fetch.invoke("--download", "--resume") == 1
    assert target.read_bytes() == b"xx"
    assert not fetch.requests


def test_reserve_space_for_all_missing_bytes(fetch, monkeypatch):
    monkeypatch.setattr(shutil, "disk_usage", lambda _: SimpleNamespace(free=25 * 2**30 + len(WEIGHTS)))
    assert fetch.invoke("--download") == 1
    assert not fetch.requests


def test_symlink_loop_hides_local_path(bundle):
    root, manifest = bundle
    loop = root.parent / "private-loop"
    loop.symlink_to(loop)
    with pytest.raises(RuntimeError) as exc:
        verify_files(loop, manifest)
    assert "private-loop" not in str(exc.value)


def test_inventory_is_rechecked_before_success(bundle, monkeypatch):
    from app.providers import native_files

    original = native_files.check_stream

    def verify_then_modify(*args):
        original(*args)
        (bundle[0] / "adapter_config.json").touch()

    monkeypatch.setattr(native_files, "check_stream", verify_then_modify)
    with pytest.raises(RuntimeError):
        verify_files(*bundle)


def test_public_hub_cache_redirect_and_late_collision(fetch):
    class Collision(Response):
        def read(self, size=-1):
            (fetch.root / "config.json").write_bytes(b"user file")
            return super().read(size)

    location = f"/api/resolve-cache/models/Example/Fixture/{REVISION}/config.json?etag=123"
    fetch.replies.extend([Response(status=307, location=location), Collision(CONFIG)])
    assert fetch.invoke("--download") == 1
    assert fetch.requests[-1] == ("huggingface.co", location)
    assert (fetch.root / "config.json").read_bytes() == b"user file"


def test_space_can_change_during_transfer(fetch, monkeypatch):
    free = iter([50 * 2**30, 50 * 2**30, 24 * 2**30])
    monkeypatch.setattr(shutil, "disk_usage", lambda _: SimpleNamespace(free=next(free)))
    fetch.replies.append(Response(CONFIG))
    assert fetch.invoke("--download") == 1
    assert not (fetch.root / "config.json").exists()


def test_pinned_hub_cdn_and_encoded_cache_path(fetch):
    location = f"/api/resolve-cache/models/Example/Fixture/{REVISION}/nested%2Fmodel.bin"
    fetch.replies.extend([Response(status=302, location="https://us.aws.cdn.hf.co/data?signed=opaque"),
                          Response(CONFIG), Response(status=307, location=location), Response(WEIGHTS)])
    assert fetch.invoke("--download") == 0


@pytest.mark.parametrize("valid", [True, False])
def test_ace_rename_is_bound_to_the_same_revision_and_file(fetch, bundle, valid):
    _, manifest = bundle
    data = json.loads(manifest.read_text())
    data["repository"] = "ACE-Step/Ace-Step1.5"
    manifest.write_text(json.dumps(data))
    revision = REVISION if valid else "a" * 40
    location = f"/ACE-Music/Ace-Step1.5/resolve/{revision}/config.json"
    cache = f"/api/resolve-cache/models/ACE-Music/Ace-Step1.5/{REVISION}/config.json"
    fetch.replies.extend([Response(status=307, location=location), Response(status=307, location=cache),
                          Response(CONFIG), Response(WEIGHTS)])
    assert fetch.invoke("--download") == (0 if valid else 1)
