"""Placement is one catalog action even after a lost reply or a later clip removal."""
from __future__ import annotations

import re
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from test_takes import ORIGIN
from test_takes import studio as studio

from app import catalog, gateway, generation_records, media_access, records, story_documents, story_format

WORDS = "  First line 🎙\n" + "Dialogue " * 90
BASE = "/api/v1/projects"


def open_story(s, project="harbor"):
    with catalog.connect(s.path) as db:
        raw, tag = story_documents.open_story(db, s.people["editor"], project)
    return story_format.decode(raw), tag


def send(s, tag, source="voice", *, project="harbor", who="editor", account=None, scope=None,
         body=None, extra=(), method="POST", status=200):
    url = f"{BASE}/{project}"
    if method == "POST":
        url += f"/takes/{source}/place"
    headers = [("Origin", ORIGIN), ("Cookie", s.cookies[who]), *extra]
    if account != "":
        headers.append(("X-Story-Account", account or s.people[who]))
    if scope != "":
        headers.append(("X-Story-Project", scope or project))
    if tag:
        headers.append(("If-Match", tag))
    with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
        reply = client.request(method, url, headers=headers, json={} if body is None else body)
    assert reply.status_code == status
    assert reply.headers["Cache-Control"] == "no-store"
    if status != 200:
        assert "First line" not in reply.text and "secret prompt" not in reply.text
    return reply


def clip(source, track="v", start=0):
    return {"id": uuid4().hex, "trackId": track, "audioId": source, "label": "Dialogue", "start": start,
            "duration": 1, "sourceDuration": 1, "offset": 0, "fadeIn": 0, "fadeOut": 0, "gain": 1}


def generate(s, source="line", *, kind="speech", prompt=WORDS, who="editor", project="harbor"):
    actor = media_access.Actor(s.path, s.people[who], project)
    job, _ = generation_records.claim(actor, str(uuid4()), "worker", kind, "stub", b"x" * 32)
    assert generation_records.start(job, 101)
    (s.folder / f"{source}.wav").write_bytes(s.audio)
    meta = {"duration": 1, "sample_rate": 24000, "mime": "audio/wav"}
    assert generation_records.finish(job, source, meta, 102, prompt=prompt)


def test_original_words_on_first_matching_track_after_last_end(studio):
    s = studio
    generate(s)
    doc, tag = open_story(s)
    story = doc["project"]
    story["tracks"] = [
        {"id": "music", "name": "Score", "type": "music"},
        {"id": "other", "name": "A", "type": "voice"}, *story["tracks"],
    ]
    with catalog.connect(s.path) as db:
        records.register_media(db, s.people["owner"], "audio", "bed")
        db.execute("INSERT INTO drafts VALUES (?,?,?,?,?,?,?,?,?)",
                   (s.people["editor"], "harbor", "voice", "draft", 1, "newer words", "", "", None))
    (s.folder / "bed.wav").write_bytes(s.audio)
    story["clips"] = [clip("bed", "v", 90), {**clip("bed", "other", 5), "duration": 0.5}, clip("bed", "other", 1)]
    tag = send(s, tag, who="owner", method="PUT", body=doc).headers["etag"]
    reply = send(s, tag, "line")
    assert reply.headers["X-Story-Role"] == "editor"
    assert reply.headers["etag"].startswith('"3-')
    document, latest = open_story(s)
    assert (reply.json(), reply.headers["etag"]) == (document, latest)
    added = document["project"]["clips"][-1]
    assert re.fullmatch("[a-f0-9]{32}", added["id"])
    assert added == {**clip("line", "other", 5.5), "id": added["id"], "label": WORDS}
    story["clips"].append(added)
    assert document == doc
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT text FROM drafts").fetchone()[0] == "newer words"
        assert db.execute("SELECT clip_id FROM take_placements").fetchone()[0] == added["id"]
        assert db.execute("SELECT count(*) FROM recording_hashes").fetchone()[0] == 2
        assert db.execute("SELECT count(*) FROM project_audio").fetchone()[0] == 2
        assert db.execute("SELECT count(*) FROM version_audio").fetchone()[0] == 1


