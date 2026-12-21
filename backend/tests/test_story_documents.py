"""Complete story writes, membership checks and materialized audio links commit together."""
from __future__ import annotations

import asyncio
import copy
import hashlib
import io
import json
import secrets
import sqlite3
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app import catalog, gateway, records, storage

ORIGIN = "https://story.test"
BASE = "/api/v1/projects"
ID = "ad4505c9-c24a-45f1-9fbf-610fddbaa747"
URL = BASE + "/" + ID


@pytest.fixture
def studio(tmp_path, monkeypatch, request):
    path = tmp_path / "projects.db"
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    monkeypatch.setenv("API_KEY", "service-only")
    catalog.migrate(path, **getattr(request, "param", {}))
    audio = io.BytesIO()
    with wave.open(audio, "wb") as out:
        out.setparams((1, 2, 16000, 0, "NONE", ""))
        out.writeframes(b"\x10\x00\xef\xff" * 8000)
    ids, cookies, sources = {}, {}, {}
    with catalog.connect(path) as db:
        for role in ("owner", "editor", "viewer", "listener", "other"):
            uid = ids[role] = records.create_account(db, role, kind="guest" if role == "editor" else "full")
            db.execute("INSERT INTO credentials VALUES (?,?,?,?,?)", (uid, role, b"", b"", role == "other"))
            token = secrets.token_urlsafe(32)
            cookies[role] = {"Cookie": "__Host-story=" + token}
            db.execute("INSERT INTO sessions VALUES (?,?,?)",
                       (hashlib.sha256(token.encode()).digest(), uid, int(time.time()) + 600))
            source = sources[role] = storage.save_audio(audio.getvalue())
            records.register_media(db, uid, "audio", source)
    clip = {
        "id": "clip-1", "trackId": "track-music", "audioId": sources["owner"], "label": "Intro · scene 1",
        "start": 0.25, "offset": 0.125, "duration": 0.875, "sourceDuration": 1,
        "gain": 0.375, "fadeIn": 1.5, "fadeOut": 0.1,
    }
    doc = {"schemaVersion": 1, "project": {
        "id": ID, "name": "The Harbor",
        "tracks": [{"id": "track-music", "type": "music", "name": "Theme"},
                   {"id": "voice-2", "type": "voice", "name": "Chorus"}],
        "clips": [clip, {**clip, "id": "clip-2", "start": 3, "gain": 0}],
    }}

    def send(who, verb="GET", url=URL, body=None, headers=None, raw=None):
        with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
            auth = {"Origin": ORIGIN, **cookies.get(who, {}), **(headers or {})}
            response = client.request(verb, url, json=body, content=raw, headers=auth)
            assert response.headers.get("cache-control") == "no-store"
            return response

    def create():
        response = send("owner", "POST", BASE, doc)
        assert response.status_code == 201 and response.json() == doc
        with catalog.connect(path) as db:
            for role in ("editor", "viewer", "listener"):
                db.execute("INSERT INTO memberships VALUES (?,?,?)", (ID, ids[role], role))
        return {"If-Match": response.headers["etag"]}

    return SimpleNamespace(**locals())


def test_roundtrip_roles_and_media(studio):
    s = studio
    match = s.create()
    assert s.send("owner", "POST", BASE, s.doc).status_code == 409
    assert s.send("owner", url=BASE).json()["projects"] == [{"id": ID, "title": "The Harbor", "role": "owner"}]
    audio = "/api/v1/audio/" + s.sources["owner"]
    for actor in ("owner", "editor", "viewer"):
        opened = s.send(actor)
        assert opened.status_code == 200 and opened.json() == s.doc
        assert opened.headers["etag"] == match["If-Match"]
        assert s.send(actor, url=audio, headers={"X-Story-Project": ID}).content == s.audio.getvalue()
    for actor in ("listener", "other", None):
        denied = s.send(actor, headers={"X-API-Key": "service-only"})
        assert denied.status_code == (403 if actor else 401)
        assert "The Harbor" not in denied.text
        assert s.send(actor, url=audio, headers={"X-Story-Project": ID}).status_code in (401, 403)
    for actor in ("viewer", "listener", "other"):
        assert s.send(actor, "PUT", URL, s.doc, match).status_code == 403
    assert s.send("owner", headers={"X-Story-Account": s.ids["other"]}).status_code == 401
    assert s.send("owner", "PUT", URL, s.doc, {**match, "Origin": "null"}).status_code == 403
    assert s.send("editor", "GET", URL + "/permissions").json()["role"] == "editor"
    assert s.send("owner", "POST", "/api/v1/invitations", {
        "kind": "project", "projectId": ID, "login": "another", "role": "viewer",
    }).status_code == 201
    assert s.send("owner", "POST", URL + "/permissions", {
        "permission": "offline", "enabled": "true", "accountId": s.ids["editor"],
    }).status_code == 200
    assert s.send("owner", "POST", URL + "/members", {
        "accountId": s.ids["editor"], "previousRole": "editor", "role": "remove",
    }).status_code == 200
    assert s.send("editor").status_code == 403
    assert s.send("editor", "PUT", URL, s.doc, match).status_code == 403


AUDIO_HASH = "X-Story-Audio-SHA256"
SCOPED = {"X-Story-Project": ID}


def _play(studio, *, actor="viewer", **headers):
    url = "/api/v1/audio/" + studio.sources["owner"]
    return studio.send(actor, url=url, headers={**SCOPED, **headers})


@pytest.mark.parametrize("damage", ["missing", "truncated", "ambiguous", "changed", "wrong_length", "linked", "directory_link"])
def test_attached_audio_rechecked_after_play_and_restorable(studio, damage, tmp_path):
    s = studio
    match = s.create()
    path = storage.audio_path(s.sources["owner"])
    data = path.read_bytes()
    assert _play(s).content == data
    if damage == "missing":
        path.unlink()
    elif damage == "truncated":
        path.write_bytes(data[:-2])
    elif damage == "ambiguous":
        path.with_suffix(".mp3").write_bytes(b"second file")
    elif damage == "changed":
        path.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
    elif damage == "wrong_length":
        path.write_bytes(data[:24] + (8000).to_bytes(4, "little") + data[28:])
    elif damage == "directory_link":
        path.parent.symlink_to(path.parent.rename(tmp_path / "elsewhere"), target_is_directory=True)
    else:
        (tmp_path / "duplicate").hardlink_to(path)

    for headers in ({}, {"Range": "bytes=0-15"}):
        reply = _play(s, **headers)
        assert reply.status_code == (404 if damage == "missing" else 422)
        assert AUDIO_HASH not in reply.headers and reply.headers["x-content-type-options"] == "nosniff"
        assert reply.json()["detail"] == ("unknown audio id" if damage == "missing" else "recording damaged")
    assert s.send("editor", "PUT", URL, s.doc, match).status_code == 400
    assert s.send("viewer").json() == s.doc
    assert s.send("owner").headers["etag"] == match["If-Match"]
    with catalog.connect(s.path) as db:
        assert not db.execute("SELECT * FROM story_versions").fetchall()
    if damage == "directory_link":
        path.parent.unlink()
        (tmp_path / "elsewhere").rename(path.parent)
    path.with_suffix(".mp3").unlink(missing_ok=True)
    (tmp_path / "duplicate").unlink(missing_ok=True)
    path.write_bytes(data)
    restored = _play(s)
    assert restored.content == data
    assert restored.headers[AUDIO_HASH] == hashlib.sha256(data).hexdigest()
    assert s.send("editor", "PUT", URL, s.doc, match).status_code == 200


