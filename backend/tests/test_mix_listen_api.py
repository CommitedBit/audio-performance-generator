"""Listen to one approved performance without opening the story or acquiring editing rights."""
from __future__ import annotations

import hashlib
import io
import threading
import wave
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import numpy as np
import pytest
from fastapi.testclient import TestClient
from test_mix_api import ACCOUNT, HASH, MATCH, PROJECT
from test_mix_approval_api import request_mix as request_mix
from test_story_documents import BASE, ID, ORIGIN, URL
from test_story_documents import studio as studio

from app import catalog, gateway, mix_approvals, mixdown, storage


@pytest.fixture
def listen(studio, request_mix):
    s = studio

    def get(who="listener", *, metadata=False, code=200, omit=(), extra=(), body=None, query=""):
        auth = {**s.cookies[who], ACCOUNT: s.ids[who], PROJECT: ID}
        path = URL + "/mix/listen" + ("/status" if metadata else "")
        with TestClient(gateway.app, base_url=ORIGIN, root_path="/api") as client:
            r = client.request("GET", path + query, content=body,
                               headers=[*((k, v) for k, v in auth.items() if k not in omit), *extra])
        assert r.status_code == code
        assert r.headers["cache-control"] == "no-store"
        assert not {"content-location", "etag", "last-modified", "content-range"}.intersection(r.headers)
        custom = {k for k in r.headers if k.startswith("x-story-")}
        if code == 200 and not metadata:
            assert r.headers["content-type"] == "audio/wav"
            assert r.headers["x-content-type-options"] == "nosniff"
            assert custom == {HASH.lower()}
            assert r.headers[HASH] == hashlib.sha256(r.content).hexdigest()
            return r.content
        assert not custom
        assert r.headers["content-type"] == "application/json"
        if code == 200:
            return r.json()
        assert set(r.json()) == {"detail"}
        assert all(key not in r.text for key in ("Intro", "private marker", s.sources["owner"], str(s.path), s.tag))

    return get


def test_overloaded_revision_has_one_consistent_render_through_approval(studio, request_mix, listen):
    s = studio
    # The test recording is very quiet. Overlap two amplified copies.
    for clip in s.doc["project"]["clips"]:
        clip.update(start=0, gain=1600, fadeIn=0, fadeOut=0)
    edit = s.send("owner", "PUT", URL, s.doc, {MATCH: s.tag})
    assert edit.status_code == 200
    s.tag = edit.headers["etag"]
    preview = request_mix("preview")
    with wave.open(io.BytesIO(preview.content), "rb") as wav:
        samples = np.frombuffer(wav.readframes(wav.getnframes()), "<i2")
    assert np.abs(samples.astype(np.int32)).max() == 29205
    scope = {ACCOUNT: s.ids["owner"], PROJECT: ID, MATCH: s.tag}
    for path in ("/mix", "/versions/2/play"):
        assert s.send("owner", "POST", URL + path, headers=scope).content == preview.content
    request_mix("approve", preview=preview)
    assert listen() == preview.content
    assert s.send("owner").json() == s.doc


def test_only_approved_bytes_after_edits_and_new_preview(studio, request_mix, listen, monkeypatch):
    s = studio
    p = request_mix("preview")
    assert listen(metadata=True) == {"mix": None}
    listen(code=404)
    request_mix("approve", preview=p)
    s.doc["project"]["clips"][0].update(label="private marker", gain=1)
    edit = s.send("editor", "PUT", URL, s.doc, {MATCH: s.tag})
    assert edit.status_code == 200
    s.tag = edit.headers["etag"]
    assert request_mix("preview").content != p.content
    storage.audio_path(s.sources["owner"]).unlink()
    render = Mock(wraps=mixdown.render)
    monkeypatch.setattr(mixdown, "render", render)
    before = s.path.read_bytes()
    for actor in ("listener", "viewer", "editor", "owner"):
        assert listen(actor, metadata=True) == {"mix": {"sha256": p.headers[HASH]}}
        assert listen(actor) == p.content
    render.assert_not_called()
    assert s.path.read_bytes() == before


