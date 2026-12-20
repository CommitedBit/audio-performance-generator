"""Live queue progress must describe this requester, even under contention."""
from __future__ import annotations

import asyncio
import threading
import time
from contextvars import ContextVar
from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import pytest

import app
from app.jobs import REMOTE_CONCURRENCY, Job, JobQueue, JobStatus
from app.media_access import Actor


@pytest.fixture
def actor(tmp_path):
    return Actor(tmp_path / "catalog.db", "first", "story")


@pytest.fixture
def transitions(monkeypatch):
    hooks = SimpleNamespace(start=lambda *args: True, cancel=lambda *args: True, fail=lambda *args: True)
    monkeypatch.setattr(app, "generation_records", hooks, raising=False)
    return hooks


def submit(queue, actor, *, service="studio", remote=False, work=None):
    def generate(job):
        job.finished_at = time.time()
        return {"audio_id": job.id}

    job = Job(uuid4().hex, "music", _actor=actor, _service=service, _request_id=str(uuid4()))
    return queue.submit("music", work or generate, actor=actor, reserved=job, remote=remote)


def positions(*jobs):
    payloads = [job.public() for job in jobs]
    assert all(p["queue_position"] == p["meta"]["queue_position"] for p in payloads)
    return [p["queue_position"] for p in payloads]


async def test_positions_are_scoped_at_submission_before_the_first_tick(actor, transitions):
    queue = JobQueue()
    caller_meta = {"provider": "test"}
    async with queue._sem, queue._remote_sem:
        # All of these are submitted before any of the tasks can start.
        first = submit(queue, actor)
        foreign = [
            submit(queue, replace(actor, account_id="second")),
            submit(queue, replace(actor, project_id="other")),
            submit(queue, actor, service="other"),
            submit(queue, actor, remote=True),
        ]
        second = submit(queue, actor)
        third = submit(queue, actor)
        private = [queue.submit("music", lambda _: {}, caller_meta) for _ in range(2)]
        assert positions(first, second, third) == [0, 1, 2]
        assert positions(*foreign) == [0, 0, 0, 0]
        assert positions(*private) == [0, 1] and caller_meta == {"provider": "test"}
    await asyncio.gather(*(j._future for j in [first, second, third, *foreign, *private]))


async def test_simultaneous_jobs_count_only_earlier_waiters(actor, transitions):
    queue = JobQueue()
    async with queue._sem:
        jobs = [submit(queue, actor) for _ in range(4)]
        await asyncio.sleep(0)
        assert positions(*jobs) == [0, 1, 2, 3]
        old = queue.list(actor=actor)
        assert await queue.cancel_reserved(jobs[1].id)
        assert positions(*jobs) == [0, 0, 1, 2]
        assert not await queue.cancel_reserved(jobs[1].id)
        assert positions(*jobs) == [0, 0, 1, 2]
    await queue.wait_for(jobs[-1], timeout=3)
    assert positions(*jobs) == [0, 0, 0, 0]
    assert [p["meta"]["queue_position"] for p in old] == [3, 2, 1, 0]


@pytest.mark.parametrize("outcome", ["started", "refused", "failed", "lost"])
async def test_a_job_leaves_the_count_only_after_a_committed_transition(actor, transitions, outcome):
    queue = JobQueue(max_concurrent=2)
    entered, finish = threading.Event(), threading.Event()
    ready, release = threading.Event(), threading.Event()

    def start(job, at):
        if job is first:
            entered.set()
            assert finish.wait(5)
            if outcome == "refused":
                return False
            if outcome in ("failed", "lost"):
                raise OSError("start failed")
        return True

    def hold(job):
        ready.set()
        assert release.wait(5)
        job.finished_at = time.time()
        return {"audio_id": job.id}

    transitions.start = start
    transitions.fail = lambda *args: outcome != "lost"
    try:
        async with queue._sem:
            first = submit(queue, actor, work=hold)
            assert await asyncio.to_thread(entered.wait, 3)
            second = submit(queue, actor, work=hold)
            await asyncio.sleep(0)
            last = submit(queue, actor)
            await asyncio.sleep(0)
            assert positions(second, last) == [1, 2]
            finish.set()
            assert await asyncio.to_thread(ready.wait, 3)
            if outcome == "started":
                assert positions(second, last) == [0, 1]
            else:
                assert positions(last) == [0]
                assert (queue.get(first.id) is None) == (outcome != "failed")
    finally:
        finish.set()
        release.set()
        await asyncio.gather(*(j._future for j in list(queue._jobs.values())))


async def test_cancel_changes_positions_at_commit_and_leaves_earlier_replies_alone(actor, transitions):
    queue = JobQueue()
    entered, finish = threading.Event(), threading.Event()

    def cancel(*args):
        entered.set()
        return finish.wait(4)

    transitions.cancel = cancel
    async with queue._sem:
        first = submit(queue, actor)
        await asyncio.sleep(0)
        second = submit(queue, actor)
        await asyncio.sleep(0)
        previous = second.public()
        request = asyncio.create_task(queue.cancel_reserved(first.id))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            assert positions(first, second) == [0, 1]
        finally:
            finish.set()
        assert await request
        assert positions(first, second) == [0, 0]
    await queue.wait_for(second, timeout=3)
    assert previous["queue_position"] == previous["meta"]["queue_position"] == 1