def test_range_rechecks_even_the_tail_of_a_large_wav(studio):
    s = studio
    path = storage.audio_path(s.sources["owner"])
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, 16000, 0, "NONE", ""))
        out.writeframes(b"\x10\x00\xef\xff" * (8000 * 36))
    for clip in s.doc["project"]["clips"]:
        clip["sourceDuration"] = 36
    s.create()
    data = path.read_bytes()
    assert _play(s).content == data
    assert _play(s, Range="bytes=-5").content == data[-5:]
    path.write_bytes(data[:-1] + b"x")
    assert _play(s, Range="bytes=0-9").status_code == 422


def test_attached_audio_pin_ranges_and_delivery_race(studio, monkeypatch):
    from app import media_access

    s = studio
    s.create()
    path = storage.audio_path(s.sources["owner"])
    data = path.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    full = _play(s)
    assert full.headers.get(AUDIO_HASH) == digest and full.headers["content-type"] == "audio/wav"
    for interval, status in (("bytes=1-5", 206), ("bytes=0-2,9-10", 206), ("bytes=x", 400), ("bytes=999999-", 416)):
        reply = _play(s, Range=interval, **{"If-Range": full.headers["etag"]})
        assert reply.status_code == status and reply.headers["x-content-type-options"] == "nosniff"
        assert reply.headers.get(AUDIO_HASH) == (digest if status == 206 else None)
        if interval == "bytes=1-5":
            assert reply.content == data[1:6]

    # Reopening the source path after validating it could deliver unverified bytes.
    original = media_access._Recording.__call__
    snapshots = []

    async def replace(response, *args, **kwargs):
        snapshots.append(Path(response.path))
        assert snapshots[-1].stat().st_mode & 0o077 == 0
        path.write_bytes(b"x" * len(data))
        return await original(response, *args, **kwargs)

    monkeypatch.setattr(media_access._Recording, "__call__", replace)
    assert _play(s).content == data
    assert snapshots and all(not temp.exists() for temp in snapshots)
    assert _play(s).status_code == 422
    assert not list(path.parent.parent.glob(".play-*"))


async def test_attached_audio_disconnect_cleans_up_snapshot(studio):
    from app import media_access, story_audio

    s = studio
    s.create()
    with catalog.connect(s.path) as db:
        mid = db.execute("SELECT media_id FROM project_audio").fetchone()[0]
        attachment = story_audio.attachment(db, ID, s.sources["owner"], mid)
    response = media_access._verified_audio(attachment)
    temp = Path(response.path)
    assert temp.exists()

    async def disconnect(message):
        raise ConnectionError

    # FileResponse can listen for client messages concurrently. Keep that
    # channel idle so only the simulated write failure ends the response.
    incoming = asyncio.Queue()
    with pytest.raises(ConnectionError):
        await response({"type": "http", "method": "GET", "headers": []}, incoming.get, disconnect)
    assert not temp.exists()


def test_attached_audio_does_not_inspect_files_before_authorization(studio, monkeypatch):
    from app import legacy_inventory

    s = studio
    s.create()
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM memberships WHERE role='viewer'")

    def unexpected(*args, **kwargs):
        pytest.fail("unauthorized request inspected a private file")

    monkeypatch.setattr(legacy_inventory, "_inspect", unexpected)
    for who, code in ((None, 401), ("other", 403), ("listener", 403), ("viewer", 403)):
        reply = _play(s, actor=who)
        assert reply.status_code == code and AUDIO_HASH not in reply.headers


def test_pin_survives_park_reattachment_and_upgrade(studio):
    s = studio
    match = s.create()
    path = storage.audio_path(s.sources["owner"])
    data = path.read_bytes()
    hash_ = hashlib.sha256(data).hexdigest()
    path.write_bytes(data[:-2] + b"\x01\x02")
    for level in (10, 7, 11):
        catalog.migrate(s.path, level)
        assert _play(s).status_code == 422
        if level >= 10:
            assert s.send("editor", "PUT", URL, s.doc, match).status_code == 400
    other = copy.deepcopy(s.doc)
    other["project"]["id"] = "other"
    assert s.send("owner", "POST", BASE, other).status_code == 400
    empty = copy.deepcopy(s.doc)
    empty["project"]["clips"] = []
    cleared = s.send("editor", "PUT", URL, empty, match)
    assert cleared.status_code == 200 and _play(s).status_code == 404
    match = {"If-Match": cleared.headers["etag"]}
    assert s.send("owner", "PUT", URL, s.doc, match).status_code == 400
    path.write_bytes(data)
    assert s.send("owner", "PUT", URL, s.doc, match).status_code == 200
    assert _play(s).headers[AUDIO_HASH] == hash_


@pytest.mark.parametrize("studio", [{"target": 10}], indirect=True)
def test_legacy_document_duration_checks_and_first_pin(studio):
    s = studio
    tag = s.create()
    path = storage.audio_path(s.sources["owner"])
    data = path.read_bytes()
    for version in (10, 11):
        catalog.migrate(s.path, version)
        assert AUDIO_HASH not in _play(s).headers
        path.write_bytes(data[:24] + (8000).to_bytes(4, "little") + data[28:])
        assert _play(s).status_code == 422
        path.write_bytes(data)
        assert _play(s).content == data
    assert s.send("editor", "PUT", URL, s.doc, tag).status_code == 200
    assert _play(s).headers[AUDIO_HASH] == hashlib.sha256(data).hexdigest()


def test_attached_mp3_keeps_its_type_and_hash(studio):
    s = studio
    source = s.sources["owner"]
    path = storage.audio_path(source)
    path = path.rename(path.with_suffix(".mp3"))
    # 125 frames of 1,152 samples at 48 kHz = three seconds.
    frame = b"\xff\xfb\x94\x00" + bytes(380)
    data = frame * 125
    path.write_bytes(data)
    for clip in s.doc["project"]["clips"]:
        clip["sourceDuration"] = 3
    s.create()
    response = _play(s)
    assert response.content == data and response.headers["content-type"] == "audio/mpeg"
    assert response.headers.get(AUDIO_HASH) == hashlib.sha256(data).hexdigest()
    path.write_bytes(data[:-1] + b"x")
    assert _play(s).status_code == 422
    path.write_bytes(data[:-1])
    assert _play(s).status_code == 422
    path.write_bytes(data)
    assert _play(s).content == data


