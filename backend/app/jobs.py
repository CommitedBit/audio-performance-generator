"""In-process job queue for generation work.

Music generation can take minutes, which is far too long to hold an HTTP
request open through a proxy. Callers enqueue a job, get an id back, and poll.
Short work (TTS) can still await the job inline via `wait_for`.

Generation is serialised by a semaphore because a single GPU cannot safely run
two audio models concurrently -- raise MAX_CONCURRENT_JOBS only if VRAM allows.
"""
from __future__ import annotations

import asyncio
import enum
import logging
import time
import uuid
from collections.abc import Callable
from contextvars import copy_context
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, BinaryIO

if TYPE_CHECKING:
    from .media_access import Actor

log = logging.getLogger(__name__)


class JobStatus(str, enum.Enum):
    QUEUED = "queued"
    RUNNING = "running"
    DONE = "done"
    ERROR = "error"
    CANCELLED = "cancelled"


@dataclass
class Job:
    id: str
    kind: str
    status: JobStatus = JobStatus.QUEUED
    progress: float = 0.0
    message: str = ""
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    audio_id: str | None = None
    error: str | None = None
    meta: dict = field(default_factory=dict)
    # "local" jobs share the GPU-sized semaphore; "remote" (cloud) jobs run in a
    # separate lane so they never wait behind local inference.
    lane: str = "local"
    _future: asyncio.Future | None = field(default=None, repr=False, compare=False)
    # Ownership must never travel in meta, which is returned to the browser.
    _actor: Actor | None = field(default=None, repr=False)
    _request_id: str | None = field(default=None, repr=False)
    _service: str = field(default="", repr=False)
    _record_failed: bool = field(default=False, repr=False)
    # The synchronous provider still owns this reference if its asyncio
    # waiter is cancelled. A replay of the durable job never owns the lock.
    _lease: BinaryIO | None = field(default=None, repr=False, compare=False)
    # A queued DELETE and the worker can be awaiting different SQLite threads.
    _transition: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False, compare=False)

    def public(self) -> dict:
        # Later queue updates must not change an already constructed reply.
        meta = self.meta.copy()
        return {
            "id": self.id,
            **({"request_id": self._request_id} if self._request_id is not None else {}),
            "kind": self.kind,
            "status": self.status.value,
            "progress": round(self.progress, 3),
            "message": self.message,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "audio_id": self.audio_id,
            "error": self.error,
            "meta": meta,
            "queue_position": meta.get("queue_position"),
        }


# Concurrent cloud requests allowed in the remote lane.
REMOTE_CONCURRENCY = 4


