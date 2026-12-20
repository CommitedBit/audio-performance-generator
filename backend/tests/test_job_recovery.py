"""Only a lost worker may turn its unfinished project requests into interruptions."""
from __future__ import annotations

import hashlib
import sqlite3
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app import catalog, gateway, main, records
from app import generation_records as jobs
from app.jobs import JobStatus
from app.media_access import Actor

MESSAGE = "Generation interrupted by a service restart."
DIGEST = hashlib.sha256(b"words").digest()
META = {"duration": 1.0, "sample_rate": 24000, "mime": "audio/wav"}


@pytest.fixture
def actor(tmp_path, monkeypatch):
    path = tmp_path / "original.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        account = records.create_account(db, "Director")
        story = records.create_project(db, account, "Waves")
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_ORIGIN", "https://story.test")
    return Actor(path, account, story)


def claim(actor, service="models", request=None):
    return jobs.claim(actor, request or str(uuid4()), service, "speech", "stub-voice", DIGEST)


def lose_worker(actor):
    # Exit without closing a queue, running atexit hooks or releasing locks
    # explicitly. Both the reservation gap and the synthesis gap must recover.
    script = """
import os, sys, time
from pathlib import Path
from uuid import uuid4
from app import generation_records as jobs
from app.media_access import Actor
actor = Actor(Path(sys.argv[1]), sys.argv[2], sys.argv[3])
for service in ("", "models"):
    job, new = jobs.claim(actor, str(uuid4()), service, "speech", "stub-voice", bytes.fromhex(sys.argv[4]))
    assert new
    if service:
        assert jobs.start(job, time.time())
    print(job.id, flush=True)
    if not service:
        queued = job
os._exit(0)
"""
    result = subprocess.run([sys.executable, "-B", "-c", script, actor.path, actor.account_id,
                             actor.project_id, DIGEST.hex()], cwd=Path(__file__).resolve().parents[1],
                            check=True, capture_output=True, timeout=15, text=True)
    return result.stdout.splitlines()[-2:]


def test_only_worker_restart_reconciles_queued_and_running_once(actor):
    first, second = lose_worker(actor)
    with TestClient(gateway.app):
        assert jobs.get(actor, "", first).status == JobStatus.QUEUED
        assert jobs.get(actor, "models", second).status == JobStatus.RUNNING
    with TestClient(main.app):
        for service, key in (("", first), ("models", second)):
            previous = jobs.get(actor, service, key)
            assert previous.status == JobStatus.ERROR and previous.error == MESSAGE
            assert (previous.started_at is not None) == bool(service)
            assert previous.finished_at >= (previous.started_at or previous.created_at)
            assert previous.audio_id is None and previous.progress == 0
            assert jobs.recent(actor, service, 1) == [previous]
            assert claim(actor, service, previous._request_id) == (previous, False)
            assert main.queue.get(key) is None
            assert not jobs.start(previous, time.time())
            assert not jobs.finish(previous, "late", META, time.time())
    assert jobs.recover(actor.path) == 0
    with catalog.connect(actor.path) as db:
        assert db.execute("SELECT count(*) FROM generation_interruptions").fetchone()[0] == 2
        assert not db.execute("SELECT * FROM private_takes").fetchall()
    assert not list(actor.path.parent.glob(".story-job-*.lock"))


def test_live_owners_and_terminal_jobs_survive_simultaneous_restarts(actor):
    running, waiting, done, failed, cancelled = [claim(actor)[0] for _ in range(5)]
    assert jobs.start(running, time.time())
    assert jobs.start(done, time.time())
    assert jobs.finish(done, "safe", META, time.time(), prompt="original")
    assert jobs.fail(failed, time.time()) and jobs.cancel(cancelled, time.time())
    assert len(list(actor.path.parent.glob(".story-job-*.lock"))) == 2
    before = jobs.recent(actor, "models", 10)
    lose_worker(actor)
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sorted(pool.map(jobs.recover, [actor.path] * 4)) == [0, 0, 0, 2]
    assert [jobs.get(actor, "models", j.id) for j in before] == before
    assert jobs.finish(running, "new", META, time.time())
    assert jobs.cancel(waiting, time.time())
    assert not list(actor.path.parent.glob(".story-job-*.lock"))
    with catalog.connect(actor.path) as db:
        assert db.execute("SELECT count(*) FROM private_takes").fetchone()[0] == 2
        assert db.execute("SELECT prompt FROM take_placements").fetchone()[0] == "original"