def test_linked_recording_must_match_the_saved_format_and_document(studio):
    s = studio
    s.create()
    with catalog.connect(s.path) as db:
        db.execute("UPDATE recording_hashes SET suffix='.mp3'")
    assert _play(s).status_code == 422
    with catalog.connect(s.path) as db:
        db.execute("UPDATE recording_hashes SET suffix='.wav'")
        db.execute("UPDATE story_documents SET body=?", (b"{}",))
    assert _play(s).status_code == 422


def test_failed_write_rolls_back_new_pin(studio, monkeypatch):
    s = studio
    real = sqlite3.connect

    def interrupt(*args, **kwargs):
        db = real(*args, **kwargs)
        db.set_authorizer(lambda action, table, *_: sqlite3.SQLITE_DENY
                          if action == sqlite3.SQLITE_INSERT and table == "story_documents" else sqlite3.SQLITE_OK)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupt)
        assert s.send("owner", "POST", BASE, s.doc).status_code == 503
    with catalog.connect(s.path) as db:
        for table in ("projects", "story_documents", "project_audio", "recording_hashes"):
            assert not db.execute(f"SELECT * FROM {table}").fetchall()
    s.create()
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT COUNT(*) FROM recording_hashes").fetchone()[0] == 1


def test_title_only_compatibility_and_rename(studio):
    s = studio
    response = s.send("owner", "POST", BASE, {"title": "  River  "})
    assert response.status_code == 201
    path = BASE + "/" + response.json()["id"]
    before = s.send("owner", url=path)
    doc = before.json()
    assert doc["project"]["name"] == "River" and doc["project"]["clips"] == []
    assert len(doc["project"]["tracks"]) == 3
    assert s.send("owner", "POST", path + "/tracks", {
        "trackId": "track-voice", "previousName": "Voice", "name": "Dialogue",
    }).status_code == 200
    after = s.send("owner", url=path)
    assert after.json()["project"]["tracks"][0]["name"] == "Dialogue"
    assert after.headers["etag"] != before.headers["etag"]
    doc = after.json()
    doc["project"]["name"] = "River at dawn"
    assert s.send("owner", "PUT", path, doc, {"If-Match": after.headers["etag"]}).json() == doc
    assert s.send("owner", url=BASE).json()["projects"][0]["title"] == "River at dawn"
    assert s.send("owner", url=path).json() == doc


def test_existing_tracks_and_concurrent_save(studio):
    s = studio
    match = s.create()
    rename = {"trackId": "voice-2", "previousName": "Chorus", "name": "Ensemble"}
    changed = s.send("editor", "POST", URL + "/tracks", rename)
    assert changed.status_code == 200
    s.doc["project"]["tracks"][1]["name"] = "Ensemble"
    assert changed.json()["tracks"] == s.doc["project"]["tracks"]
    opened = s.send("owner")
    assert opened.json() == s.doc
    assert s.send("owner", "PUT", URL, s.doc).status_code == 428
    assert s.send("owner", "PUT", URL, s.doc, match).status_code == 412
    match = {"If-Match": opened.headers["etag"]}
    renamed = copy.deepcopy(s.doc)
    renamed["project"]["name"] = "New name"
    assert s.send("editor", "PUT", URL, renamed, match).status_code == 403
    renamed["project"]["id"] = "wrong-project"
    assert s.send("owner", "PUT", URL, renamed, match).status_code == 400

    def save(start):
        edit = copy.deepcopy(s.doc)
        edit["project"]["clips"][0]["start"] = start
        return s.send("editor", "PUT", URL, edit, match)

    with ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(save, (3, 7)))
    assert sorted(r.status_code for r in replies) == [200, 412]
    winner = next(r for r in replies if r.status_code == 200)
    assert s.send("viewer").json() == winner.json()
    assert winner.headers["etag"] != match["If-Match"]


def test_bad_documents_and_unauthorized_audio_leave_no_trace(studio):
    s = studio
    payload = json.dumps(s.doc)
    for raw in (
        payload.replace('"schemaVersion": 1', '"schemaVersion": 2'),
        payload.replace('"schemaVersion": 1', '"schemaVersion": 1, "schemaVersion": 1'),
        payload.replace('"gain": 0.375', '"gain": NaN'),
        payload.replace('"offset": 0.125', '"offset": 3'),
        payload.replace('"clip-2"', '"clip-1"'),
        payload.replace('"sourceDuration": 1', '"sourceDuration": 5'),
        payload.replace('"tracks":', '"token": "private", "tracks":'),
    ):
        response = s.send("owner", "POST", BASE, raw=raw, headers={"Content-Type": "application/json"})
        assert response.status_code == 400 and "private" not in response.text
    assert s.send("owner", "POST", BASE, raw=b"x" * (1024 * 1024 + 1),
                  headers={"Content-Type": "application/json"}).status_code == 413
    assert s.send("owner", "POST", BASE, raw="text").status_code == 415
    assert s.send("editor", "POST", BASE, s.doc).status_code == 403
    for source in (s.sources["other"], "unregistered"):
        denied = copy.deepcopy(s.doc)
        denied["project"]["clips"][0]["audioId"] = source
        assert s.send("owner", "POST", BASE, denied).status_code == 403
    with catalog.connect(s.path) as db:
        assert not db.execute("SELECT * FROM projects").fetchall()
        assert not db.execute("SELECT * FROM project_audio").fetchall()
    assert s.send("owner", "POST", BASE, s.doc).status_code == 201


def test_attachment_replacement_rollback_and_restore(studio, monkeypatch):
    s = studio
    match = s.create()
    changed = copy.deepcopy(s.doc)
    changed["project"].update(name="Empty project", clips=[])
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT count(*) FROM project_audio").fetchone()[0] == 1
    real = sqlite3.connect

    def interrupt(*args, **kwargs):
        db = real(*args, **kwargs)

        def authorize(action, table, *unused):
            if action == sqlite3.SQLITE_UPDATE and table == "story_documents":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorize)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupt)
        assert s.send("owner", "PUT", URL, changed, match).status_code == 503
    assert s.send("viewer").json() == s.doc
    assert s.send("viewer", url=BASE).json()["projects"][0]["title"] == "The Harbor"
    assert s.send("owner", "PUT", URL, changed, match).json() == changed
    audio = "/api/v1/audio/" + s.sources["owner"]
    assert s.send("viewer", url=audio, headers={"X-Story-Project": ID}).status_code == 404
    assert s.send("owner", url=audio).content == s.audio.getvalue()


