"""Durable, private project requests. A replay never puts work back in a queue."""
from __future__ import annotations

import fcntl
import math
import os
import re
import sqlite3
import stat
import time
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from . import catalog, records, roles
from .jobs import Job, JobStatus

if TYPE_CHECKING:
    from .media_access import Actor

_SCOPE = "project_id=? AND account_id=?"
_TARGET = f"{_SCOPE} AND service=? AND id=? AND request_id=?"
_INTERRUPTED = "Generation interrupted by a service restart."


def _supports_recovery(db: sqlite3.Connection) -> bool:
    return db.execute("PRAGMA user_version").fetchone()[0] >= 15


def _select(db: sqlite3.Connection) -> str:
    reason = ("EXISTS (SELECT 1 FROM generation_interruptions WHERE job_id=generation_jobs.id)"
              if _supports_recovery(db) else "0")
    return f"SELECT *, {reason} AS interrupted FROM generation_jobs"


def _lock_path(path: Path, job_id: str) -> Path:
    if not re.fullmatch("[a-f0-9]{32}", job_id):
        raise catalog.CatalogError("Invalid generation ID")
    return path.resolve().with_name(f".story-job-{job_id}.lock")


def _release(job: Job) -> None:
    # A committed terminal row never becomes active again. Only now is it
    # safe to remove the lock file. Cleanup cannot undo a committed result.
    if job._lease is not None:
        with job._lease, suppress(OSError):
            Path(job._lease.name).unlink()
        job._lease = None


def _abandoned(path: Path) -> bool:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        # Upgrading requires stopping the old workers. Jobs left by those
        # versions have no file. New claims take the lock before commit.
        return True
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise OSError("Invalid generation lock")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        return True
    finally:
        os.close(fd)


def recover(path: Path, *, pending: set[str] | None = None) -> int:
    """Reconcile lost workers. An optional set tracks jobs still live at startup."""
    abandoned = []
    live = set()
    with catalog.connect(path) as db:
        if not _supports_recovery(db):
            if pending is not None:
                pending.clear()
            return 0
        # The writer reservation covers the entire scan and both updates.
        # Never wait here for a live provider that needs SQLite to finish.
        active = "SELECT id FROM generation_jobs WHERE status IN ('queued','running')"
        if pending:
            ids = [key for key in pending if db.execute(active + " AND id=?", (key,)).fetchone()]
        else:
            ids = [row["id"] for row in db.execute(active)]
        for key in ids:
            lock = _lock_path(path, key)
            if not _abandoned(lock):
                live.add(key)
                continue
            db.execute("UPDATE generation_jobs SET status='error', finished_at=? WHERE id=?",
                       (time.time(), key))
            db.execute("INSERT INTO generation_interruptions VALUES (?)", (key,))
            abandoned.append(lock)
    if pending is not None:
        pending.clear()
        pending.update(live)
    for lock in abandoned:
        with suppress(OSError):
            lock.unlink()
    return len(abandoned)


def _available(db: sqlite3.Connection) -> bool:
    return db.execute("PRAGMA user_version").fetchone()[0] >= 13


def _require_schema(db: sqlite3.Connection) -> None:
    if not _available(db):
        raise catalog.CatalogError("Upgrade generation records first")


def _scope(db: sqlite3.Connection, actor: Actor) -> tuple[str, str]:
    if actor.project_id is None:
        raise PermissionError
    roles.require(db, actor.account_id, actor.project_id, "generate")
    return actor.project_id, actor.account_id


def _restore(actor: Actor, row: sqlite3.Row) -> Job:
    status = JobStatus(row["status"])
    meta = {"provider": row["provider"]}
    if status != JobStatus.QUEUED:
        meta["queue_position"] = 0
    done = status == JobStatus.DONE
    if done:
        meta.update({k: row[k] for k in ("duration", "sample_rate", "mime")})
    return Job(
        id=row["id"], kind=row["kind"], status=status, meta=meta,
        created_at=row["created_at"], started_at=row["started_at"], finished_at=row["finished_at"],
        audio_id=row["audio_id"], progress=1.0 if done else 0.0, message="saving" if done else "",
        error=(_INTERRUPTED if row["interrupted"] else "generation failed") if status == JobStatus.ERROR else None,
        _actor=actor, _request_id=row["request_id"], _service=row["service"],
    )