def test_listener_projection_has_no_working_material(studio, request_mix, listen):
    s = studio
    p = request_mix("preview")
    request_mix("approve", preview=p)
    headers = {ACCOUNT: s.ids["listener"], PROJECT: ID}

    def read(path):
        response = s.send("listener", url=path, headers=headers)
        assert "etag" not in response.headers and "x-story-version" not in response.headers
        return response

    row = {"id": ID, "title": "The Harbor", "role": "listener"}
    assert read(BASE).json() == {"projects": [row]}
    assert read(BASE + "?view=library").json() == {"projects": [dict(row, revision=None, updatedAt=None)]}
    assert read(URL + "/access").json() == dict(row, actions=["listen"], mix={"sha256": p.headers[HASH]})
    for path in ("", "/tracks", "/members", "/download", "/takes", "/drafts/music", "/mix/approval"):
        denied = read(URL + path)
        assert denied.status_code == 403, path
        assert set(denied.json()) == {"detail"}
    source = read("/api/v1/audio/" + s.sources["owner"])
    assert source.status_code == 403 and set(source.json()) == {"detail"}
    request_mix("preview", "listener", status=403)
    request_mix("approve", "listener", p, status=403)
    assert listen() == p.content


@pytest.mark.parametrize("metadata", [True, False])
def test_scope_and_complete_requests(studio, request_mix, listen, metadata, monkeypatch):
    p = request_mix("preview")
    request_mix("approve", preview=p)
    fetch = Mock(wraps=mix_approvals.fetch_audio)
    monkeypatch.setattr(mix_approvals, "fetch_audio", fetch)

    def reject(code, **kwargs):
        listen(metadata=metadata, code=code, **kwargs)

    for key, value, code in ((ACCOUNT, studio.ids["listener"], 401), (PROJECT, ID, 403)):
        reject(code, omit=[key])
        reject(code, extra=[(key, value)])
        reject(code, omit=[key], extra=[(key, "wrong")])
    reject(401, omit=["Cookie"])
    reject(403, who="other")
    reject(403, extra=[("Origin", "https://elsewhere.test")])
    reject(400, query="?version=1")
    reject(400, extra=[("Range", "bytes=0-1")])
    reject(400, body=b"{}")
    reject(400, body=iter([b"a", b"b"]))
    listen(metadata=True, extra=[("Origin", ORIGIN)])
    fetch.assert_not_called()


@pytest.mark.parametrize("change,code", [
    ("session", 401), ("membership", 403), ("id", 409), ("digest", 409), ("removed", 409),
])
def test_recheck_after_verifying_audio(studio, request_mix, listen, change, code, monkeypatch):
    s = studio
    request_mix("approve", preview=request_mix("preview"))
    verify = mix_approvals.verify_audio

    def changed(wav, digest):
        verify(wav, digest)
        # A write must be able to finish during the checksum of a long recording.
        with catalog.connect(s.path) as db:
            if change == "session":
                db.execute("DELETE FROM sessions WHERE account_id=?", (s.ids["listener"],))
            elif change == "membership":
                db.execute("DELETE FROM memberships WHERE account_id=?", (s.ids["listener"],))
            elif change == "digest":
                db.execute("UPDATE approved_mixes SET sha256=?", ("0" * 64,))
            elif change == "id":
                db.execute("UPDATE approved_mixes SET id=?", ("e" * 32,))
            else:
                db.execute("DELETE FROM approved_mixes")

    monkeypatch.setattr(mix_approvals, "verify_audio", changed)
    listen(code=code)


def test_expensive_audio_reads_are_bounded_but_status_remains_available(request_mix, listen, monkeypatch):
    preview = request_mix("preview")
    request_mix("approve", preview=preview)
    verify = mix_approvals.verify_audio
    ready = threading.Barrier(3, timeout=10)
    finish = threading.Event()

    def hold(wav, digest):
        ready.wait()
        assert finish.wait(10)
        verify(wav, digest)

    with ThreadPoolExecutor(max_workers=2) as pool, monkeypatch.context() as patch:
        patch.setattr(mix_approvals, "verify_audio", hold)
        reads = [pool.submit(listen) for _ in range(2)]
        try:
            ready.wait()
            listen(code=429)
            assert listen(metadata=True) == {"mix": {"sha256": preview.headers[HASH]}}
        finally:
            finish.set()
        assert all(read.result() == preview.content for read in reads)
    assert listen() == preview.content


def test_damaged_audio_never_reaches_the_player(studio, request_mix, listen, monkeypatch):
    preview = request_mix("preview")
    request_mix("approve", preview=preview)
    with catalog.connect(studio.path) as db:
        wav = preview.content
        db.execute("UPDATE approved_mixes SET wav=?", (wav[:-1] + bytes([wav[-1] ^ 1]),))
    assert listen(metadata=True) == {"mix": {"sha256": preview.headers[HASH]}}
    listen(code=503)
    monkeypatch.setattr(mix_approvals, "fetch_audio", Mock(side_effect=catalog.CatalogError("private marker")))
    listen(code=503)


@pytest.mark.parametrize("studio", [{"target": 16}], indirect=True)
def test_no_fallback_on_an_older_catalog(listen):
    assert listen(metadata=True) == {"mix": None}
    listen(code=404)