def test_downgrade_and_damaged_links_fail_closed(studio):
    s = studio
    s.create()
    catalog.migrate(s.path, 7)
    assert s.send("owner").status_code == 503
    assert s.send("owner", "POST", URL + "/tracks", {
        "trackId": "track-music", "previousName": "Music", "name": "Renamed",
    }).status_code == 503
    catalog.migrate(s.path)
    assert s.send("owner").json() == s.doc
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM project_audio")
    assert s.send("viewer").status_code == 503


@pytest.mark.parametrize("failure", ["parked", "broken", "lost"])
def test_owner_can_still_revoke_when_timeline_unavailable(studio, failure):
    s = studio
    s.create()
    if failure == "parked":
        catalog.migrate(s.path, 7)
    else:
        with catalog.connect(s.path) as db:
            if failure == "broken":
                db.execute("UPDATE story_documents SET body=?", (b"{}",))
            else:
                db.execute("DELETE FROM story_documents")
    access = s.send("owner", url=URL + "/access")
    assert access.status_code == 200 and "tracks" not in access.json()
    assert access.json()["members"] and access.json()["timelineUnavailable"]
    assert s.send("owner", url=URL + "/tracks").status_code == 503
    assert s.send("owner", "POST", URL + "/tracks", {
        "trackId": "track-music", "previousName": "Music", "name": "New",
    }).status_code == 503
    outcome = s.send("owner", "POST", URL + "/members", {
        "accountId": s.ids["editor"], "previousRole": "editor", "role": "remove",
    })
    assert outcome.status_code == 200 and all(m["role"] != "editor" for m in outcome.json()["members"])
    assert s.send("editor", url="/api/v1/audio/" + s.sources["owner"],
                  headers={"X-Story-Project": ID}).status_code == 403
    catalog.migrate(s.path)
    assert s.send("editor").status_code == 403
    assert s.send("owner").status_code == (200 if failure == "parked" else 503)


def test_retained_audio_protects_files_without_extending_access(studio):
    s = studio
    tag = s.create()
    other = copy.deepcopy(s.doc)
    other["project"]["id"] = "second"
    second = s.send("owner", "POST", BASE, other)
    assert second.status_code == 201
    original = s.send("owner").content
    # Two clips use the same recording. Losing the last one must end
    # access here without breaking the other story or the older edit.
    source = s.sources["owner"]
    audio = "/api/v1/audio/" + source
    scoped = {"X-Story-Project": ID}
    edit = copy.deepcopy(s.doc)
    for count in (1, 0):
        edit["project"]["clips"].pop()
        result = s.send("editor", "PUT", URL, edit, tag)
        assert result.status_code == 200
        tag = {"If-Match": result.headers["etag"]}
        assert s.send("viewer", url=audio, headers=scoped).status_code == (200 if count else 404)
    assert s.send("editor", "PUT", URL, s.doc, tag).status_code == 403
    assert s.send("owner", "DELETE", audio).status_code == 403
    assert s.send("owner", url=audio, headers={"X-Story-Project": "second"}).content == s.audio.getvalue()
    with catalog.connect(s.path) as db:
        mid = db.execute("SELECT id FROM media WHERE source_id=?", (source,)).fetchone()[0]
        assert [tuple(r) for r in db.execute("SELECT * FROM project_audio")] == [("second", mid)]
        assert db.execute("SELECT body FROM story_versions WHERE revision=1").fetchone()[0] == original
        assert [tuple(r) for r in db.execute("SELECT * FROM version_audio ORDER BY revision")] == [
            (ID, 1, mid), (ID, 2, mid),
        ]

    other["project"]["clips"] = []
    assert s.send("owner", "PUT", BASE + "/second", other, {"If-Match": second.headers["etag"]}).status_code == 200
    assert s.send("owner", "DELETE", audio).status_code == 403
    for level in (9, 8, 1, 9):
        catalog.migrate(s.path, level)
        with catalog.connect(s.path) as db, pytest.raises(sqlite3.IntegrityError):
            db.execute("DELETE FROM media WHERE id=?", (mid,))
    with catalog.connect(s.path) as db:
        assert not db.execute("SELECT * FROM project_audio").fetchall()
        assert db.execute("SELECT count(*) FROM version_audio WHERE media_id=?", (mid,)).fetchone()[0] == 3
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    # Downgrading to one intentionally ends sessions, even after upgrade.
    assert s.send("owner", url=audio).status_code == 401
    assert storage.audio_path(source).read_bytes() == s.audio.getvalue()


def test_track_rename_preserves_prior_audio_and_body(studio):
    s = studio
    first_tag = s.create()
    original = s.send("owner").content
    before = int(time.time())
    rename = {"trackId": "voice-2", "previousName": "Chorus", "name": "Quartet"}
    assert s.send("editor", "POST", URL + "/tracks", rename).status_code == 200
    assert s.send("owner", "PUT", URL, s.doc, first_tag).status_code == 412
    renamed = s.send("owner")
    assert renamed.json()["project"]["tracks"][1]["name"] == "Quartet"
    with catalog.connect(s.path) as db:
        row, = db.execute("SELECT project_id, revision, body, superseded_at FROM story_versions")
        assert tuple(row)[:3] == (ID, 1, original)
        assert before <= row["superseded_at"] <= int(time.time())
        mid = db.execute("SELECT media_id FROM project_audio").fetchone()[0]
        assert [tuple(r) for r in db.execute("SELECT * FROM version_audio")] == [(ID, 1, mid)]
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO version_audio VALUES (?,2,?)", (ID, mid))


def test_version_storage_required_before_replacing_document(studio):
    s = studio
    match = s.create()
    catalog.migrate(s.path, 8)
    assert s.send("owner").json() == s.doc
    assert s.send("owner", "PUT", URL, s.doc, match).status_code == 503
    assert s.send("owner", "POST", URL + "/tracks", {
        "trackId": "voice-2", "previousName": "Chorus", "name": "Quartet",
    }).status_code == 503
    other = copy.deepcopy(s.doc)
    other["project"]["id"] = "new"
    assert s.send("owner", "POST", BASE, other).status_code == 503
    catalog.migrate(s.path)
    assert s.send("owner", "PUT", URL, s.doc, match).status_code == 200


def test_missing_current_document_with_only_history_never_looks_new(studio):
    s = studio
    match = s.create()
    s.doc["project"]["clips"] = []
    assert s.send("owner", "PUT", URL, s.doc, match).status_code == 200
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM story_documents")
    for level in (9, 8, 7, 9):
        catalog.migrate(s.path, level)
        assert s.send("owner").status_code == 503
        assert s.send("owner", url=URL + "/access").json()["timelineUnavailable"]