def claim(
    actor: Actor, request_id: str, service: str, kind: str, provider: str, digest: bytes,
) -> tuple[Job, bool]:
    if not isinstance(request_id, str) or len(request_id) != 36 or str(UUID(request_id)) != request_id.lower():
        raise ValueError
    if kind not in ("speech", "music", "sfx") or not isinstance(digest, bytes) or len(digest) != 32:
        raise ValueError
    request_id = request_id.lower()
    # BEGIN IMMEDIATE serializes workers even when a retry reaches another
    # service. Routing is part of the meaning of a request, never its key.
    with ExitStack() as rollback:
        with catalog.connect(actor.path) as db:
            _require_schema(db)
            scope = _scope(db, actor)
            row = db.execute(
                f"{_select(db)} WHERE {_SCOPE} AND request_id=?", (*scope, request_id),
            ).fetchone()
            if row:
                if (row["service"], row["kind"], row["provider"], row["digest"]) != (service, kind, provider, digest):
                    raise roles.ConflictError
                return _restore(actor, row), False
            job = Job(id=uuid4().hex, kind=kind, meta={"provider": provider},
                      _actor=actor, _request_id=request_id, _service=service)
            db.execute(
                "INSERT INTO generation_jobs (id, project_id, account_id, request_id, service, kind, provider, "
                "digest, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)",
                (job.id, *scope, request_id, service, kind, provider, digest, job.created_at),
            )
            if _supports_recovery(db):
                # A second service may start between this commit and queue.submit.
                # Lock before the reservation can be observed, even for queued work.
                job._lease = _lock_path(actor.path, job.id).open("xb")
                rollback.callback(_release, job)
                fcntl.flock(job._lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # A failed COMMIT must release the lock, even if the exception
        # traceback still owns a reference to the reservation.
        rollback.pop_all()
    return job, True


def get(actor: Actor, service: str, job_id: str) -> Job | None:
    with catalog.connect(actor.path) as db:
        scope = _scope(db, actor)
        if not _available(db):
            return None
        row = db.execute(
            f"{_select(db)} WHERE {_SCOPE} AND service=? AND id=?", (*scope, service, job_id),
        ).fetchone()
        return _restore(actor, row) if row else None


def recent(actor: Actor, service: str, limit: int) -> list[Job]:
    with catalog.connect(actor.path) as db:
        scope = _scope(db, actor)
        if not _available(db) or limit <= 0:
            return []
        rows = db.execute(
            f"{_select(db)} WHERE {_SCOPE} AND service=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            (*scope, service, limit),
        )
        return [_restore(actor, row) for row in rows]


@contextmanager
def _worker(job: Job) -> Iterator[tuple[sqlite3.Connection, tuple[str, ...]]]:
    # Once accepted, work may finish even after removal. Only the original
    # request can transition, and every later read still needs access.
    actor = job._actor
    if actor is None or actor.project_id is None or job._request_id is None:
        raise ValueError
    with catalog.connect(actor.path) as db:
        # Purge removed the reservation, so no terminal update can release
        # its lock. Only the worker that already holds it should close it.
        if job._lease is not None and records.deleted(db, actor.project_id):
            _release(job)
        _require_schema(db)
        yield db, (actor.project_id, actor.account_id, job._service, job.id, job._request_id)


def start(job: Job, at: float) -> bool:
    with _worker(job) as (db, key):
        return db.execute(
            f"UPDATE generation_jobs SET status='running', started_at=? WHERE {_TARGET} AND status='queued'",
            (at, *key),
        ).rowcount == 1


def cancel(job: Job, at: float) -> bool:
    with _worker(job) as (db, key):
        changed = db.execute(
            f"UPDATE generation_jobs SET status='cancelled', finished_at=? WHERE {_TARGET} AND status='queued'",
            (at, *key),
        ).rowcount == 1
    if changed:
        _release(job)
    return changed


def fail(job: Job, at: float) -> bool:
    with _worker(job) as (db, key):
        changed = db.execute(
            f"UPDATE generation_jobs SET status='error', finished_at=? WHERE {_TARGET} AND status IN ('queued','running')",
            (at, *key),
        ).rowcount == 1
    if changed:
        _release(job)
    return changed


def finish(job: Job, source: str, meta: dict, at: float, *, prompt: str | None = None) -> bool:
    with _worker(job) as (db, key):
        row = db.execute(
            f"SELECT * FROM generation_jobs WHERE {_TARGET} AND status='running'", key,
        ).fetchone()
        if row is None:
            return False
        # Store only playback fields. Provider replies and exceptions can
        # include prompts, private paths or service credentials.
        duration, rate, mime = meta.get("duration"), meta.get("sample_rate"), meta.get("mime")
        if (type(duration) not in (float, int) or not math.isfinite(duration) or duration <= 0
                or type(rate) is not int or rate <= 0 or mime not in ("audio/wav", "audio/mpeg")):
            raise ValueError
        # register_media also serves retries of imports. A fresh recording
        # must never reclassify an existing personal recording as a project take.
        if db.execute("SELECT 1 FROM media WHERE kind='audio' AND source_id=?", (source,)).fetchone():
            raise roles.ConflictError
        media = records.register_media(db, row["account_id"], "audio", source)
        db.execute("INSERT INTO private_takes VALUES (?, ?)", (media, row["project_id"]))
        if prompt is not None and db.execute("PRAGMA user_version").fetchone()[0] >= 14:
            # Only an explicit placement will share this exact prompt. The
            # requester may already be writing a different draft elsewhere.
            db.execute("INSERT INTO take_placements (media_id, prompt) VALUES (?, ?)", (media, prompt))
        db.execute(
            "UPDATE generation_jobs SET status='done', finished_at=?, media_id=?, audio_id=?, "
            "duration=?, sample_rate=?, mime=? WHERE id=?",
            (at, media, source, duration, rate, mime, job.id),
        )
    _release(job)
    return True
