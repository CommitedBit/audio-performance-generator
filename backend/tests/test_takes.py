"""Private takes can cross devices, never projects, people or placement boundaries."""
from __future__ import annotations

import hashlib
import secrets
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from helpers import make_wav

from app import (
    catalog,
    gateway,
    generation_records,
    main,
    media_access,
    records,
    story_audio,
    story_documents,
    story_format,
    takes,
)
from app.config import get_settings

ORIGIN = "https://story.test"
EMPTY = {"takes": [], "next": None}


@pytest.fixture
def studio(tmp_path, monkeypatch):
    path = tmp_path / "studio.db"
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    monkeypatch.setenv("API_KEY", "service-only")
    catalog.migrate(path)
    people, cookies = {}, {}
    with catalog.connect(path) as db:
        for role in ("owner", "editor", "viewer", "listener", "other"):
            uid = people[role] = records.create_account(db, role, kind="guest" if role == "editor" else "full")
            db.execute("INSERT INTO credentials VALUES (?,?,?,?,?)", (uid, role, b"", b"", role == "other"))
        people["tablet"] = people["editor"]
        for label, uid in people.items():
            token = secrets.token_urlsafe(32)
            cookies[label] = "__Host-story=" + token
            db.execute("INSERT INTO sessions VALUES (?,?,?)",
                       (hashlib.sha256(token.encode()).digest(), uid, int(time.time()) + 600))
        for name in ("harbor", "elsewhere"):
            doc = {"schemaVersion": 1, "project": {
                "id": name, "name": name, "tracks": [{"id": "v", "name": "Voice", "type": "voice"}], "clips": [],
            }}
            story_documents.save(db, people["owner"], doc, None, None)
            for role in ("editor", "viewer", "listener"):
                db.execute("INSERT INTO memberships VALUES (?,?,?)", (name, people[role], role))

    def finish(source, who="editor", project="harbor", kind="speech", at=100):
        actor = media_access.Actor(path, people[who], project)
        job, _ = generation_records.claim(actor, str(uuid4()), "worker", kind, "secret-provider", b"x" * 32)
        assert generation_records.start(job, at - 1)
        meta = {"duration": 1, "sample_rate": 24000, "mime": "audio/wav"}
        assert generation_records.finish(job, source, meta, at)

    def get(suffix="", *, who="editor", project="harbor", account=None, scope=None, extra=(), status=200):
        headers = [("Cookie", cookies.get(who, "")), *extra]
        if account != "":
            headers.append(("X-Story-Account", people[who] if account is None else account))
        if scope != "":
            headers.append(("X-Story-Project", project if scope is None else scope))
        with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
            result = client.get(f"/api/v1/projects/{project}/takes{suffix}", headers=headers)
        assert result.status_code == status
        assert result.headers["cache-control"] == "no-store"
        return result

    finish("voice")
    folder = get_settings().audio_dir
    audio = make_wav()
    (folder / "voice.wav").write_bytes(audio)
    (folder / "voice.json").write_text('{"prompt":"secret prompt","mime":"text/plain"}')
    return SimpleNamespace(path=path, people=people, cookies=cookies, finish=finish, get=get, folder=folder, audio=audio)


def test_guest_can_recover_on_another_device_read_only(studio):
    s = studio
    s.finish("effect", kind="sfx", at=102)
    s.finish("music", kind="music", at=101)
    before = s.path.read_bytes()
    expected = {"takes": [
        {"audioId": "effect", "kind": "sfx", "duration": 1, "finishedAt": 102},
        {"audioId": "music", "kind": "music", "duration": 1, "finishedAt": 101},
        {"audioId": "voice", "kind": "speech", "duration": 1, "finishedAt": 100},
    ], "next": None}
    assert s.get().json() == s.get(who="tablet").json() == expected
    reply = s.get("/voice", who="tablet")
    assert reply.content == s.audio
    assert reply.headers["content-type"] == "audio/wav"
    assert reply.headers["x-content-type-options"] == "nosniff"
    assert reply.headers["etag"] == '"' + hashlib.sha256(s.audio).hexdigest() + '"'
    assert s.get("/voice", extra=[("Range", "bytes=10-29")], status=206).content == s.audio[10:30]
    s.get("/voice", extra=[("Range", "bytes=999999-")], status=416)
    assert not list(s.folder.parent.glob(".play-*"))
    assert s.path.read_bytes() == before


