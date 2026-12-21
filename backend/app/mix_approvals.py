"""Exact preview receipts. The caller checks approval rights in the same transaction."""
from __future__ import annotations

import hashlib
import re
import sqlite3
import struct
from uuid import uuid4

from . import catalog, sessions


class Conflict(RuntimeError):
    """The requested preview or approval is no longer current."""


class ExpiredSession(Conflict):
    """The login ended between the HTTP permission check and this write."""


def _active(db: sqlite3.Connection) -> None:
    if db.execute("PRAGMA user_version").fetchone()[0] < 17:
        raise catalog.CatalogError("Upgrade mix storage first")


def _session(db: sqlite3.Connection, actor: str, token: str) -> bytes:
    _active(db)
    identity = sessions.current_in(db, token)
    digest = sessions._digest(token)
    if not identity or identity["id"] != actor or digest is None:
        raise ExpiredSession
    return digest


def _check_version(version: str) -> None:
    if not isinstance(version, str) or not re.fullmatch(r'"[1-9][0-9]{0,18}-[0-9a-f]{64}"', version):
        raise catalog.CatalogError("Invalid mix version")


def _checksum(wav: bytes) -> str:
    # Accept only the renderer's plain stereo PCM16 format, with no trailing
    # bytes or metadata. Recheck before promoting the stored preview.
    if not isinstance(wav, bytes) or not 48 <= len(wav) <= 44 + 600 * 44100 * 4 or len(wav) % 4:
        raise catalog.CatalogError("Invalid mix length")
    header = struct.pack("<4sI8sIHHIIHH4sI", b"RIFF", len(wav) - 8, b"WAVEfmt ", 16, 1, 2, 44100,
                         176400, 4, 16, b"data", len(wav) - 44)
    if wav[:44] != header:
        raise catalog.CatalogError("Invalid mix format")
    return hashlib.sha256(wav).hexdigest()


def _receipt(row: sqlite3.Row) -> dict:
    _check_version(row["version"])
    if not isinstance(row["sha256"], str) or not re.fullmatch("[0-9a-f]{64}", row["sha256"]):
        raise catalog.CatalogError("Invalid mix checksum")
    return {"version": row["version"], "sha256": row["sha256"]}


def _baseline(db: sqlite3.Connection, project: str) -> str | None:
    row = db.execute("SELECT id FROM approved_mixes WHERE project_id=?", (project,)).fetchone()
    return row[0] if row else None


def preview(db: sqlite3.Connection, actor: str, project: str, token: str, tag: str, wav: bytes) -> str:
    digest = _session(db, actor, token)
    _check_version(tag)
    key = uuid4().hex
    db.execute(
        "INSERT INTO mix_previews (project_id, actor_id, session_digest, id, version, sha256, wav, baseline_id) "
        "VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (project_id,actor_id) DO UPDATE SET "
        "session_digest=excluded.session_digest, id=excluded.id, version=excluded.version, "
        "sha256=excluded.sha256, wav=excluded.wav, baseline_id=excluded.baseline_id",
        (project, actor, digest, key, tag, _checksum(wav), wav, _baseline(db, project)),
    )
    return key


def approve(
    db: sqlite3.Connection, actor: str, project: str, token: str, preview_id: str, tag: str, sha256: str,
) -> dict:
    digest = _session(db, actor, token)
    row = db.execute(
        "SELECT id, version, sha256, wav, baseline_id FROM mix_previews "
        "WHERE project_id=? AND actor_id=? AND session_digest=?", (project, actor, digest),
    ).fetchone()
    if not row or row["id"] != preview_id or row["baseline_id"] != _baseline(db, project):
        raise Conflict
    receipt = _receipt(row)
    if receipt["version"] != tag or receipt["sha256"] != sha256:
        raise Conflict

    verify_audio(row["wav"], sha256)
    del row

    # Copy inside SQLite. A later edit, missing source or history expiry
    # must never cause an approval to publish a newly rendered performance.
    db.execute(
        "INSERT INTO approved_mixes (project_id, actor_id, id, version, sha256, wav) "
        "SELECT project_id, actor_id, id, version, sha256, wav FROM mix_previews WHERE id=? "
        "ON CONFLICT (project_id) DO UPDATE SET actor_id=excluded.actor_id, id=excluded.id, "
        "version=excluded.version, sha256=excluded.sha256, wav=excluded.wav", (preview_id,),
    )
    db.execute("DELETE FROM mix_previews WHERE project_id=?", (project,))
    return receipt


def status(db: sqlite3.Connection, project: str) -> dict | None:
    # Frequent status checks must not load a full recording or block repair
    # of a damaged one. Delivery must verify the WAV against this digest.
    _active(db)
    row = db.execute("SELECT version, sha256 FROM approved_mixes WHERE project_id=?", (project,)).fetchone()
    return _receipt(row) if row else None


def _publication(db: sqlite3.Connection, project: str, *, audio: bool) -> sqlite3.Row | None:
    if db.execute("PRAGMA user_version").fetchone()[0] < 17:
        return None
    columns = "id, version, sha256, wav" if audio else "id, version, sha256"
    row = db.execute(f"SELECT {columns} FROM approved_mixes WHERE project_id=?", (project,)).fetchone()
    if row is not None:
        _receipt(row)
        if not isinstance(row["id"], str) or not re.fullmatch("[0-9a-f]{32}", row["id"]):
            raise catalog.CatalogError("Invalid approval ID")
    return row


def published(db: sqlite3.Connection, project: str) -> tuple[str, str] | None:
    # Identical bytes can be approved twice. Compare the ID too on the final access check.
    row = _publication(db, project, audio=False)
    return (row["id"], row["sha256"]) if row else None


def fetch_audio(db: sqlite3.Connection, project: str) -> tuple[str, str, bytes] | None:
    """Load the approved bytes for verification outside the read transaction."""
    row = _publication(db, project, audio=True)
    return (row["id"], row["sha256"], row["wav"]) if row else None


def verify_audio(wav: bytes, digest: str) -> None:
    if _checksum(wav) != digest:
        raise catalog.CatalogError("Stored mix changed")


def approval_tag(db: sqlite3.Connection, project: str) -> str | None:
    current = published(db, project)
    if current is None:
        return None
    # Reapproving the same WAV must invalidate an older withdrawal request.
    return f'"mix-{hashlib.sha256(current[0].encode()).hexdigest()}"'


def withdraw(db: sqlite3.Connection, actor: str, project: str, token: str, tag: str) -> None:
    _session(db, actor, token)
    current = approval_tag(db, project)
    if current is None or current != tag:
        raise Conflict
    # Invalidate every outstanding replacement under the same writer lock.
    db.execute("DELETE FROM approved_mixes WHERE project_id=?", (project,))
    db.execute("DELETE FROM mix_previews WHERE project_id=?", (project,))