def test_recovery_and_reason_survive_catalog_parking(actor):
    catalog.migrate(actor.path, 14)
    first, _ = lose_worker(actor)
    assert jobs.recover(actor.path) == 0
    catalog.migrate(actor.path)
    assert jobs.recover(actor.path) == 2
    for version in (14, 13, 12, 0, 13, 14, 15):
        catalog.migrate(actor.path, version)
        if version >= 13:
            job = jobs.get(actor, "", first)
            assert job.status == JobStatus.ERROR
            assert job.error == (MESSAGE if version == 15 else "generation failed")
    with catalog.connect(actor.path) as db:
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO generation_interruptions VALUES ('missing')")


def test_no_partial_report_after_interruption_insert_failure(actor, monkeypatch):
    first, second = lose_worker(actor)
    connect = sqlite3.connect

    def broken(*args, **kwargs):
        db = connect(*args, **kwargs)

        def block(action, table, *unused):
            if action == sqlite3.SQLITE_INSERT and table == "generation_interruptions":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(block)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", broken)
        with pytest.raises(sqlite3.DatabaseError):
            jobs.recover(actor.path)
    assert jobs.get(actor, "", first).status == JobStatus.QUEUED
    assert jobs.get(actor, "models", second).status == JobStatus.RUNNING
    assert jobs.recover(actor.path) == 2


def test_ambiguous_lease_is_not_proof_of_interruption(actor):
    first, _ = lose_worker(actor)
    path = actor.path.parent / f".story-job-{first}.lock"
    path.unlink(missing_ok=True)
    path.symlink_to(actor.path)
    with pytest.raises(OSError):
        jobs.recover(actor.path)
    assert jobs.get(actor, "", first).status == JobStatus.QUEUED
    assert path.is_symlink()
    path.unlink()
    assert jobs.recover(actor.path) == 2

def test_failed_claim_rolls_back_lock_even_while_traceback_is_live(actor, monkeypatch):
    connect = sqlite3.connect

    def fail_commit(*args, **kwargs):
        db = connect(*args, **kwargs)

        def block(action, operation, *unused):
            if action == sqlite3.SQLITE_TRANSACTION and operation == "COMMIT":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(block)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", fail_commit)
        with pytest.raises(sqlite3.DatabaseError) as failed:
            claim(actor)
    assert not list(actor.path.parent.glob(".story-job-*.lock"))
    assert failed.value and not jobs.recent(actor, "models", 10)


def test_overlapping_restart_rechecks_only_the_live_work_it_saw(actor, monkeypatch):
    old, _ = claim(actor)
    assert jobs.start(old, time.time())
    monkeypatch.setattr(main, "RECOVERY_INTERVAL", 0.02, raising=False)
    with TestClient(main.app):
        assert jobs.get(actor, "models", old.id).status == JobStatus.RUNNING
        recent, _ = claim(actor)
        # Simulate the old process dying after the new process has started.
        # A new request cannot be attributed to that restart.
        old._lease.close()
        recent._lease.close()
        until = time.monotonic() + 3
        while time.monotonic() < until and jobs.get(actor, "models", old.id).status != JobStatus.ERROR:
            time.sleep(0.02)
        assert jobs.get(actor, "models", old.id).error == MESSAGE
        assert jobs.get(actor, "models", recent.id).status == JobStatus.QUEUED
    assert jobs.recover(actor.path) == 1


def test_overlapping_restart_preserves_completions_and_failed_cancel(actor):
    old, _ = claim(actor)
    assert jobs.start(old, time.time())
    assert not jobs.cancel(old, time.time())
    pending = set()
    assert jobs.recover(actor.path, pending=pending) == 0 and pending == {old.id}
    assert jobs.finish(old, "saved", META, time.time())
    assert jobs.recover(actor.path, pending=pending) == 0 and not pending
    assert jobs.get(actor, "models", old.id).audio_id == "saved"