class JobQueue:
    def __init__(self, max_concurrent: int = 1, retain: int = 200) -> None:
        self._jobs: dict[str, Job] = {}
        self._order: list[str] = []
        self._retain = retain
        self._sem = asyncio.Semaphore(max_concurrent)
        self._max_concurrent = max_concurrent
        # Cloud providers use no local GPU, so MAX_CONCURRENT_JOBS must not gate
        # them. They were queued behind local jobs: an ElevenLabs line could sit
        # behind a 600 s ACE-Step job and blow past the 180 s inline speech wait.
        # Bounded anyway, so a burst cannot open unlimited outbound requests.
        self._remote_sem = asyncio.Semaphore(REMOTE_CONCURRENCY)

    def submit(self, kind: str, fn: Callable[[Job], dict], meta: dict | None = None,
               *, remote: bool = False, actor: Actor | None = None, reserved: Job | None = None) -> Job:
        """Queue `fn`, which runs on a worker thread and returns a result dict.

        `fn` receives its own Job so it can report progress.
        """
        if reserved is not None and (
            reserved.id in self._jobs or reserved.status is not JobStatus.QUEUED
            or reserved._request_id is None or reserved.kind != kind or reserved._actor is None
            or reserved._actor.project_id is None or (actor is not None and reserved._actor != actor)
        ):
            raise ValueError("invalid job reservation")
        job = reserved or Job(id=uuid.uuid4().hex, kind=kind, meta=dict(meta or {}), _actor=actor)
        job.lane = "remote" if remote else "local"
        self._jobs[job.id] = job
        self._order.append(job.id)
        self._evict()
        self._positions(job)
        job._future = asyncio.ensure_future(self._run(job, fn))
        job._future.add_done_callback(lambda task: self._on_exit(job, task))
        return job

    def _on_exit(self, job: Job, task: asyncio.Future) -> None:
        # A task can be torn down before _run even enters its first try,
        # or while SQLite commits. A successful DELETE already set CANCELLED.
        if task.cancelled() and job.status in (JobStatus.QUEUED, JobStatus.RUNNING):
            if job._request_id is not None:
                # A surviving thread still owns the job and its recovery lock.
                self._discard(job)
            else:
                job.status = JobStatus.CANCELLED
                job.finished_at = time.time()
                self._positions(job)

    def _positions(self, changed: Job) -> None:
        # Use admission order, not task startup order. A burst can be fully
        # queued before its first task runs. Only count earlier requests
        # visible to this requester on this service in the same lane.
        ahead = 0
        for item in self._jobs.values():
            if (item.status is JobStatus.QUEUED and item.lane == changed.lane
                    and item._actor == changed._actor and item._service == changed._service):
                item.meta["queue_position"] = ahead
                ahead += 1
        if changed.status is not JobStatus.QUEUED:
            changed.meta["queue_position"] = 0

    async def _run(self, job: Job, fn: Callable[[Job], dict]) -> dict:
        lane = self._sem if job.lane == "local" else self._remote_sem
        worker = None
        await lane.acquire()
        try:
            if job.status is JobStatus.CANCELLED:
                return {}
            if job._request_id is not None:
                async with job._transition:
                    if not await self._start_reserved(job):
                        return {}
            else:
                job.started_at = time.time()
            job.status = JobStatus.RUNNING
            self._positions(job)
            try:
                # Keep the underlying future alive if the queue task is torn
                # down. Cancelling the waiter cannot interrupt a model thread.
                loop = asyncio.get_running_loop()
                worker = loop.run_in_executor(None, copy_context().run, fn, job)
                result = await asyncio.shield(worker)
                if job._request_id is not None:
                    # The worker sets this timestamp only after the transaction
                    # registering the recording and its job has committed.
                    if job.finished_at is None or not result.get("audio_id"):
                        raise RuntimeError("missing recording receipt")
                else:
                    job.finished_at = time.time()
                job.meta.update(result.get("meta", {}))
                job.audio_id = result.get("audio_id")
                job.progress = 1.0
                job.status = JobStatus.DONE
                return result
            except Exception as exc:                     # noqa: BLE001
                log.exception("job %s (%s) failed", job.id, job.kind)
                await self._fail(job, exc)
                return {}
        finally:
            if worker is None or worker.done():
                lane.release()
            else:
                # Only the actual provider exit frees capacity. Consume an
                # abandoned exception without exposing private model details.
                def release(future: asyncio.Future) -> None:
                    lane.release()
                    if not future.cancelled():
                        future.exception()

                worker.add_done_callback(release)

    async def _start_reserved(self, job: Job) -> bool:
        from . import generation_records

        at = time.time()
        try:
            started = await asyncio.to_thread(generation_records.start, job, at)
        except Exception as exc:
            await self._fail(job, exc)
            return False
        if not started:
            # Another worker owns this row or it is already terminal.
            self._discard(job)
            return False
        job.started_at = at
        return True

    async def _fail(self, job: Job, exc: Exception) -> None:
        at = time.time()
        if job._request_id is not None:
            from . import generation_records

            try:
                committed = await asyncio.to_thread(generation_records.fail, job, at)
            except Exception:
                committed = False
            if not committed:
                self._discard(job)
                return
            job.message, job.progress = "", 0.0
        # Provider and catalog errors can expose private paths and service details.
        if job._actor is not None:
            job.error = "generation failed"
        else:
            job.error = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
        job.finished_at = at
        job.status = JobStatus.ERROR
        self._positions(job)

    def _discard(self, job: Job) -> None:
        # No truthful local outcome. Inline replies must report unavailability,
        # and polls must consult the catalog instead of a stranded live job.
        job._record_failed = True
        self._jobs.pop(job.id)
        self._order.remove(job.id)
        self._positions(job)

    async def cancel_reserved(self, job_id: str) -> bool:
        job = self._jobs.get(job_id)
        if job is None or job._request_id is None:
            return False
        # A disconnect must not strand a committed cancellation in memory.
        return await asyncio.shield(self._cancel_reserved(job))

    async def _cancel_reserved(self, job: Job) -> bool:
        from . import generation_records

        async with job._transition:
            if job.status is not JobStatus.QUEUED or job._record_failed or job._future is None:
                return False
            at = time.time()
            if not await asyncio.to_thread(generation_records.cancel, job, at):
                return False
            # The worker could have exited during the write. This commit
            # supplies a definitive receipt even if _on_exit discarded it.
            job._record_failed = False
            job.finished_at = at
            job.status = JobStatus.CANCELLED
            self._positions(job)
            job._future.cancel()
            return True

    async def wait_for(self, job: Job, timeout: float | None = None) -> Job:
        if job._request_id is not None and job._future is not None:
            # DELETE may cancel a queued task before its first tick. Await the
            # receipt without swallowing cancellation of the inline request.
            done, _ = await asyncio.wait({job._future}, timeout=timeout)
            if done and not (job._future.cancelled() and job.status is JobStatus.CANCELLED):
                job._future.result()
            return job
        if job._future is not None:
            # DELETE can cancel the queued task while a speech request waits.
            # Wait for completion without propagating cancellation between the
            # two tasks. A timeout leaves the job available for polling.
            done, _ = await asyncio.wait({job._future}, timeout=timeout)
            if done and not job._future.cancelled():
                job._future.result()  # Surface unexpected worker exceptions.
        return job

    def get(self, job_id: str) -> Job | None:
        return self._jobs.get(job_id)

    def cancel(self, job_id: str) -> bool:
        job = self._jobs.get(job_id)
        if job is None or job._request_id is not None:
            return False
        # A job already inside torch cannot be interrupted; cancelling only
        # helps while it is still queued. Say so rather than pretending.
        if job.status is JobStatus.QUEUED and job._future is not None:
            # A queued task can be cancelled before it enters _run's finally.
            job.finished_at = time.time()
            job.status = JobStatus.CANCELLED
            self._positions(job)
            job._future.cancel()
            return True
        return False

    def list(self, limit: int = 50, *, actor: Actor | None = None) -> list[dict]:
        visible = []
        for job_id in reversed(self._order):
            job = self._jobs.get(job_id)
            if job is not None and job._actor == actor:
                visible.append(job.public())
                if len(visible) == limit:
                    break
        return visible

    def stats(self) -> dict:
        counts: dict[str, int] = {}
        for j in self._jobs.values():
            counts[j.status.value] = counts.get(j.status.value, 0) + 1
        return {"max_concurrent": self._max_concurrent, "tracked": len(self._jobs), "by_status": counts}

    def _evict(self) -> None:
        """Drop the oldest FINISHED jobs until at most `retain` remain.

        Live jobs are never evicted, and nothing is reordered. This used to
        move a live job from the head to the end and stop: the running job
        then listed as the newest, and one job beyond `retain` was kept.
        """
        excess = len(self._order) - self._retain
        if excess <= 0:
            return
        kept: list[str] = []
        for job_id in self._order:
            job = self._jobs.get(job_id)
            if excess > 0 and (job is None or job.status not in {JobStatus.QUEUED, JobStatus.RUNNING}):
                self._jobs.pop(job_id, None)
                excess -= 1
            else:
                kept.append(job_id)
        self._order = kept
