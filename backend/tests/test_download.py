"""The offline package belongs to one account and one current, complete story."""
from __future__ import annotations

import hashlib
import sqlite3
import time
from contextlib import closing
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from test_story_documents import AUDIO_HASH, BASE, ID, ORIGIN, URL, _play
from test_story_documents import studio as studio

from app import catalog, drafts, gateway, grants, records, storage, story_audio

ACCOUNT, PROJECT, DOWNLOAD = "X-Story-Account", "X-Story-Project", "X-Story-Download"
MANIFEST = URL + "/download"


def permit(s, enabled=True):
    with catalog.connect(s.path) as db:
        grants.change(db, s.ids["owner"], ID, account_id=s.ids["editor"], permission="offline", enabled=enabled)


@pytest.mark.parametrize("kind", ["full", "guest"])
def test_library_confirms_current_offline_grant_and_account_without_fetching_media(studio, kind):
    s = studio
    s.create()
    with catalog.connect(s.path) as db:
        db.execute("UPDATE accounts SET kind=? WHERE id=?", (kind, s.ids["editor"]))
    permit(s)
    actor = s.ids["editor"]
    url = BASE + "?view=library"
    checked = "X-Story-Checked-At"
    for enabled in [True, False]:
        if not enabled:
            permit(s, False)
        before = int(time.time() * 1000)
        response = s.send("editor", url=url, headers={ACCOUNT: actor})
        assert response.status_code == 200
        item, = response.json()["projects"]
        assert item["id"] == ID and item["role"] == "editor" and item["revision"] == 1
        assert item.get("canDownload", False) is enabled
        assert response.headers[ACCOUNT] == actor
        assert before <= int(response.headers[checked]) <= int(time.time() * 1000)
        assert response.headers["cache-control"] == "no-store"
        assert "document" not in response.text and "drafts" not in response.text

    for who, path, headers, status in [
        ("editor", url, {}, 200), ("editor", BASE, {ACCOUNT: actor}, 200),
        ("editor", url, {ACCOUNT: s.ids["owner"]}, 401), (None, url, {ACCOUNT: actor}, 401),
    ]:
        result = s.send(who, url=path, headers=headers)
        assert result.status_code == status
        assert checked not in result.headers and ACCOUNT not in result.headers


@pytest.fixture
def get(studio):
    s = studio
    s.tag = s.create()["If-Match"]
    with TestClient(gateway.app, base_url=ORIGIN, root_path="/api") as client:
        def read(who="editor", *, file=False, omit=(), extra=(), source=None, tag=None, query="", status=200):
            fields = {**s.cookies[who], ACCOUNT: s.ids[who], PROJECT: ID}
            url = MANIFEST
            if file:
                url = "/api/v1/audio/" + (source or s.sources["owner"])
                fields[DOWNLOAD] = s.tag if tag is None else tag
            result = client.get(url + query, headers=[*((k, v) for k, v in fields.items() if k not in omit), *extra])
            assert result.status_code == status
            assert result.headers["cache-control"] == "no-store"
            if status >= 400:
                assert set(result.json()) == {"detail"} and "Intro" not in result.text
                assert all(key not in result.headers for key in ("ETag", AUDIO_HASH, "X-Story-Role"))
            return result

        yield read


def test_full_recording_once_and_only_requesters_drafts(studio, get):
    s = studio
    permit(s)
    expected = {}
    with catalog.connect(s.path) as db:
        records.register_media(db, s.ids["editor"], "voice", "unshared-sample")
        for who in ("editor", "owner"):
            wanted = expected[who] = {}
            for kind in ("voice", "sfx", "music"):
                fields = dict(id=None, revision=0, text=f"  {who} {kind} ⛵\n",
                              settings=dict(model="stub", voice="", seconds=3))
                for _ in range(2):
                    wanted[kind] = drafts.command(db, s.ids[who], ID, kind, dict(fields, requestId=str(uuid4())))["drafts"]
        db.execute("INSERT INTO private_takes SELECT id, ? FROM media WHERE source_id=?", (ID, s.sources["editor"]))
    data = s.audio.getvalue()
    digest = hashlib.sha256(data).hexdigest()
    before = s.path.read_bytes()
    for who in expected:
        start = int(time.time() * 1000)
        reply = get(who)
        manifest = reply.json()
        assert start <= manifest.pop("checkedAt") <= int(time.time() * 1000)
        assert reply.headers["etag"] == s.tag and reply.headers["X-Story-Role"] == who
        assert manifest == {
            "document": s.doc, "etag": s.tag, "revision": 1, "accountId": s.ids[who], "role": who,
            "drafts": expected[who],
            "audio": [{"audioId": s.sources["owner"], "bytes": len(data), "sha256": digest, "duration": 1}],
        }
        audio = get(who, file=True)
        assert audio.content == data and audio.headers[AUDIO_HASH] == digest
        assert audio.headers["etag"] == f'"{digest}"'
    get(file=True, source=s.sources["editor"], status=404)
    get(file=True, source="unshared-sample", status=404)
    get("owner", file=True, source="unknown", status=404)
    assert s.path.read_bytes() == before


