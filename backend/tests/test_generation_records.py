"""Exercise durable project jobs independently of process-local queues or providers."""
from __future__ import annotations

import hashlib
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Barrier
from uuid import uuid4

import pytest

from app import catalog, records, roles
from app import generation_records as jobs
from app.jobs import JobStatus
from app.media_access import Actor

REQUEST = "45c78719-91d6-4c2d-ac8b-b37e899ffd0c"
DIGEST = hashlib.sha256(b"private words").digest()
RESULT = {"provider": "stub-voice", "duration": 1.25, "sample_rate": 24000, "mime": "audio/wav"}


@pytest.fixture
def actors(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        owner = records.create_account(db, "Owner")
        editor = records.create_account(db, "Editor", kind="guest")
        project = records.create_project(db, owner, "Harbor")
        other = records.create_project(db, owner, "Mountain")
        db.execute("INSERT INTO memberships VALUES (?, ?, 'editor')", (project, editor))
    return Actor(path, owner, project), Actor(path, editor, project), Actor(path, owner, other)


def claim(actor, request=REQUEST, service=""):
    return jobs.claim(actor, request, service, "speech", "stub-voice", DIGEST)


def test_one_identity_per_request_including_concurrent_retries(actors):
    owner, editor, other = actors
    ready = Barrier(6)

    def submit(i):
        ready.wait(timeout=10)
        return claim(owner, REQUEST.upper() if i % 2 else REQUEST)

    with ThreadPoolExecutor(max_workers=6) as pool:
        attempts = list(pool.map(submit, range(6)))
    job = attempts[0][0]
    assert [j.public() for j, _ in attempts] == [job.public()] * 6
    assert sum(new for _, new in attempts) == 1
    assert job.public()["request_id"] == REQUEST and job.status == JobStatus.QUEUED
    assert claim(editor)[1] and claim(other)[1]
    for index, value in enumerate(("voice", "music", "other-provider", b"x" * 32)):
        args = ["", "speech", "stub-voice", DIGEST]
        args[index] = value
        with pytest.raises(roles.ConflictError):
            jobs.claim(owner, REQUEST, *args)
    assert claim(owner) == (job, False)


def test_listing_and_lookup_are_scoped_before_limit_and_rechecked(actors):
    owner, editor, other = actors
    first, _ = claim(owner)
    latest, _ = claim(owner, str(uuid4()))
    for actor, service in ((editor, ""), (other, ""), (owner, "voice")):
        private, _ = claim(actor, str(uuid4()), service)
        assert jobs.get(owner, "", private.id) is None
        assert jobs.get(actor, service, first.id) is None
        assert jobs.recent(actor, service, 1) == [private]
    assert jobs.recent(owner, "", 1) == [latest]
    assert jobs.recent(owner, "", 10) == [latest, first]
    job = jobs.recent(editor, "", 1)[0]
    with catalog.connect(owner.path) as db:
        db.execute("UPDATE memberships SET role='viewer'")
    for actor in (editor, replace(owner, project_id=None)):
        with pytest.raises(PermissionError):
            claim(actor, job._request_id)
        with pytest.raises(PermissionError):
            jobs.get(actor, "", job.id)
        with pytest.raises(PermissionError):
            jobs.recent(actor, "", 1)


def test_accepted_work_stays_private_on_removal_and_replays_exact_result(actors):
    owner, editor, _ = actors
    job, new = claim(editor, service="voice")
    assert new and job._actor == editor and job._service == "voice"
    before = job.public()
    with catalog.connect(owner.path) as db:
        db.execute("DELETE FROM memberships")
    start = job.created_at + 1
    assert jobs.start(job, start)
    assert not jobs.start(job, start + 1) and not jobs.cancel(job, start + 1)
    assert jobs.finish(job, "new-take", {**RESULT, "prompt": "private words"}, start + 2)
    assert not jobs.fail(job, start + 3) and not jobs.finish(job, "again", RESULT, start + 4)
    assert job.public() == before
    with pytest.raises(PermissionError):
        jobs.get(editor, "voice", job.id)
    assert jobs.get(owner, "voice", job.id) is None
    with catalog.connect(owner.path) as db:
        takes = db.execute(
            "SELECT m.owner_id, t.project_id, m.source_id FROM media m JOIN private_takes t ON m.id=t.media_id"
        )
        assert [tuple(row) for row in takes] == [(editor.account_id, editor.project_id, "new-take")]
        assert not db.execute("SELECT * FROM project_audio").fetchall()
        assert db.execute("SELECT count(*) FROM media").fetchone()[0] == 1
        db.execute("INSERT INTO memberships VALUES (?, ?, 'editor')", (editor.project_id, editor.account_id))
    replay, new = claim(editor, service="voice")
    assert not new and replay == jobs.get(editor, "voice", job.id)
    assert replay.public() == {
        **before, "status": "done", "audio_id": "new-take", "message": "saving", "progress": 1.0,
        "started_at": start, "finished_at": start + 2, "queue_position": 0, "meta": {**RESULT, "queue_position": 0},
    }
    assert b"private words" not in owner.path.read_bytes()


@pytest.mark.parametrize("outcome", ["queued-error", "running-error", "cancelled"])
def test_terminal_failure_and_cancellation_are_immutable(actors, outcome):
    actor = actors[0]
    job, _ = claim(actor)
    at = job.created_at + 2
    job.error = job.message = "private failure"
    if outcome == "running-error":
        assert jobs.start(job, at - 1)
        assert jobs.get(actor, "", job.id).status == JobStatus.RUNNING
    cancelled = outcome == "cancelled"
    assert (jobs.cancel if cancelled else jobs.fail)(job, at)
    assert not jobs.fail(job, at + 1) and not jobs.cancel(job, at + 1)
    assert not jobs.start(job, at + 1) and not jobs.finish(job, "late", RESULT, at + 2)
    replay, new = claim(actor)
    assert not new and replay.status == (JobStatus.CANCELLED if cancelled else JobStatus.ERROR)
    assert replay.error == (None if cancelled else "generation failed")
    assert replay.finished_at == at and replay.audio_id is None
    assert replay.started_at == (at - 1 if outcome == "running-error" else None)
    assert b"private failure" not in actor.path.read_bytes()
    with catalog.connect(actor.path) as db:
        assert not db.execute("SELECT * FROM media").fetchall()


def test_failed_final_update_rolls_back_both_media_rows(actors, monkeypatch):
    actor = actors[0]
    job, _ = claim(actor)
    at = job.created_at + 1
    assert jobs.start(job, at)
    connect = sqlite3.connect

    def interrupt(*args, **kwargs):
        db = connect(*args, **kwargs)

        def authorize(action, table, *unused):
            if action == sqlite3.SQLITE_UPDATE and table == "generation_jobs":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorize)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupt)
        with pytest.raises(sqlite3.DatabaseError):
            jobs.finish(job, "recording", RESULT, at + 1, prompt="first version")
    with catalog.connect(actor.path) as db:
        assert not db.execute("SELECT * FROM take_placements").fetchall()
        assert not db.execute("SELECT * FROM private_takes").fetchall()
        assert not db.execute("SELECT * FROM media").fetchall()
    assert jobs.get(actor, "", job.id).status == JobStatus.RUNNING
    assert jobs.finish(job, "recording", RESULT, at + 2)