def test_empty_revision_and_every_distinct_source_survive_replacement(studio):
    s = studio
    clips = s.doc["project"]["clips"]
    second = storage.save_audio(s.audio.getvalue())
    with catalog.connect(s.path) as db:
        records.register_media(db, s.ids["owner"], "audio", second)
    clips[1]["audioId"] = second
    tag = s.create()
    empty = copy.deepcopy(s.doc)
    empty["project"]["clips"] = []
    cleared = s.send("owner", "PUT", URL, empty, tag)
    assert cleared.status_code == 200
    with catalog.connect(s.path) as db, pytest.raises(sqlite3.IntegrityError):
        db.execute("DELETE FROM media WHERE source_id=?", (second,))
    assert s.send("owner", "PUT", URL, s.doc, {"If-Match": cleared.headers["etag"]}).status_code == 200
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT body FROM story_versions WHERE revision=2").fetchone()[0] == cleared.content
        refs = db.execute("SELECT revision, source_id FROM version_audio JOIN media ON media_id=id")
        assert {tuple(row) for row in refs} == {(1, second), (1, s.sources["owner"])}


@pytest.mark.parametrize("missing", [None, "STORY_CATALOG", "STORY_ORIGIN"])
def test_legacy_file_deletion_cannot_unlink_account_media(studio, monkeypatch, missing):
    s = studio
    tag = s.create()
    s.doc["project"]["clips"] = []
    assert s.send("owner", "PUT", URL, s.doc, tag).status_code == 200
    source = s.sources["owner"]
    metadata = storage.audio_meta(source)
    if missing:
        monkeypatch.delenv(missing)
    assert not storage.delete_audio(source)
    assert storage.audio_path(source).read_bytes() == s.audio.getvalue()
    assert storage.audio_meta(source) == metadata


LIBRARY = BASE + "?view=library"
TITLE = URL + "/title"
RENAME = {"title": "  Dawn · 2  ", "previousTitle": "The Harbor", "revision": "1"}


def library(s, who="owner"):
    response = s.send(who, url=LIBRARY)
    assert response.status_code == 200
    return response.json()["projects"]


def test_library_activity_is_private_and_tracks_real_edits(studio, monkeypatch):
    s = studio
    now = int(time.time()) + .125
    monkeypatch.setattr(time, "time", lambda: now)
    match = s.create()
    first = {"id": ID, "title": "The Harbor", "role": "owner", "revision": 1, "updatedAt": int(now * 1000)}
    assert library(s) == [first]
    assert library(s, "other") == []
    for role in ("editor", "viewer"):
        assert library(s, role) == [dict(first, role=role)]

    now += 4
    new = s.send("owner", "POST", BASE, {"title": "Zither"}).json()
    assert new == {"id": new["id"], "title": "Zither", "role": "owner"}
    assert library(s) == [dict(new, updatedAt=int(now * 1000), revision=0), first]
    assert s.send("owner", url=BASE).json()["projects"] == [
        {"id": ID, "title": "The Harbor", "role": "owner"}, new,
    ]
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO memberships VALUES (?,?,'listener')", (new["id"], s.ids["listener"]))
    # Redacting timestamps alone would still leak edits through sort order.
    public = [dict(row, role="listener", updatedAt=None, revision=None) for row in [first, new]]
    assert library(s, "listener") == public

    now += 4
    s.doc["project"]["clips"][1]["gain"] = .5
    saved = s.send("editor", "PUT", URL, s.doc, match)
    assert saved.status_code == 200
    assert library(s)[0] == dict(first, updatedAt=int(now * 1000), revision=2)
    assert library(s, "listener") == public
    now += 4
    rename = {"trackId": "voice-2", "previousName": "Chorus", "name": "Ensemble"}
    assert s.send("editor", "POST", URL + "/tracks", rename).status_code == 200
    changed = dict(first, updatedAt=int(now * 1000), revision=3)
    assert library(s)[0] == changed
    now += 4
    assert s.send("editor", "POST", URL + "/tracks", rename).status_code == 409
    opened = s.send("owner")
    noop = dict(rename, previousName="Ensemble")
    assert s.send("owner", "POST", URL + "/tracks", noop).status_code == 200
    assert library(s)[0] == changed
    headers = {"If-Match": opened.headers["etag"]}
    assert s.send("owner", "PUT", URL, opened.json(), headers).status_code == 200
    assert library(s)[0]["updatedAt"] == changed["updatedAt"]


def test_library_open_role_follows_current_access(studio):
    s = studio
    match = s.create()
    for role in ("owner", "editor", "viewer"):
        assert s.send(role).headers["X-Story-Role"] == role
    s.doc["project"]["clips"][0]["gain"] = 1
    saved = s.send("editor", "PUT", URL, s.doc, match)
    assert saved.headers["X-Story-Role"] == "editor"
    previous = "editor"
    for next_role in ("viewer", "listener"):
        change = {"accountId": s.ids["editor"], "previousRole": previous, "role": next_role}
        assert s.send("owner", "POST", URL + "/members", change).status_code == 200
        opened = s.send("editor")
        if next_role == "viewer":
            assert opened.headers["X-Story-Role"] == "viewer"
            assert opened.headers["etag"] == saved.headers["etag"] and opened.content == saved.content
        else:
            assert opened.status_code == 403 and "X-Story-Role" not in opened.headers
        previous = next_role


def test_library_rename_keeps_snapshot_links_and_missing_audio(studio, monkeypatch):
    s = studio
    tag = s.create()
    original = s.send("owner").content
    storage.audio_path(s.sources["owner"]).unlink()
    now = int(time.time()) + 5
    monkeypatch.setattr(time, "time", lambda: now)
    result = s.send("owner", "POST", TITLE, RENAME)
    assert result.status_code == 200
    expected = {"id": ID, "title": "Dawn · 2", "role": "owner", "revision": 2, "updatedAt": now * 1000}
    assert result.json() == expected == library(s)[0]
    assert result.headers["X-Story-Role"] == "owner"
    now += 1
    noop = {"title": "Dawn · 2", "previousTitle": "Dawn · 2", "revision": "2"}
    assert s.send("owner", "POST", TITLE, noop).json() == expected
    reopened = s.send("viewer")
    s.doc["project"]["name"] = expected["title"]
    assert reopened.json() == s.doc
    assert result.headers["etag"] == reopened.headers["etag"] != tag["If-Match"]
    assert s.send("owner", "PUT", URL, s.doc, tag).status_code == 412
    with catalog.connect(s.path) as db:
        assert [tuple(row) for row in db.execute("SELECT project_id, revision, body FROM story_versions")] == [
            (ID, 1, original),
        ]
        mid = db.execute("SELECT id FROM media WHERE source_id=?", (s.sources["owner"],)).fetchone()[0]
        assert [tuple(row) for row in db.execute("SELECT * FROM project_audio")] == [(ID, mid)]
        assert [tuple(row) for row in db.execute("SELECT * FROM version_audio")] == [(ID, 1, mid)]