def test_foreign_takes_legacy_sources_and_unknown_ids_are_indistinguishable(studio, monkeypatch):
    s = studio
    s.finish("other-project", project="elsewhere")
    s.finish("owners-only", who="owner")
    media_access.record_audio(media_access.Actor(s.path, s.people["editor"], "harbor"), "legacy")
    monkeypatch.setattr(story_audio.Attachment, "verify", lambda *_: pytest.fail("read before access"))
    assert [t["audioId"] for t in s.get(who="owner").json()["takes"]] == ["owners-only"]
    assert [t["audioId"] for t in s.get(project="elsewhere").json()["takes"]] == ["other-project"]
    assert [t["audioId"] for t in s.get().json()["takes"]] == ["voice"]
    for lookup in ("/", "?before="):
        absent = s.get(lookup + "unknown", status=404).content
        for source in ("other-project", "owners-only", "legacy"):
            assert s.get(lookup + source, status=404).content == absent
        assert s.get(lookup + "voice", who="owner", status=404).content == absent


@pytest.mark.parametrize("suffix", ["", "/voice"])
def test_both_routes_require_live_session_role_and_single_matching_headers(studio, suffix):
    s = studio
    for account in ("", s.people["owner"]):
        s.get(suffix, account=account, status=401)
    for project in ("", "elsewhere"):
        s.get(suffix, scope=project, status=403)
    s.get(suffix, extra=[("X-Story-Account", s.people["editor"])], status=401)
    s.get(suffix, extra=[("X-Story-Project", "harbor")], status=403)
    s.get(suffix, extra=[("Origin", "https://elsewhere.test")], status=403)
    for who in ("viewer", "listener", "other"):
        s.get(suffix, who=who, status=403)
    with TestClient(main.app, base_url=ORIGIN) as client:
        assert client.get("/v1/projects/harbor/takes" + suffix, headers={"X-API-Key": "service-only"}).status_code == 404
    with catalog.connect(s.path) as db:
        db.execute("UPDATE memberships SET role='viewer' WHERE project_id='harbor' AND account_id=?",
                   (s.people["editor"],))
    s.get(suffix, status=403)
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM memberships WHERE account_id=?", (s.people["editor"],))
    s.get(suffix, status=403)
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM sessions")
    s.get(suffix, extra=[("X-API-Key", "service-only")], status=401)


def test_stable_tied_pages_ignore_foreign_jobs_and_survive_placement(studio):
    s = studio
    for i in range(39):
        s.finish(f"take-{i:02d}", at=101)
    for i in range(21):
        s.finish(f"foreign-{i}", who="owner", at=102)
    first = s.get().json()
    assert [t["audioId"] for t in first["takes"]] == [f"take-{i:02d}" for i in range(38, 18, -1)]
    assert first["next"] == "take-19"
    s.finish("new", at=103)
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO project_audio SELECT project_id, media_id FROM generation_jobs WHERE audio_id='take-19'")
    last = s.get("?before=take-19").json()
    assert last["next"] is None
    assert [t["audioId"] for t in last["takes"]] == [f"take-{i:02d}" for i in range(18, -1, -1)] + ["voice"]
    assert s.get("?before=voice").json() == EMPTY
    for query in ("?before=", "?before=voice&before=voice", "?before=../x", "?limit=300", "/voice?before=voice"):
        s.get(query, status=400)


def test_current_and_former_placements_never_reappear_as_private(studio):
    s = studio
    for placed in (True, False):
        with catalog.connect(s.path) as db:
            actor = s.people["editor"]
            raw, tag = story_documents.open_story(db, actor, "harbor")
            document = story_format.decode(raw)
            document["project"]["clips"] = [{
                "id": "c", "trackId": "v", "audioId": "voice", "label": "Line", "start": 0, "offset": 0,
                "duration": 1, "sourceDuration": 1, "gain": 1, "fadeIn": 0, "fadeOut": 0,
            }] if placed else []
            story_documents.save(db, actor, document, "harbor", tag)
        assert s.get().json() == EMPTY
        s.get("/voice", status=404)
        if placed:
            with TestClient(gateway.app, base_url=ORIGIN) as client:
                reply = client.get("/v1/audio/voice", headers={
                    "Cookie": s.cookies["viewer"], "X-Story-Project": "harbor",
                })
            assert reply.content == s.audio