def test_invalid_claim_and_parked_request_cannot_start_another_job(actors):
    actor = actors[0]
    for invalid in ("", "bad", REQUEST.replace("-", ""), "{" + REQUEST + "}"):
        with pytest.raises(ValueError):
            claim(actor, invalid)
    with pytest.raises(ValueError):
        jobs.claim(actor, REQUEST, "", "music", "stub-music", b"short")
    job, _ = claim(actor)
    catalog.migrate(actor.path, 12)
    assert jobs.get(actor, "", job.id) is None
    assert jobs.recent(actor, "", 10) == []
    with pytest.raises(catalog.CatalogError):
        claim(actor)
    with pytest.raises(catalog.CatalogError):
        jobs.start(job, job.created_at + 1)
    with catalog.connect(actor.path) as db:
        assert db.execute("SELECT id FROM _saved_v13_generation_jobs").fetchone()[0] == job.id
    catalog.migrate(actor.path, 0)
    catalog.migrate(actor.path)
    assert claim(actor) == (job, False)


def test_transitions_cannot_borrow_another_request_or_personal_recording(actors):
    owner, editor, other = actors
    job, _ = claim(owner)
    at = job.created_at + 1
    for wrong in (replace(job, _actor=editor), replace(job, _actor=other),
                  replace(job, _request_id=str(uuid4())), replace(job, _service="voice")):
        assert not jobs.start(wrong, at) and not jobs.cancel(wrong, at) and not jobs.fail(wrong, at)
    assert jobs.start(job, at)
    with catalog.connect(owner.path) as db:
        records.register_media(db, owner.account_id, "audio", "personal")
    with pytest.raises(roles.ConflictError):
        jobs.finish(job, "personal", RESULT, at + 1)
    with pytest.raises(ValueError):
        jobs.finish(job, "malformed", {**RESULT, "mime": "private words"}, at + 1)
    with catalog.connect(owner.path) as db:
        assert not db.execute("SELECT * FROM private_takes").fetchall()
    assert jobs.get(owner, "", job.id).status == JobStatus.RUNNING