def test_library_legacy_track_and_title_changes(studio, monkeypatch):
    s = studio
    now = int(time.time())
    monkeypatch.setattr(time, "time", lambda: now)
    new = s.send("owner", "POST", BASE, {"title": "Old"}).json()
    path = BASE + "/" + new["id"]
    now += 1
    change = {"trackId": "track-voice", "previousName": "Voice", "name": "Lead"}
    assert s.send("owner", "POST", path + "/tracks", change).status_code == 200
    assert library(s) == [dict(new, updatedAt=now * 1000, revision=0)]
    before = s.send("owner", url=path)
    now += 1
    body = {"title": "New", "previousTitle": "Old", "revision": "0"}
    renamed = s.send("owner", "POST", path + "/title", body)
    assert renamed.json() == dict(new, title="New", updatedAt=now * 1000, revision=0)
    reopened = s.send("owner", url=path)
    assert reopened.headers["etag"] == renamed.headers["etag"] != before.headers["etag"]
    assert reopened.json()["project"]["tracks"][0]["name"] == "Lead"
    assert s.send("owner", "POST", path + "/title", body).status_code == 409
    now += 1
    noop = s.send("owner", "POST", path + "/title", dict(body, previousTitle="New"))
    assert noop.json() == renamed.json() and noop.headers["etag"] == renamed.headers["etag"]


def test_library_title_requires_exact_owner_and_fresh_row(studio):
    s = studio
    s.create()
    for who in ("editor", "viewer", "listener", "other", None):
        denied = s.send(who, "POST", TITLE, RENAME)
        assert denied.status_code == (403 if who else 401)
        assert "Harbor" not in denied.text
    assert s.send("owner", "POST", TITLE, RENAME, {"X-Story-Account": s.ids["other"]}).status_code == 401
    for edit in ({"revision": "0"}, {"previousTitle": "Old"}):
        assert s.send("owner", "POST", TITLE, {**RENAME, **edit}).status_code == 409
    for edit in ({"revision": 1}, {"revision": "01"}, {"revision": "-1"}, {"actor": "owner"},
                 {"title": "x" * 161}, {"title": " "}, {"title": "a\x00b"}):
        assert s.send("owner", "POST", TITLE, {**RENAME, **edit}).status_code == 400
    assert s.send("owner").json() == s.doc

    def rename(name):
        return s.send("owner", "POST", TITLE, dict(RENAME, title=name))

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(rename, ["One", "Two"]))
    assert sorted(r.status_code for r in results) == [200, 409]
    winner = next(r.json() for r in results if r.status_code == 200)
    assert library(s) == [winner] and winner["revision"] == 2


def test_library_parked_metadata_and_old_projects(studio, monkeypatch):
    s = studio
    s.create()
    before = library(s)[0]
    catalog.migrate(s.path, 9)
    assert s.send("owner", url=LIBRARY).status_code == 503
    assert s.send("owner", "POST", TITLE, RENAME).status_code == 503
    assert s.send("owner").json() == s.doc
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO projects VALUES ('older', ?, 'Before upgrade')", (s.ids["owner"],))
    for version in (7, 4, 9, 10, 10):
        catalog.migrate(s.path, version)
    assert library(s) == [before, {"id": "older", "title": "Before upgrade", "role": "owner",
                                  "revision": 0, "updatedAt": None}]

    # A legacy write during rollback must not revive the original timestamp on upgrade.
    catalog.migrate(s.path, 9)
    now = int(time.time()) + 10
    monkeypatch.setattr(time, "time", lambda: now)
    rename = {"trackId": "voice-2", "previousName": "Chorus", "name": "New track"}
    assert s.send("editor", "POST", URL + "/tracks", rename).status_code == 200
    catalog.migrate(s.path)
    assert library(s)[0] == dict(before, revision=2, updatedAt=now * 1000)


def test_library_activity_failure_rolls_back_rename(studio, monkeypatch):
    s = studio
    s.create()
    before = s.path.read_bytes()
    real = sqlite3.connect

    def interrupt(*args, **kwargs):
        db = real(*args, **kwargs)

        def authorize(action, table, *unused):
            if table == "project_activity" and action in (sqlite3.SQLITE_UPDATE, sqlite3.SQLITE_INSERT):
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorize)
        return db

    monkeypatch.setattr(sqlite3, "connect", interrupt)
    assert s.send("owner", "POST", TITLE, RENAME).status_code == 503
    assert s.path.read_bytes() == before


def test_library_open_rename_checks_snapshot_even_at_revision_zero(studio):
    s = studio
    new = s.send("owner", "POST", BASE, {"title": "Old"}).json()
    path = BASE + "/" + new["id"]
    original = s.send("owner", url=path)
    track = {"trackId": "track-voice", "previousName": "Voice", "name": "Changed elsewhere"}
    assert s.send("owner", "POST", path + "/tracks", track).status_code == 200
    current = s.send("owner", url=path)
    assert library(s)[0]["revision"] == 0
    body = {"title": "New", "previousTitle": "Old", "revision": "0"}
    url = path + "/title"
    for wrong in (original.headers["etag"], "*", ""):
        assert s.send("owner", "POST", url, body, {"If-Match": wrong}).status_code == 412
    tag = current.headers["etag"]
    headers = [("Origin", ORIGIN), *s.cookies["owner"].items(), ("If-Match", tag), ("If-Match", tag)]
    with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
        assert client.post(url, json=body, headers=headers).status_code == 412
    assert s.send("owner", url=path).content == current.content

    renamed = s.send("owner", "POST", url, body, {"If-Match": tag})
    assert renamed.status_code == 200
    opened = s.send("owner", url=path)
    assert opened.headers["etag"] == renamed.headers["etag"] != tag
    assert opened.json()["project"]["tracks"][0]["name"] == "Changed elsewhere"
    assert s.send("owner", "POST", url, body, {"If-Match": tag}).status_code == 412


COPY = URL + "/copy"
TARGET = {"id": "owned-take-two", "title": "  Across the water 🎭  "}


