"""Short-lived visits on a single gateway. Nothing here authorizes an edit."""
from __future__ import annotations

import json
import math
import re
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from time import monotonic, time
from uuid import UUID

from . import catalog, roles, sessions, story_documents

_LEASE = 3
_LIMIT = 4096
_BASE = {"visit", "seq", "state"}
_NUMBER = re.compile(r"(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")


@dataclass
class _Visit:
    actor: str
    seq: int
    received: float
    tag: str
    preview: dict | None

    def hide(self) -> None:
        # Keep only a high-water mark so a late drag cannot undo a leave.
        self.tag = ""
        self.preview = None


_lock = Lock()
_visits: dict[tuple[Path, str, bytes, str], _Visit] = {}


def forget(path: Path, project: str, account: str | None) -> None:
    # A demotion and immediate re-promotion can occur between two heartbeats.
    path = path.resolve()
    with _lock:
        for (location, story, _, _), visit in _visits.items():
            if (location, story) == (path, project) and (account is None or visit.actor == account):
                visit.hide()


def _preview(fields: dict[str, str], raw: bytes) -> dict:
    if fields.get("state") != "preview" or fields.keys() != _BASE | {"clipId", "start", "duration"}:
        raise ValueError
    if not all(_NUMBER.fullmatch(fields[key]) for key in ("start", "duration")):
        raise ValueError
    start, duration = float(fields["start"]), float(fields["duration"])
    if duration <= 0 or not math.isfinite(start + duration):
        raise ValueError
    # Only a clip in this committed snapshot can be previewed. A private
    # take, draft or local insertion must never appear on a peer's screen.
    if not any(c["id"] == fields["clipId"] for c in json.loads(raw)["project"]["clips"]):
        raise ValueError
    return {"clipId": fields["clipId"], "start": start, "duration": duration}


def _name(db: sqlite3.Connection, project: str, actor: str, digest: bytes) -> str | None:
    row = db.execute(
        "SELECT a.name FROM sessions s JOIN accounts a ON a.id=s.account_id "
        "WHERE s.digest=? AND s.account_id=? AND s.expires_at>?", (digest, actor, int(time())),
    ).fetchone()
    if row is None:
        return None
    try:
        roles.require(db, actor, project, "editTimeline")
    except PermissionError:
        return None
    return row["name"]


def exchange(
    db: sqlite3.Connection, path: Path, project: str, actor: str, token: str,
    fields: dict[str, str], match: list[str],
) -> list[dict]:
    """Caller verified this session and edit access in the same read-only snapshot."""
    if len(match) != 1:
        raise story_documents.StaleRevision
    tag = match[0]
    if fields.get("state") in ("here", "leave") and fields.keys() == _BASE:
        # Unchanged heartbeats need an exact digest but no decoded clips.
        try:
            changed = story_documents.changed_story(db, project, tag)
        except ValueError:
            raise story_documents.StaleRevision from None
        if changed is not None:
            raise story_documents.StaleRevision
        preview = None
    else:
        raw, current = story_documents.open_story(db, actor, project)
        if tag != current:
            raise story_documents.StaleRevision
        preview = _preview(fields, raw)
    visit_id = UUID(fields["visit"])
    if visit_id.version != 4 or str(visit_id) != fields["visit"]:
        raise ValueError
    if not re.fullmatch(r"[1-9][0-9]{0,15}", fields["seq"]) or int(fields["seq"]) >= 2**53:
        raise ValueError
    seq = int(fields["seq"])
    path = path.resolve()
    key = (path, project, sessions._digest(token), fields["visit"])
    with _lock:
        now = monotonic()
        for other, visit in list(_visits.items()):
            if now - visit.received >= 60:
                del _visits[other]
            elif now - visit.received >= _LEASE:
                visit.hide()

        if key not in _visits and len(_visits) >= _LIMIT:
            raise catalog.CatalogError("Activity unavailable")
        if key not in _visits or seq > _visits[key].seq:
            # Insertion order breaks ties across tabs. An old sequence
            # cannot renew a lease, even if its preview had the same values.
            _visits.pop(key, None)
            _visits[key] = _Visit(actor, seq, now, "" if fields["state"] == "leave" else tag, preview)

        peers = {}
        names = {}
        for (location, story, digest, _), visit in _visits.items():
            if (location, story) != (path, project) or not visit.tag:
                continue
            if visit.tag != tag:
                visit.hide()
                continue
            if (digest, visit.actor) not in names:
                names[digest, visit.actor] = _name(db, project, visit.actor, digest)
            name = names[digest, visit.actor]
            if name is None:
                visit.hide()
            elif visit.actor != actor and (visit.preview or visit.actor not in peers):
                # Idle heartbeats in a second tab can't hide a drag.
                peers[visit.actor] = {"name": name, **(visit.preview or {})}
        return list(peers.values())