@pytest.mark.parametrize("kind,label", [("speech", "Dialogue"), ("music", "Music"), ("sfx", "Sound effects")])
def test_legacy_fallback_and_owner_title_only_project(studio, kind, label):
    s = studio
    with catalog.connect(s.path) as db:
        project = records.create_project(db, s.people["owner"], "New")
        _, tag = story_documents.open_story(db, s.people["owner"], project)
    generate(s, kind=kind, prompt=None, who="owner", project=project)
    if kind == "music":
        with catalog.connect(s.path) as db:
            db.execute("INSERT INTO take_placements(media_id) SELECT id FROM media WHERE source_id='line'")
    reply = send(s, tag, "line", who="owner", project=project)
    assert reply.headers["X-Story-Role"] == "owner" and reply.headers["etag"].startswith('"1-')
    added, = reply.json()["project"]["clips"]
    assert added["label"] == label and added["start"] == 0
    assert added["trackId"] == "track-" + ("voice" if kind == "speech" else kind)


def test_simultaneous_devices_and_lost_reply_share_one_commit(studio):
    s = studio
    _, tag = open_story(s)
    gate = Barrier(4)

    def place(i):
        gate.wait(timeout=10)
        reply = send(s, tag, who="editor" if i % 2 else "tablet")
        return reply.content, reply.headers["etag"]

    with ThreadPoolExecutor(max_workers=4) as pool:
        assert len(set(pool.map(place, range(4)))) == 1
    current, latest = open_story(s)
    added, = current["project"]["clips"]
    assert added["label"] == "Dialogue" and latest.startswith('"2-')
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT count(*) FROM story_versions").fetchone()[0] == 1
    added["gain"] = 0.25
    edited = send(s, latest, method="PUT", body=current)
    before = s.path.read_bytes()
    retry = send(s, tag, who="tablet")
    assert retry.headers["etag"] == edited.headers["etag"] and retry.content == edited.content
    assert s.path.read_bytes() == before
    s.get("/voice", status=404)


def test_removed_take_cannot_reappear_after_history_pruning_or_schema_parking(studio):
    s = studio
    empty, tag = open_story(s)
    placed = send(s, tag)
    latest = send(s, placed.headers["etag"], method="PUT", body=empty).headers["etag"]
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM version_audio")
        db.execute("DELETE FROM story_versions")
    for version in (14, 13, 14):
        catalog.migrate(s.path, version)
        assert s.get().json() == {"takes": [], "next": None}
        s.get("/voice", status=404)
        for match in (tag, latest):
            send(s, match, status=503 if version == 13 else 409)
        assert open_story(s) == (empty, latest)


def test_scope_body_and_exact_revision_guard_even_after_success(studio):
    s = studio
    generate(s)
    _, tag = open_story(s)
    duplicate = [("If-Match", tag)]
    for invalid in ('*', 'W/' + tag, tag + ', ' + tag):
        send(s, invalid, status=412)
    send(s, tag, extra=duplicate, status=412)
    send(s, None, status=428)
    send(s, tag, body={"label": "replacement"}, status=400)
    send(s, tag, account="", status=401)
    send(s, tag, account=s.people["owner"], status=401)
    send(s, tag, extra=[("X-Story-Account", s.people["editor"])], status=401)
    send(s, tag, scope="", status=403)
    send(s, tag, scope="elsewhere", status=403)
    send(s, tag, extra=[("X-Story-Project", "harbor")], status=403)
    for placed in (False, True):
        if placed:
            send(s, tag, "line")
        for actor in ("owner", "viewer", "listener", "other"):
            send(s, tag, "line", who=actor, status=403)
        send(s, open_story(s, "elsewhere")[1], "line", project="elsewhere", status=403)
        send(s, tag, "unknown", status=403)
    send(s, tag, status=412)
    send(s, tag, "line", extra=duplicate, status=412)
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM memberships WHERE account_id=?", (s.people["editor"],))
    for source in ("line", "voice"):
        send(s, tag, source, status=403)