def test_placement_survives_parking_and_never_uses_a_replayed_prompt(actors):
    actor = actors[1]
    job, _ = claim(actor)
    at = job.created_at + 1
    prompt = "a full line 🎙" * 240
    assert jobs.start(job, at)
    assert jobs.finish(job, "line", RESULT, at + 1, prompt=prompt)
    assert not jobs.finish(job, "replacement", RESULT, at + 2, prompt="newer text")
    assert prompt not in str(jobs.get(actor, "", job.id).public())
    with catalog.connect(actor.path) as db:
        row, = db.execute("SELECT prompt, clip_id FROM take_placements")
        assert tuple(row) == (prompt, None)
        db.execute("UPDATE take_placements SET clip_id='placed'")
    for version in (13, 0, 12, 13):
        catalog.migrate(actor.path, version)
    with catalog.connect(actor.path) as db:
        row, = db.execute("SELECT prompt, clip_id FROM _saved_v14_take_placements")
        assert tuple(row) == (prompt, "placed")
    older, _ = claim(actor, str(uuid4()))
    assert jobs.start(older, at)
    assert jobs.finish(older, "legacy", RESULT, at + 1, prompt="older")
    catalog.migrate(actor.path)
    with catalog.connect(actor.path) as db:
        row, = db.execute("SELECT m.source_id, p.prompt, p.clip_id FROM take_placements p "
                          "JOIN media m ON p.media_id=m.id")
        assert tuple(row) == ("line", prompt, "placed")
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO take_placements VALUES ('absent', NULL, 'fake')")


def test_upgrade_preserves_terminal_receipt_and_private_link(actors):
    actor = actors[0]
    job, _ = jobs.claim(actor, REQUEST, "", "sfx", "stub-sfx", DIGEST)
    at = job.created_at + 1
    assert jobs.start(job, at)
    assert jobs.finish(job, "wind", {**RESULT, "provider": "stub-sfx", "mime": "audio/mpeg"}, at + 1)
    before = jobs.get(actor, "", job.id)
    for version in (12, 0, 12, 13):
        catalog.migrate(actor.path, version)
    replay, new = jobs.claim(actor, REQUEST, "", "sfx", "stub-sfx", DIGEST)
    assert not new and replay == before and replay.meta["mime"] == "audio/mpeg"
    with catalog.connect(actor.path) as db:
        row = db.execute(
            "SELECT m.source_id, t.project_id FROM generation_jobs j "
            "JOIN media m ON m.id=j.media_id JOIN private_takes t ON t.media_id=j.media_id"
        ).fetchone()
        assert tuple(row) == ("wind", actor.project_id)
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