@pytest.mark.parametrize("change,status", [("logout", 401), ("demote", 403), ("place", 404), ("changed", 404)])
def test_scope_rechecked_after_snapshot_without_holding_writer(studio, monkeypatch, change, status):
    s = studio
    original = story_audio.Attachment.verify

    def intervene(self, snapshot):
        result = original(self, snapshot)
        with catalog.connect(s.path) as db:
            if change == "logout":
                db.execute("DELETE FROM sessions")
            elif change == "demote":
                db.execute("UPDATE memberships SET role='listener' WHERE account_id=?", (s.people["editor"],))
            elif change == "changed":
                db.execute("UPDATE generation_jobs SET duration=2")
            else:
                db.execute("INSERT INTO project_audio SELECT project_id, media_id FROM generation_jobs")
        return result

    monkeypatch.setattr(story_audio.Attachment, "verify", intervene)
    assert b"RIFF" not in s.get("/voice", status=status).content
    assert not list(s.folder.parent.glob(".play-*"))


def test_preview_revalidates_bytes_and_catalog_type_each_time(studio):
    s = studio
    path = s.folder / "voice.wav"
    assert s.get("/voice").content == s.audio
    for bad in (s.audio[:-4], make_wav(0.5)):
        path.write_bytes(bad)
        assert s.get("/voice", status=422).json() == {"detail": "recording damaged"}
    path.unlink()
    s.get("/voice", status=404)
    path.write_bytes(s.audio)
    with catalog.connect(s.path) as db:
        db.execute("UPDATE generation_jobs SET mime='audio/mpeg'")
    s.get("/voice", status=422)
    assert not list(s.folder.parent.glob(".play-*"))


def test_parked_jobs_do_not_fall_back_to_unscoped_media(studio):
    catalog.migrate(studio.path, 12)
    studio.get(status=503)
    studio.get("/voice", status=503)
    catalog.migrate(studio.path)
    assert studio.get("/voice").content == studio.audio


@pytest.mark.parametrize("mismatch", [
    "UPDATE media SET kind='voice'",
    "UPDATE media SET owner_id=(SELECT owner_id FROM projects LIMIT 1)",
    "UPDATE media SET source_id='different' WHERE source_id='voice'",
    "UPDATE private_takes SET project_id='elsewhere'",
    "DELETE FROM private_takes",
    "UPDATE generation_jobs SET media_id=(SELECT id FROM media WHERE source_id='unrelated')",
])
def test_take_identity_requires_job_media_and_private_link(studio, mismatch):
    with catalog.connect(studio.path) as db:
        actor = studio.people["editor"]
        assert takes.preview(db, actor, "harbor", "voice") is not None
        records.register_media(db, actor, "audio", "unrelated")
        db.execute(mismatch)
        assert takes.page(db, actor, "harbor") == EMPTY
        assert takes.preview(db, actor, "harbor", "voice") is None


def test_preview_rechecks_an_existing_hash_even_without_live_timeline_links(studio):
    s = studio
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO recording_hashes SELECT media_id, '.wav', ? FROM generation_jobs",
                   (hashlib.sha256(s.audio).hexdigest(),))
    assert s.get("/voice").content == s.audio
    (s.folder / "voice.wav").write_bytes(s.audio[:-1] + b"!")
    s.get("/voice", status=422)


def test_owner_can_preview_only_their_take_in_its_original_project(studio):
    s = studio
    s.finish("music", who="owner", kind="music")
    (s.folder / "music.wav").write_bytes(s.audio)
    assert s.get("/music", who="owner").content == s.audio
    s.get("/music", who="owner", project="elsewhere", status=404)
    s.get("/music", status=404)
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO project_audio SELECT 'elsewhere', media_id FROM generation_jobs WHERE kind='music'")
    assert s.get(who="owner").json() == EMPTY
    s.get("/music", who="owner", status=404)
