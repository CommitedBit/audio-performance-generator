"""The queue publishes project transitions only after the catalog accepts them."""
from __future__ import annotations

import asyncio
import threading
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest

import app
from app import catalog, generation_records
from app import records as accounts
from app.jobs import Job, JobQueue, JobStatus
from app.media_access import Actor


@pytest.fixture
def job(tmp_path):
    return Job("reserved", "speech", meta={"provider": "test"},
               _actor=Actor(tmp_path / "catalog.db", "me", "story"),
               _request_id="request", _service="worker")


@pytest.fixture
def records(monkeypatch):
    # Pause or refuse commits without tying queue tests to SQLite timing.
    transitions = SimpleNamespace()
    monkeypatch.setattr(app, "generation_records", transitions, raising=False)
    return transitions


async def test_reserved_identity_and_committed_times_precede_public_states(job, records):
    loop = threading.get_ident()
    seen = []

    def start(item, at):
        seen.append((item is job, item.status, item.started_at, threading.get_ident() != loop))
        return True

    records.start = start

    def run(item):
        seen.append((item is job, item.status, item.started_at is not None))
        item.message = "saving"
        item.finished_at = at = time.time()  # Committed with the recording by the generation worker.
        seen.append(at)
        return {"audio_id": "voice", "meta": {"duration": 1, "sample_rate": 24000, "mime": "audio/wav"}}

    queue = JobQueue()
    assert queue.submit("speech", run, remote=True, actor=job._actor, reserved=job) is job
    assert queue.get("reserved") is job and job.lane == "remote"
    with pytest.raises(ValueError):
        queue.submit("speech", run, reserved=job)
    assert await queue.wait_for(job, timeout=3) is job
    assert seen == [(True, JobStatus.QUEUED, None, True), (True, JobStatus.RUNNING, True), job.finished_at]
    assert job.status is JobStatus.DONE and job.audio_id == "voice" and job.message == "saving"
    assert job.public()["request_id"] == "request" and "_service" not in job.public()
    assert queue.list(actor=job._actor) == [job.public()]
    assert queue.list() == [] and queue.stats()["by_status"] == {"done": 1}
    assert JobQueue().stats()["tracked"] == 0
    assert "request_id" not in Job("personal", "speech").public()


@pytest.mark.parametrize("before_start", [False, True])
async def test_failure_commits_before_error_and_never_replays(job, records, before_start):
    loop = threading.get_ident()
    work, commits = [], []

    def start(item, at):
        if before_start:
            raise OSError("cannot start")
        return True

    def run(item):
        work.append(item.id)
        item.message, item.progress = "loading", 0.2
        raise ValueError("private detail")

    def fail(item, at):
        commits.append((item.status, item.error, item.finished_at, threading.get_ident() != loop, at))
        return True

    records.start, records.fail = start, fail
    queue = JobQueue()
    queue.submit(job.kind, run, actor=job._actor, reserved=job)
    await queue.wait_for(job, timeout=3)
    assert work == ([] if before_start else [job.id])
    previous = JobStatus.QUEUED if before_start else JobStatus.RUNNING
    assert commits == [(previous, None, None, True, job.finished_at)]
    assert job.status is JobStatus.ERROR and job.error == "generation failed"
    assert job.progress == 0 and job.message == "" and job.audio_id is None


async def test_queued_cancellation_wakes_inline_waiter_only_after_commit(job, records):
    loop, commits = threading.get_ident(), []
    queue = JobQueue()
    ran = threading.Event()

    def cancel(item, at):
        commits.append((item.status, item.finished_at, threading.get_ident() != loop, at))
        return True

    records.cancel = cancel
    async with queue._sem:
        queue.submit(job.kind, lambda _: ran.set(), actor=job._actor, reserved=job)
        waiter = asyncio.create_task(queue.wait_for(job, timeout=3))
        await asyncio.sleep(0)
        assert not queue.cancel(job.id)
        assert await queue.cancel_reserved(job.id)
        assert not await queue.cancel_reserved(job.id)
        assert await asyncio.wait_for(waiter, 2) is job
        assert job.status is JobStatus.CANCELLED and job.started_at is None
        assert commits == [(JobStatus.QUEUED, None, True, job.finished_at)]
    assert not ran.is_set()