def test_project_copy_is_a_new_private_document_in_the_callers_library(studio):
    s = studio
    match = s.create()
    before = library(s)[0]
    copy_url = BASE + "/" + TARGET["id"]
    made = s.send("owner", "POST", COPY, TARGET, {**match, "X-Story-Account": s.ids["owner"]})
    assert made.status_code == 201 and made.headers["X-Story-Role"] == "owner"
    expected = copy.deepcopy(s.doc)
    expected["project"].update(id=TARGET["id"], name=TARGET["title"].strip())
    assert made.json() == expected
    assert s.send("owner", url=copy_url).content == made.content
    assert made.headers["etag"] == f'"1-{hashlib.sha256(made.content).hexdigest()}"'
    copied = {"id": TARGET["id"], "title": TARGET["title"].strip(), "role": "owner",
              "updatedAt": int(made.headers["X-Story-Updated-At"]), "revision": 1}
    assert sorted(library(s), key=lambda r: r["id"]) == [before, copied]
    # Replaying a timed-out POST cannot make two stories or reset the copy.
    assert s.send("owner", "POST", COPY, TARGET, match).status_code == 409
    assert len(library(s)) == 2
    assert s.send("owner").headers["etag"] == match["If-Match"]
    for who in ("editor", "viewer", "listener", "other"):
        assert s.send(who, url=copy_url).status_code == 403
        assert not any(p["id"] == TARGET["id"] for p in library(s, who))


def test_project_copy_eligibility_is_per_story_and_rechecked_on_use(studio):
    s = studio
    match = s.create()
    # The full account is also an administrator. That confers no copy grant.
    uid = s.ids["other"]
    with catalog.connect(s.path) as db:
        second = records.create_project(db, s.ids["owner"], "Another")
        db.executemany("INSERT INTO memberships VALUES (?,?,'editor')", [(ID, uid), (second, uid)])

    def grant(key, enabled=True):
        result = s.send("owner", "POST", URL + "/permissions", {
            "permission": key, "enabled": "true" if enabled else "false", "accountId": uid,
        })
        assert result.status_code == 200

    def eligible():
        return [p["id"] for p in library(s, "other") if p.get("canCopy") is True]

    for key in ("approveMix", "offline"):
        grant(key)
    assert eligible() == []
    for who in ("other", "viewer", "listener", "editor"):
        denied = s.send(who, "POST", COPY, TARGET, match)
        assert denied.status_code == 403
        assert "Harbor" not in denied.text and "etag" not in denied.headers
    grant("copy")
    assert eligible() == [ID]
    for who in ("viewer", "listener", "editor", "owner"):
        assert all("canCopy" not in p for p in library(s, who))
    assert all("canCopy" not in p for p in s.send("other", url=BASE).json()["projects"])
    grant("copy", False)
    assert eligible() == []
    assert s.send("other", "POST", COPY, TARGET, match).status_code == 403
    grant("copy")
    copied = s.send("other", "POST", COPY, TARGET, match)
    assert copied.status_code == 201 and copied.headers["X-Story-Role"] == "owner"
    assert s.send("owner", "POST", URL + "/members", {
        "accountId": uid, "previousRole": "editor", "role": "remove",
    }).status_code == 200
    assert s.send("other").status_code == 403
    assert s.send("other", url=BASE + "/" + TARGET["id"]).content == copied.content
    assert s.send("owner", url=BASE + "/" + TARGET["id"]).status_code == 403
    assert s.send("other", "POST", COPY, {**TARGET, "id": "third"}, match).status_code == 403


def test_project_copy_hint_ignores_stale_grantors_and_guest_rows(studio):
    s = studio
    s.create()
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO memberships VALUES (?,?,'editor')", (ID, s.ids["other"]))
        for account, grantor in (("viewer", "owner"), ("editor", "owner"), ("other", "viewer")):
            db.execute("INSERT INTO editor_grants VALUES (?,?,'copy',?)", (ID, s.ids[account], s.ids[grantor]))
        # Exercise mixed roles in a single library. Being an Editor on a
        # second story must never expose the stale grant on the first.
        second = records.create_project(db, s.ids["owner"], "Second")
        db.execute("INSERT INTO memberships VALUES (?,?,'editor')", (second, s.ids["viewer"]))
    for who in ("viewer", "editor", "other"):
        assert all("canCopy" not in item for item in library(s, who))


def test_project_copy_requires_a_current_source_without_accepting_client_content(studio):
    s = studio
    match = s.create()
    assert s.send(None, "POST", COPY, TARGET, {**match, "X-API-Key": "service-only"}).status_code == 401
    assert s.send("owner", "POST", COPY, TARGET, {**match, "X-Story-Account": s.ids["other"]}).status_code == 401
    assert s.send("owner", "POST", COPY, TARGET, {**match, "Origin": "null"}).status_code == 403
    assert s.send("owner", "POST", COPY, TARGET).status_code == 428
    assert s.send("owner", "POST", COPY, TARGET, {"If-Match": "*"}).status_code == 412
    headers = {**match, "Content-Type": "application/json"}
    for bad in ({"id": "x"}, {**TARGET, "owner": s.ids["other"]}, {**TARGET, "text": "not shared"},
                {**TARGET, "project": s.doc}, {**TARGET, "title": "\ud800"}):
        result = s.send("owner", "POST", COPY, headers=headers, raw=json.dumps(bad))
        assert result.status_code == 400 and "not shared" not in result.text
    assert s.send("owner", "POST", COPY, headers=headers, raw='{"id":"x","id":"y","title":"Z"}').status_code == 400
    s.doc["project"]["clips"][0]["label"] = "A new line"
    latest = s.send("owner", "PUT", URL, s.doc, match)
    assert latest.status_code == 200
    assert s.send("owner", "POST", COPY, TARGET, match).status_code == 412
    storage.audio_path(s.sources["owner"]).write_bytes(b"bad")
    result = s.send("owner", "POST", COPY, TARGET, {"If-Match": latest.headers["etag"]})
    assert result.status_code == 400 and "A new line" not in result.text
    assert [p["id"] for p in library(s)] == [ID]


@pytest.mark.parametrize("studio", [{"target": 10}], indirect=True)
def test_project_copy_waits_for_recording_pins(studio):
    s = studio
    match = s.create()
    assert s.send("owner", "POST", COPY, TARGET, match).status_code == 503
    assert [p["id"] for p in library(s)] == [ID]
    catalog.migrate(s.path, target=11)
    assert s.send("owner", "POST", COPY, TARGET, match).status_code == 201

EDIT = {"editId": "86217737-d580-47e9-a496-fe249be4b179", "projectId": ID, "clipId": "clip-1",
        "baseRevision": 1, "kind": "trimEnd", "before": 0.875, "after": 0.625}
NEXT = "131ee7e8-47e0-4ee3-aec5-72db6bf7b42d"


def submit(s, match, edit=EDIT, actor="editor", **extra):
    headers = {**SCOPED, **match, "X-Story-Account": s.ids[actor], **extra}
    return s.send(actor, "POST", URL + "/edits", edit, headers)