@pytest.mark.parametrize("failure", ["missing", "truncated", "mime", "track"])
def test_unusable_take_cannot_change_the_story(studio, failure):
    s = studio
    generate(s, kind="music" if failure == "track" else "speech")
    _, tag = open_story(s)
    if failure == "missing":
        (s.folder / "line.wav").unlink()
    elif failure == "truncated":
        (s.folder / "line.wav").write_bytes(s.audio[:-2])
    elif failure == "mime":
        with catalog.connect(s.path) as db:
            db.execute("UPDATE generation_jobs SET mime='audio/mpeg' WHERE audio_id='line'")
    before = s.path.read_bytes()
    send(s, tag, "line", status=400)
    assert s.path.read_bytes() == before


@pytest.mark.parametrize("deny", [(sqlite3.SQLITE_UPDATE, "project_activity"), (sqlite3.SQLITE_INSERT, "take_placements")])
def test_interruption_rolls_back_marker_history_pin_and_timeline(studio, monkeypatch, deny):
    s = studio
    _, tag = open_story(s)
    before = s.path.read_bytes()
    connect = sqlite3.connect

    def interrupted(*args, **kwargs):
        db = connect(*args, **kwargs)

        def authorize(action, table, *unused):
            if (action, table) == deny:
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorize)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupted)
        send(s, tag, status=503)
    assert s.path.read_bytes() == before
    assert send(s, tag).headers["etag"].startswith('"2-')


def test_generic_put_cannot_publish_an_unplaced_take_but_can_edit_previous_links(studio):
    s = studio
    doc, tag = open_story(s)
    doc["project"]["clips"] = [clip("voice")]
    before = s.path.read_bytes()
    send(s, tag, method="PUT", body=doc, status=403)
    assert s.path.read_bytes() == before
    # Existing links from the v13 timeline remain editable across upgrade.
    catalog.migrate(s.path, 13)
    send(s, tag, status=503)
    assert s.get().json()["takes"][0]["audioId"] == "voice"
    old = send(s, tag, method="PUT", body=doc)
    catalog.migrate(s.path)
    doc["project"]["clips"][0]["gain"] = 0.5
    edited = send(s, old.headers["etag"], method="PUT", body=doc)
    send(s, edited.headers["etag"], status=403)

    doc["project"]["clips"] = []
    removed = send(s, edited.headers["etag"], method="PUT", body=doc)
    doc["project"]["clips"] = [clip("voice")]
    send(s, removed.headers["etag"], method="PUT", body=doc)


def test_pending_prompt_cannot_be_published_by_put_and_non_job_audio_still_works(studio):
    s = studio
    generate(s)
    doc, tag = open_story(s)
    doc["project"]["clips"] = [clip("line")]
    send(s, tag, method="PUT", body=doc, status=403)
    media_access.record_audio(media_access.Actor(s.path, s.people["editor"], "harbor"), "legacy")
    (s.folder / "legacy.wav").write_bytes(s.audio)
    doc["project"]["clips"] = [clip("legacy")]
    send(s, tag, method="PUT", body=doc)


def test_receipt_requires_the_same_clip_and_same_recording(studio):
    s = studio
    _, tag = open_story(s)
    reply = send(s, tag)
    doc = reply.json()
    media_access.record_audio(media_access.Actor(s.path, s.people["editor"], "harbor"), "legacy")
    (s.folder / "legacy.wav").write_bytes(s.audio)
    doc["project"]["clips"][0]["audioId"] = "legacy"
    send(s, reply.headers["etag"], method="PUT", body=doc)
    send(s, tag, status=409)