@pytest.mark.parametrize("file", [False, True])
def test_scope_grant_and_full_response_required(studio, get, file):
    s = studio
    for who in ("editor", "viewer", "listener", "other"):
        get(who, file=file, status=403)
    assert _play(s, actor="editor").status_code == 200
    permit(s)
    get(file=file)
    for field, status in (("Cookie", 401), (ACCOUNT, 401), (PROJECT, 403)):
        get(file=file, omit=[field], status=status)
    for key, bad, status in [(ACCOUNT, s.ids["owner"], 401), (PROJECT, "unknown", 403)]:
        get(file=file, omit=[key], extra=[(key, bad)], status=status)
        get(file=file, extra=[(key, s.ids["editor"] if key == ACCOUNT else ID)], status=status)
    get(file=file, extra=[("Origin", "https://other.invalid")], status=403)
    get(file=file, extra=[("Range", "bytes=1-2")], status=400)
    get(file=file, query="?extra=1", status=400)
    with catalog.connect(s.path) as db:
        db.execute("UPDATE accounts SET kind='full' WHERE id=?", (s.ids["editor"],))
    get(file=file)
    permit(s, False)
    get(file=file, status=403)
    assert _play(s, actor="editor", Range="bytes=0-3").content == b"RIFF"


def test_download_requires_exact_snapshot_including_unpinned_audio(studio, get):
    s = studio
    permit(s)
    for tag in ("", "*", "W/" + s.tag, s.tag[1:-1], s.tag + ", " + s.tag):
        get(file=True, tag=tag, status=412)
    get(file=True, extra=[(DOWNLOAD, s.tag)], status=412)
    s.doc["project"]["clips"][0]["gain"] = .25
    latest = s.send("owner", "PUT", URL, s.doc, {"If-Match": s.tag}).headers["etag"]
    get(file=True, status=412)
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM recording_hashes")
    before = s.path.read_bytes()
    manifest = get().json()
    assert manifest["revision"] == 2 and manifest["etag"] == latest
    assert get(file=True, tag=latest).headers[AUDIO_HASH] == manifest["audio"][0]["sha256"]
    assert AUDIO_HASH not in _play(s).headers
    assert s.path.read_bytes() == before


def test_title_only_download(studio, get):
    s = studio
    with catalog.connect(s.path) as db:
        project = records.create_project(db, s.ids["owner"], "Before tracks")
    path = BASE + "/" + project
    result = s.send("owner", url=path + "/download", headers={PROJECT: project, ACCOUNT: s.ids["owner"]})
    assert result.status_code == 200
    data = result.json()
    assert data["document"] == s.send("owner", url=path).json()
    assert data["revision"] == 0 and data["audio"] == []
    assert data["drafts"] == {"voice": [], "music": [], "sfx": []}


@pytest.mark.parametrize("damage,status", [("missing", 404), ("changed", 422), ("duration", 422)])
def test_bad_sources_never_produce_a_complete_manifest(studio, get, damage, status):
    s = studio
    path = storage.audio_path(s.sources["owner"])
    data = bytearray(path.read_bytes())
    if damage == "missing":
        path.unlink()
    else:
        if damage == "duration":
            with catalog.connect(s.path) as db:
                db.execute("DELETE FROM recording_hashes")
            data[24:28] = (8000).to_bytes(4, "little")
        else:
            data[-1] ^= 1
        path.write_bytes(data)
    for file in (False, True):
        get("owner", file=file, status=status)


@pytest.mark.parametrize("file", [False, True])
@pytest.mark.parametrize("change,status", [("revoked", 403), ("logout", 401), ("revised", 412)])
def test_authority_and_revision_after_measuring_or_copying(studio, get, file, change, status, monkeypatch):
    s = studio
    permit(s)
    original = story_audio._read
    calls = []

    def interrupt(*args):
        result = original(*args)
        calls.append(True)
        with closing(sqlite3.connect(s.path, timeout=0)) as db, db:
            db.execute("BEGIN EXCLUSIVE")
            if change == "revoked":
                db.execute("DELETE FROM editor_grants")
            elif change == "logout":
                db.execute("DELETE FROM sessions")
            else:
                db.execute("UPDATE story_documents SET revision=revision+1")
        return result

    monkeypatch.setattr(story_audio, "_read", interrupt)
    get(file=file, status=status)
    assert calls == [True]