async def test_disconnect_during_cancel_does_not_strand_the_queued_worker(job, records):
    queue = JobQueue()
    entered, release = threading.Event(), threading.Event()

    def cancel(*args):
        entered.set()
        return release.wait(3)

    records.cancel = cancel
    async with queue._sem:
        queue.submit(job.kind, lambda _: {}, actor=job._actor, reserved=job)
        request = asyncio.create_task(queue.cancel_reserved(job.id))
        try:
            assert await asyncio.to_thread(entered.wait, 2)
            assert job.status is JobStatus.QUEUED
            request.cancel()
            with pytest.raises(asyncio.CancelledError):
                await request
        finally:
            release.set()
        await queue.wait_for(job, timeout=2)
        assert job.status is JobStatus.CANCELLED and job.started_at is None


async def test_refused_cancel_leaves_worker_eligible_to_start(job, records):
    queue = JobQueue()
    ran = threading.Event()

    def work(item):
        ran.set()
        item.finished_at = time.time()
        return {"audio_id": "voice"}

    records.start = lambda *_: True
    records.cancel = lambda *_: False
    async with queue._sem:
        queue.submit(job.kind, work, actor=job._actor, reserved=job)
        assert not await queue.cancel_reserved(job.id)
        assert job.status is JobStatus.QUEUED
    await queue.wait_for(job, timeout=3)
    assert ran.is_set() and job.status is JobStatus.DONE


@pytest.mark.parametrize("lost_start", [True, False])
async def test_lost_claim_or_unwritable_error_drops_stale_health_entry(job, records, lost_start):
    calls = []
    queue = JobQueue()
    records.start = lambda *_: not lost_start

    def run(item):
        calls.append(item.id)
        raise ValueError("private detail")

    def fail(*args):
        calls.append("fail")
        raise OSError("catalog unavailable")

    records.fail = fail
    queue.submit(job.kind, run, actor=job._actor, reserved=job)
    await queue.wait_for(job, timeout=3)
    assert calls == ([] if lost_start else [job.id, "fail"])
    assert job._record_failed and queue.get(job.id) is None
    assert job.audio_id is None and job.error is None and job.finished_at is None
    assert queue.stats()["tracked"] == 0 and queue.list(actor=job._actor) == []


async def test_pre_start_cancellation_returns_receipt_to_waiter(job, records):
    queue = JobQueue()
    # No worker tick has installed a cancellation handler yet.
    job._future = asyncio.get_running_loop().create_future()
    queue._jobs[job.id] = job
    records.cancel = lambda *_: True
    assert await queue.cancel_reserved(job.id)
    assert job._future.cancelled() and await queue.wait_for(job) is job
    assert job.status is JobStatus.CANCELLED and job.started_at is None


async def test_does_not_publish_uncommitted_audio(job, records):
    records.start = records.fail = lambda *_: True
    queue = JobQueue()
    queue.submit(job.kind, lambda _: {"audio_id": "orphan"}, actor=job._actor, reserved=job)
    await queue.wait_for(job, timeout=3)
    assert job.status is JobStatus.ERROR and job.audio_id is None


@pytest.mark.parametrize("outcome", ["done", "error", "cancelled"])
async def test_live_job_matches_durable_replay_without_loading_history(tmp_path, outcome):
    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        owner = accounts.create_account(db, "Writer")
        actor = Actor(path, owner, accounts.create_project(db, owner, "Story"))
    request = (actor, str(uuid4()), "worker", "music", "test", bytes(32))
    job, new = generation_records.claim(*request)
    assert new
    calls = []

    def work(item):
        row = generation_records.get(actor, "worker", item.id)
        calls.append((row.status, row.started_at))
        if outcome == "error":
            raise ValueError("private detail")
        item.message = "saving"
        meta = {"duration": 1.25, "sample_rate": 24000, "mime": "audio/wav"}
        at = time.time()
        assert generation_records.finish(item, "take", meta, at)
        item.finished_at = at
        return {"audio_id": "take", "meta": meta}

    queue = JobQueue()
    async with queue._sem:
        queue.submit(job.kind, work, actor=actor, reserved=job)
        if outcome == "cancelled":
            assert await queue.cancel_reserved(job.id)
    await queue.wait_for(job, timeout=3)
    assert calls == ([] if outcome == "cancelled" else [(JobStatus.RUNNING, job.started_at)])
    replay, new = generation_records.claim(*request)
    assert not new and replay.status.value == outcome
    assert replay.public() == job.public()
    fresh = JobQueue()
    assert fresh.stats()["tracked"] == 0 and fresh.list(actor=actor) == []