def test_edit_lost_reply_after_other_writes_and_access_loss(studio):
    s = studio
    match = s.create()
    assert s.send("editor").headers.get("X-Story-Edits") == "1"
    first = submit(s, match)
    assert first.status_code == 200
    assert first.headers["x-story-edit-id"] == EDIT["editId"]
    assert first.headers["x-story-edit-revision"] == "2"
    assert first.headers["x-story-role"] == "editor"
    expected = copy.deepcopy(s.doc)
    expected["project"]["clips"][0]["duration"] = 0.625
    assert first.json() == expected
    again = submit(s, match, dict(reversed(list(EDIT.items()))))
    assert again.content == first.content and again.headers["etag"] == first.headers["etag"]
    new = {"If-Match": first.headers["etag"]}
    assert submit(s, match, dict(EDIT, after=0.5)).status_code == 409
    assert submit(s, new).status_code == 409
    assert submit(s, match, actor="owner").status_code == 412
    # Same ID from a different account never returns another person's receipt.
    other = submit(s, new, dict(EDIT, baseRevision=2, before=0.625, after=0.5), "owner")
    assert other.status_code == 200
    replay = submit(s, match)
    assert replay.headers["x-story-edit-revision"] == "2"
    assert replay.headers["etag"] == other.headers["etag"]
    assert replay.json() == other.json() == s.send("viewer").json()
    with catalog.connect(s.path) as db:
        rows = db.execute("SELECT * FROM timeline_edits ORDER BY revision").fetchall()
        assert [r["revision"] for r in rows] == [2, 3]
        assert rows[0]["actor_id"] == s.ids["editor"] and json.loads(rows[0]["intent"]) == EDIT
        assert rows[0]["parent_etag"] == match["If-Match"]
        assert [r[0] for r in db.execute("SELECT revision FROM story_versions ORDER BY revision")] == [1, 2]
        assert db.execute("SELECT COUNT(*) FROM version_audio").fetchone()[0] == 2
        db.execute("UPDATE memberships SET role='viewer' WHERE account_id=?", (s.ids["editor"],))
    assert submit(s, match).status_code == 403


@pytest.mark.parametrize("kind,before,after,patch", [
    ("move", 0.25, 14, {"start": 14}),
    ("trimStart", 0.125, 0.25, {"start": 0.375, "offset": 0.25, "duration": 0.75}),
    ("trimStart", 0.125, 0, {"start": 0.125, "offset": 0, "duration": 1}),
    ("trimEnd", 0.875, 0.1, {"duration": 0.1}),
    ("gain", 0.375, 0, {"gain": 0}),
    ("fadeIn", 1.5, 0, {"fadeIn": 0}),
    ("fadeOut", 0.1, 0.8, {"fadeOut": 0.8}),
])
def test_edit_changes_only_intended_values(studio, kind, before, after, patch):
    s = studio
    result = submit(s, s.create(), dict(EDIT, kind=kind, before=before, after=after))
    assert result.status_code == 200
    expected = copy.deepcopy(s.doc)
    expected["project"]["clips"][0].update(patch)
    assert result.json() == expected == s.send("owner").json()


def test_edit_scope_input_and_version_guards(studio):
    s = studio
    # The second clip has room in the source past its current right edge.
    # A left trim must not extend that edge just to satisfy minimum length.
    s.doc["project"]["clips"][1]["duration"] = 0.5
    match = s.create()
    for actor in ("listener", "viewer", "other"):
        assert submit(s, match, actor=actor).status_code == 403
    for key, value, status in [("X-Story-Account", "wrong", 401), ("X-Story-Project", "wrong", 403),
                               ("Origin", "null", 403), ("If-Match", "*", 412)]:
        assert submit(s, match, **{key: value}).status_code == status
    assert submit(s, {}).status_code == 428
    assert s.send("editor", "POST", URL + "/edits", EDIT, {**match, **SCOPED}).status_code == 401
    for fields in ({"actorId": "secret"}, {"projectId": "wrong"}, {"after": 1.5}, {"after": 0.01},
                   {"kind": "trimStart", "clipId": "clip-2", "before": 0.125, "after": 0.6},
                   {"kind": "trimStart", "before": 0.125, "after": 0.91}):
        response = submit(s, match, dict(EDIT, **fields))
        assert response.status_code == 400 and "secret" not in response.text
    for fields in ({"baseRevision": 2}, {"baseRevision": 0}, {"before": 0.7}, {"clipId": "missing"}):
        assert submit(s, match, dict(EDIT, **fields)).status_code == 412
    assert s.send("owner").headers["etag"] == match["If-Match"]


def test_edit_queued_while_saving_needs_current_tag_and_unbroken_chain(studio):
    s = studio
    match = s.create()
    first = submit(s, match)
    assert first.status_code == 200
    move = dict(EDIT, editId=NEXT, kind="move", before=0.25, after=14)
    assert submit(s, match, move).status_code == 412
    current = {"If-Match": first.headers["etag"]}
    assert submit(s, current, move, "owner").status_code == 412
    second = submit(s, current, move)
    assert second.status_code == 200 and second.headers["x-story-edit-revision"] == "3"
    assert second.json()["project"]["clips"][0]["duration"] == 0.625
    latest = s.send("editor", "PUT", URL, second.json(), {"If-Match": second.headers["etag"]})
    assert latest.status_code == 200
    gap = dict(move, editId="e9e52cfb-5281-4011-b7f0-3bbb0b1e2126", before=14, after=18)
    assert submit(s, {"If-Match": latest.headers["etag"]}, gap).status_code == 412


def test_edit_rollback_and_simultaneous_submission(studio, monkeypatch):
    s = studio
    match = s.create()
    connect = catalog.connect

    @contextmanager
    def fail_receipt(path):
        with connect(path) as db:
            db.execute("CREATE TEMP TRIGGER fail_edit BEFORE INSERT ON timeline_edits "
                       "BEGIN SELECT RAISE(ABORT, 'receipt failed'); END")
            yield db

    with monkeypatch.context() as broken:
        broken.setattr(catalog, "connect", fail_receipt)
        assert submit(s, match).status_code == 403
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT revision FROM story_documents").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM story_versions").fetchone()[0] == 0
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: submit(s, match), range(4)))
    assert all(r.status_code == 200 and r.headers["x-story-edit-revision"] == "2" for r in results)
    assert len({r.headers["etag"] for r in results}) == 1
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT COUNT(*) FROM timeline_edits").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM story_versions").fetchone()[0] == 1


@pytest.mark.parametrize("studio", [{"target": 15}], indirect=True)
def test_edit_requires_active_receipts(studio):
    s = studio
    match = s.create()
    assert "X-Story-Edits" not in s.send("editor").headers
    assert submit(s, match).status_code == 503
    assert s.send("owner").json() == s.doc

def test_edit_decimal_minimum_matches_editor_at_source_end(studio):
    s = studio
    s.doc["project"]["clips"][0].update(offset=0.9, duration=0.10000000000000009)
    match = s.create()
    result = submit(s, match, dict(EDIT, before=0.10000000000000009, after=0.1))
    assert result.status_code == 200
    assert result.json()["project"]["clips"][0]["duration"] == 0.1