async def test_personal_cancel_before_and_after_first_tick():
    queue = JobQueue()
    async with queue._sem:
        jobs = [queue.submit("music", lambda _: {}) for _ in range(4)]
        assert queue.cancel(jobs[0].id)
        await asyncio.sleep(0)
        assert queue.cancel(jobs[2].id)
        assert positions(*jobs) == [0, 0, 0, 1]
    await queue.wait_for(jobs[-1], timeout=3)
    assert all(j.status in (JobStatus.CANCELLED, JobStatus.DONE) for j in jobs)


@pytest.mark.parametrize("remote", [False, True])
@pytest.mark.parametrize("failed", [False, True])
async def test_detached_provider_retains_its_slot_until_thread_exit(actor, transitions, remote, failed):
    queue = JobQueue(max_concurrent=1)
    limit = REMOTE_CONCURRENCY if remote else 1
    count = 0
    lock = threading.Lock()
    entered, finish, next_call = threading.Event(), threading.Event(), threading.Event()
    context = ContextVar("context", default="unset")
    context.set("preserved")

    def hold(job):
        nonlocal count
        assert context.get() == "preserved"
        with lock:
            count += 1
            if count == limit:
                entered.set()
        assert finish.wait(5)
        if failed and job.id == batch[0].id:
            raise RuntimeError("after cancellation")
        job.finished_at = time.time()
        return {"audio_id": job.id}

    def follow(job):
        next_call.set()
        job.finished_at = time.time()
        return {"audio_id": job.id}

    batch = [submit(queue, actor, remote=remote, work=hold) for _ in range(limit)]
    tail = submit(queue, actor, remote=remote, work=follow)
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        task = batch[0]._future
        task.cancel()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(asyncio.shield(task), timeout=1)
        assert queue.get(batch[0].id) is None
        assert not await asyncio.to_thread(next_call.wait, 0.10)
        assert tail.status is JobStatus.QUEUED
    finally:
        finish.set()
        await asyncio.gather(*(job._future for job in [*batch, tail]), return_exceptions=True)
    assert next_call.is_set() and tail.status == JobStatus.DONE
    assert (queue._remote_sem if remote else queue._sem)._value == limit

@pytest.mark.parametrize("phase", ["submitted", "waiting", "starting", "failing"])
async def test_torn_down_task_cannot_hold_a_queue_position(actor, transitions, phase):
    queue = JobQueue()
    entered, finish = threading.Event(), threading.Event()

    def pause(*args):
        entered.set()
        return finish.wait(5)

    def fail(job):
        raise ValueError("generation failed")

    if phase == "starting":
        transitions.start = pause
    if phase == "failing":
        transitions.fail = pause
    try:
        if phase in ("submitted", "waiting"):
            await queue._sem.acquire()
        first = submit(queue, actor, work=fail)
        if phase == "waiting":
            await asyncio.sleep(0)
        elif phase in ("starting", "failing"):
            assert await asyncio.to_thread(entered.wait, 3)
        tail = submit(queue, actor)
        first._future.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first._future
        await asyncio.sleep(0)
        assert queue.get(first.id) is None and first._record_failed
        assert positions(tail) == [0]
    finally:
        finish.set()
        if phase in ("submitted", "waiting"):
            queue._sem.release()
        await queue.wait_for(tail, timeout=3)
    assert tail.status is JobStatus.DONE

@pytest.mark.parametrize("outcome", ["refused", "failed"])
async def test_next_reservation_can_wait_for_sql_with_accurate_counts(actor, transitions, outcome):
    queue = JobQueue()

    def start(job, at):
        if job is first:
            if outcome == "refused":
                return False
            raise OSError("could not start")
        return True

    transitions.start = start
    first, second, last = [submit(queue, actor) for _ in range(3)]
    async with second._transition:
        await queue.wait_for(first, timeout=3)
        assert positions(second, last) == [0, 1]
    await queue.wait_for(last, timeout=3)
    assert last.status is JobStatus.DONE


async def test_torn_down_personal_job_leaves_the_queue():
    queue = JobQueue()
    async with queue._sem:
        first, tail = [queue.submit("music", lambda _: {}) for _ in range(2)]
        first._future.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first._future
        assert first.status is JobStatus.CANCELLED and first.finished_at
        assert positions(first, tail) == [0, 0]
    await queue.wait_for(tail, timeout=3)
    assert tail.status is JobStatus.DONE

async def test_committed_delete_still_has_a_receipt_if_task_exits_during_sql(actor, transitions):
    queue = JobQueue()
    entered, finish = threading.Event(), threading.Event()

    def cancel(job, at):
        entered.set()
        return finish.wait(5)

    transitions.cancel = cancel
    async with queue._sem:
        first, tail = [submit(queue, actor) for _ in range(2)]
        request = asyncio.create_task(queue.cancel_reserved(first.id))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            first._future.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first._future
        finally:
            finish.set()
        assert await request
        assert first.status is JobStatus.CANCELLED and not first._record_failed
        assert positions(first, tail) == [0, 0]
    await queue.wait_for(tail, timeout=3)
    assert tail.status is JobStatus.DONE
