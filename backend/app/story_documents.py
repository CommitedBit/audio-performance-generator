"""The current project snapshot and its playback permissions share one transaction."""
from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
from contextlib import closing
from uuid import uuid4

from . import catalog, grants, records, roles, story_audio, story_format, takes, timeline_edits

_DEFAULTS = {"track-voice": "Voice", "track-sfx": "SFX", "track-music": "Music"}


class StaleRevision(Exception):
    """Another writer has already committed a different revision."""


class EditConflict(StaleRevision):
    """A verified comparison, without committing the disputed edit."""

    def __init__(self, kind: str):
        super().__init__()
        self.kind = kind


def _legacy_tracks(db: sqlite3.Connection, project: str) -> list[dict]:
    names = dict(db.execute("SELECT track_id, name FROM track_names WHERE project_id = ?", (project,)))
    return [
        {"id": key, "type": key.removeprefix("track-"), "name": names.get(key, default)}
        for key, default in _DEFAULTS.items()
    ]


def _check_no_history(db: sqlite3.Connection, project: str) -> None:
    # A missing document may have lost its last current clip before it
    # disappeared. Starting over at revision zero would reuse its history.
    prefix = catalog.history_prefix(db)
    if prefix is not None and db.execute(
        f"SELECT 1 FROM {prefix}story_versions WHERE project_id=? LIMIT 1", (project,),
    ).fetchone():
        raise catalog.CatalogError("Missing project document")
    # The last automatic snapshot can expire while its replacement is still
    # current. Neither that revision nor a named current one may be reused.
    for key in ("retired_versions", "version_names"):
        table = catalog.installed_table(db, 18, key)
        if table and db.execute(f"SELECT 1 FROM {table} WHERE project_id=? LIMIT 1", (project,)).fetchone():
            raise catalog.CatalogError("Missing project document")


def _saved(db: sqlite3.Connection, project: str) -> tuple[dict, int] | None:
    if db.execute("PRAGMA user_version").fetchone()[0] < 8:
        # A legacy rename must not silently diverge from a parked snapshot.
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='_saved_v8_story_documents'").fetchone() and (
            db.execute("SELECT 1 FROM _saved_v8_story_documents WHERE project_id=?", (project,)).fetchone()
        ):
            raise catalog.CatalogError("Project document parked")
        _check_no_history(db, project)
        return None
    row = db.execute(
        "SELECT d.body, d.revision, p.title FROM story_documents d JOIN projects p ON d.project_id=p.id "
        "WHERE d.project_id=?", (project,),
    ).fetchone()
    if row is None:
        # Surviving links rule out a title-only project. Do not show
        # editable default tracks for a missing timeline.
        if not story_audio.linked(db, project, []):
            raise catalog.CatalogError("Missing project document")
        _check_no_history(db, project)
        return None
    try:
        document = story_format.decode(row["body"])
    except ValueError as exc:
        raise catalog.CatalogError("Invalid saved story") from exc
    data = document["project"]
    if (data["id"] != project or data["name"] != row["title"]
            or not story_audio.linked(db, project, data["clips"])):
        raise catalog.CatalogError("Inconsistent saved story")
    return document, row["revision"]


def _retain(db: sqlite3.Connection, project: str, revision: int, timestamp: int | None = None) -> None:
    # The caller verified this exact body and its current playback links.
    # Copy both under the same write lock before either can be replaced.
    # Historical links protect media but never authorize a playback request.
    from . import versions

    schema = db.execute("PRAGMA user_version").fetchone()[0]
    if schema < 9:
        raise catalog.CatalogError("Upgrade story storage before editing")
    if revision == 0:
        return
    now = versions.now() if timestamp is None else timestamp
    if schema >= 18:
        versions.prune(db, project, now)
    saved = db.execute(
        "INSERT INTO story_versions (project_id, revision, body, superseded_at) "
        "SELECT project_id, revision, body, ? FROM story_documents WHERE project_id=? AND revision=?",
        (now, project, revision),
    )
    if saved.rowcount != 1:
        raise catalog.CatalogError("Missing story revision")
    db.execute(
        "INSERT INTO version_audio (project_id, revision, media_id) "
        "SELECT project_id, ?, media_id FROM project_audio WHERE project_id=?", (revision, project),
    )


def tracks(db: sqlite3.Connection, project: str) -> list[dict]:
    """Caller has already checked readTimeline."""
    saved = _saved(db, project)
    return saved[0]["project"]["tracks"] if saved else _legacy_tracks(db, project)


def rename_track(db: sqlite3.Connection, project: str, fields: dict[str, str]) -> None:
    """The existing track panel and full-document updates must agree on the next ETag."""
    if fields.keys() != {"trackId", "previousName", "name"}:
        raise ValueError("invalid rename")
    track_id = fields["trackId"]
    name = fields["name"].strip()
    saved = _saved(db, project)
    current = saved[0]["project"]["tracks"] if saved else _legacy_tracks(db, project)
    target = next((track for track in current if track["id"] == track_id), None)
    if target is None or not 1 <= len(name) <= 80 or "\x00" in name:
        raise ValueError("invalid track")
    if target["name"] != fields["previousName"]:
        raise roles.ConflictError("track name changed")
    if target["name"] == name:
        return
    if saved:
        target["name"] = name
        _rename_snapshot(db, project, *saved)
    else:
        db.execute(
            "INSERT INTO track_names (project_id, track_id, name) VALUES (?, ?, ?) "
            "ON CONFLICT (project_id, track_id) DO UPDATE SET name = excluded.name",
            (project, track_id, name),
        )
        records.touch_project(db, project)


def _snapshot(document: dict, revision: int) -> tuple[bytes, str]:
    # Title-only projects have no document revision yet. Their existing
    # track names can change before the first full save.
    raw = story_format.encode(document)
    return raw, _etag(raw, revision)


def _etag(raw: bytes, revision: int) -> str:
    return f'"{revision}-{hashlib.sha256(raw).hexdigest()}"'


def _current(db: sqlite3.Connection, project: str) -> tuple[dict, int]:
    saved = _saved(db, project)
    if saved:
        return saved
    title = db.execute("SELECT title FROM projects WHERE id=?", (project,)).fetchone()[0]
    return {"schemaVersion": 1, "project": {
        "id": project, "name": title, "tracks": _legacy_tracks(db, project), "clips": [],
    }}, 0


def title(value: str) -> str:
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 160 or "\x00" in value:
        raise ValueError("invalid title")
    return value.strip()


def _rename_snapshot(db: sqlite3.Connection, project: str, document: dict, revision: int) -> str:
    # A label change cannot attach a recording. Keep the checked links intact
    # even if the owner is still repairing a missing file.
    raw, tag = _snapshot(document, revision + 1 if revision else 0)
    if revision:
        _retain(db, project, revision)
        db.execute("UPDATE story_documents SET body=?, revision=revision+1 WHERE project_id=?", (raw, project))
    records.touch_project(db, project)
    return tag


def rename_title(
    db: sqlite3.Connection, actor: str, project: str, fields: dict[str, str], *, match: list[str] | None = None,
) -> str:
    if roles.require(db, actor, project, "readTimeline") != "owner":
        raise PermissionError("Only the owner can rename a project")
    if fields.keys() != {"title", "previousTitle", "revision"} or not re.fullmatch(
        r"0|[1-9][0-9]{0,18}", fields["revision"],
    ):
        raise ValueError("invalid title change")
    name = title(fields["title"])
    document, revision = _current(db, project)
    data = document["project"]
    # A title-only project's track labels can change at revision zero. An
    # open editor must never adopt a fresh ETag for a timeline it hasn't seen.
    parent = _snapshot(document, revision)[1]
    if match and match != [parent]:
        raise StaleRevision
    if fields["previousTitle"] != data["name"] or fields["revision"] != str(revision):
        raise roles.ConflictError("project changed")
    if data["name"] == name:
        return parent
    data["name"] = name
    db.execute("UPDATE projects SET title=? WHERE id=?", (name, project))
    tag = _rename_snapshot(db, project, document, revision)
    if revision and db.execute("PRAGMA user_version").fetchone()[0] >= 16:
        # Reserve a non-UUID receipt ID for this server operation. Storing
        # only the digest lets the title expire with its version.
        db.execute(
            "INSERT INTO timeline_edits (project_id, actor_id, edit_id, intent, parent_etag, revision) "
            "VALUES (?,?,?,?,?,?)", (project, actor, f"title:{revision + 1}", tag.encode(), parent, revision + 1),
        )
    return tag


def open_story(db: sqlite3.Connection, actor: str, project: str) -> tuple[bytes, str]:
    roles.require(db, actor, project, "readTimeline")
    return _snapshot(*_current(db, project))


def changed_story(db: sqlite3.Connection, project: str, since: str) -> tuple[bytes, str] | None:
    """Caller already checked readTimeline in this snapshot."""
    match = re.fullmatch(r'"(0|[1-9][0-9]*)-[0-9a-f]{64}"', since)
    if not match:
        raise ValueError("Invalid project cursor")
    if len(match[1]) > 19 or int(match[1]) > 2**63 - 1:
        raise StaleRevision
    previous = int(match[1])
    if previous:
        # A restored catalog can reuse a revision with different bytes.
        # Verify the digest without decoding a large unchanged timeline.
        row = db.execute(
            "SELECT body FROM story_documents WHERE project_id=? AND revision=?", (project, previous),
        ).fetchone()
        if row and _etag(row[0], previous) == since:
            return None

    document, revision = _current(db, project)
    raw, tag = _snapshot(document, revision)
    if tag == since:
        return None
    # Only a title-only project can change without advancing the revision.
    if previous and previous >= revision:
        raise StaleRevision
    return raw, tag


def _create_project(db: sqlite3.Connection, actor: str, data: dict) -> str:
    try:
        return records.create_project(db, actor, data["name"], project_id=data["id"])
    except sqlite3.IntegrityError as exc:
        raise roles.ConflictError("Project already exists") from exc


def copy_project(
    db: sqlite3.Connection, actor: str, project: str, fields: dict, match: list[str],
) -> tuple[bytes, str]:
    """Create a private first revision from the exact committed source the caller opened."""
    if db.execute("PRAGMA user_version").fetchone()[0] < 11:
        raise catalog.CatalogError("Upgrade recording verification before copying")
    grants.require(db, actor, project, "copy")
    if not isinstance(fields, dict) or fields.keys() != {"id", "title"} or not records.valid_project_id(fields["id"]):
        raise ValueError("Invalid copy request")
    name = title(fields["title"])
    document, revision = _current(db, project)
    if match != [_snapshot(document, revision)[1]]:
        raise StaleRevision

    data = document["project"]
    data.update(id=fields["id"], name=name)
    raw, tag = _snapshot(document, 1)
    target = _create_project(db, actor, data)
    # A placed take may belong to somebody else. Check the source's current
    # links and protected bytes before attaching it independently to the copy.
    media = story_audio.resolve(db, actor, project, data["clips"], attach=True)
    db.executemany("INSERT INTO project_audio (project_id, media_id) VALUES (?,?)",
                   ((target, media_id) for media_id in media))
    db.execute("INSERT INTO story_documents (project_id, revision, body) VALUES (?,1,?)", (target, raw))
    return raw, tag


def _take_end(start: float, duration: float) -> float:
    # Use playback precision. At very large positions a positive duration
    # can round away, making consecutive takes occupy the same instant.
    end = float(start) + float(duration)
    if not math.isfinite(end) or end <= float(start):
        raise ValueError("Invalid recording end")
    return end


def _take_clip(data: dict, take: sqlite3.Row, source: str, clip_id: str) -> dict:
    clips = data["clips"]
    kind = take["kind"]
    track_type = "voice" if kind == "speech" else kind
    track = next((t["id"] for t in data["tracks"] if t["type"] == track_type), None)
    if track is None:
        raise ValueError("No matching track")
    start = max((_take_end(c["start"], c["duration"]) for c in clips if c["trackId"] == track), default=0)
    _take_end(start, take["duration"])
    label = take["prompt"]
    if label is None:
        label = {"speech": "Dialogue", "music": "Music", "sfx": "Sound effects"}[kind]
    return {
        "id": clip_id, "trackId": track, "audioId": source, "label": label, "start": start, "offset": 0,
        "duration": take["duration"], "sourceDuration": take["duration"], "gain": 1, "fadeIn": 0, "fadeOut": 0,
    }


def _check_appends(
    db: sqlite3.Connection, data: dict, revision: int, parent: str, receipt: str | None,
) -> None:
    # Undo one recorded append at a time in memory. Every intermediate
    # document must be exactly the previous snapshot, including clip order,
    # intentional overlaps and all labels. Never rebase over a move or a PUT.
    project = data["id"]
    base = _revision(parent)
    clips = data["clips"].copy()
    prior = {**data, "clips": clips}
    if not 0 <= revision - base <= len(clips):
        raise StaleRevision
    if db.execute(
        "SELECT 1 FROM timeline_edits WHERE project_id=? AND revision>? AND revision<=? LIMIT 1",
        (project, base, revision),
    ).fetchone():
        raise StaleRevision

    # Any successful placement has already pinned every recording. A missing
    # pin, even for a pre-existing clip, must never be replaced on rebase.
    if base < revision and db.execute(
        "SELECT 1 FROM project_audio a LEFT JOIN recording_hashes h ON h.media_id=a.media_id "
        "WHERE a.project_id=? AND h.media_id IS NULL LIMIT 1", (project,),
    ).fetchone():
        raise StaleRevision

    for previous in range(revision - 1, base - 1, -1):
        clip = clips.pop()
        source = clip["audioId"]
        take = takes.placed(db, project, clip, base)
        if take is None or any(c["audioId"] == source for c in clips):
            raise StaleRevision
        if _take_clip(prior, take, source, clip["id"]) != clip:
            raise StaleRevision
        if previous:
            row = db.execute(
                "SELECT body FROM story_versions WHERE project_id=? AND revision=?", (project, previous),
            ).fetchone()
            if not row or row[0] != story_format.encode({"schemaVersion": 1, "project": prior}):
                raise StaleRevision
            links = db.execute(
                "SELECT m.kind, m.source_id FROM version_audio v LEFT JOIN media m ON m.id=v.media_id "
                "WHERE v.project_id=? AND v.revision=?", (project, previous),
            )
            if {tuple(row) for row in links} != {("audio", c["audioId"]) for c in clips}:
                raise StaleRevision
        elif clips or prior["tracks"] != _legacy_tracks(db, project):
            # Revision zero is title-only and has no retained body.
            raise StaleRevision
    if receipt and any(c["id"] == receipt for c in clips):
        raise StaleRevision
    if _snapshot({"schemaVersion": 1, "project": prior}, base)[1] != parent:
        raise StaleRevision


def place_take(
    db: sqlite3.Connection, actor: str, project: str, source: str, match: list[str], *, append: bool = False,
) -> tuple[bytes, str, str]:
    """Commit the shared clip, recording pin and one-use receipt in the same transaction."""
    if db.execute("PRAGMA user_version").fetchone()[0] < (16 if append else 14):
        raise catalog.CatalogError("Upgrade placement storage first")
    take = takes.placement(db, actor, project, source)
    if len(match) != 1 or not re.fullmatch(r'"(?:0|[1-9][0-9]*)-[0-9a-f]{64}"', match[0]):
        raise StaleRevision
    document, revision = _current(db, project)
    data = document["project"]
    clips = data["clips"]
    receipt = take["clip_id"]
    if receipt is not None and not any(c["id"] == receipt and c["audioId"] == source for c in clips):
        raise roles.ConflictError("Placed clip removed")
    if append:
        try:
            _check_appends(db, data, revision, match[0], receipt)
        except ValueError as exc:
            raise StaleRevision from exc
    raw, current_tag = _snapshot(document, revision)
    if receipt is not None:
        # The first reply may have been lost. Return the latest document
        # without duplicating the take or reviving a deleted clip.
        if append:
            story_audio.resolve(db, actor, project, clips)
        return raw, current_tag, receipt
    if not append and match[0] != current_tag:
        raise StaleRevision
    clip_id = uuid4().hex
    clips.append(_take_clip(data, take, source, clip_id))
    result = save(db, actor, document, project, current_tag)
    # The save verified the actual bytes. Use its pin to check the job's
    # declared type without reading the entire file a second time.
    pin = db.execute("SELECT suffix FROM recording_hashes WHERE media_id=?", (take["id"],)).fetchone()
    if pin is None or (pin[0], take["mime"]) not in ((".wav", "audio/wav"), (".mp3", "audio/mpeg")):
        raise ValueError("Recording type changed")
    db.execute(
        "INSERT INTO take_placements (media_id, clip_id) VALUES (?, ?) "
        "ON CONFLICT(media_id) DO UPDATE SET clip_id=excluded.clip_id", (take["id"], clip_id),
    )
    return *result, clip_id


def _revision(tag: str) -> int:
    if not isinstance(tag, str):
        raise StaleRevision
    match = re.fullmatch(r'"(0|[1-9][0-9]{0,15})-[0-9a-f]{64}"', tag)
    if not match:
        raise StaleRevision
    return int(match[1])


def _intent(edit: dict) -> bytes:
    return json.dumps(edit, sort_keys=True, separators=(",", ":")).encode()


def _clip(document: dict, edit: dict) -> dict:
    clip = next((c for c in document["project"]["clips"] if c["id"] == edit["clipId"]), None)
    if clip is None:
        raise StaleRevision
    return clip


def _apply(document: dict, edit: dict) -> None:
    if not timeline_edits.apply(_clip(document, edit), edit):
        raise StaleRevision


def _has_title_change(db: sqlite3.Connection, project: str, start: int, end: int) -> bool:
    return start < end and db.execute(
        "SELECT 1 FROM timeline_edits WHERE project_id=? AND revision>? AND revision<=? "
        "AND edit_id='title:' || revision LIMIT 1", (project, start, end),
    ).fetchone() is not None


def crossed_title(
    db: sqlite3.Connection, project: str, parent: str, tag: str, *, unverified_after: int | None = None,
) -> bool:
    """Only advertise a rename after _check_merge has verified the entire interval."""
    start, end = _revision(parent), _revision(tag)
    # A duplicate without a recovery request need not prove later edits.
    if unverified_after is not None and end > unverified_after:
        return False
    return _has_title_change(db, project, start, end)


def _history_parents(
    db: sqlite3.Connection, project: str, base: int, revision: int,
) -> tuple[int, dict[int, tuple[str, int]]]:
    # A merged write and its later recovery must depend on the same
    # history, including every intervening author's queued gestures.
    parents = {}
    with closing(db.execute(
        "SELECT revision, actor_id, edit_id, parent_etag, intent FROM timeline_edits "
        "WHERE project_id=? AND revision<=? ORDER BY revision DESC", (project, revision),
    )) as rows:
        for row in rows:
            if row["revision"] <= base:
                break
            # An owner rename can never acknowledge this device's queue.
            if row["edit_id"] == f"title:{row['revision']}":
                continue
            origin = _revision(row["parent_etag"])
            parents[row["revision"]] = (row["actor_id"], origin)
            base = min(base, timeline_edits.decode(row["intent"], project)["baseRevision"])
    return base, parents


def _acknowledged(parents: dict[int, tuple[str, int]], actor: str, base: int, submitted: int) -> set[int]:
    # A merged reply jumps from the submitted parent to its commit. Changes
    # in between were not in this device's queue, even under the same login.
    own = set()
    step = submitted
    while step > base:
        if step not in parents:
            raise StaleRevision
        author, origin = parents[step]
        if not 1 <= origin < step:
            raise StaleRevision
        if author == actor:
            own.add(step)
        step = origin
    if base < submitted and not own:
        raise StaleRevision
    return own


def _verify_links(db: sqlite3.Connection, project: str, revision: int, clips: list[dict]) -> None:
    links = db.execute(
        "SELECT m.kind, m.source_id FROM version_audio v LEFT JOIN media m ON m.id=v.media_id "
        "WHERE v.project_id=? AND v.revision=?", (project, revision),
    )
    if {tuple(link) for link in links} != {("audio", c["audioId"]) for c in clips}:
        raise StaleRevision


def _replay_title(
    db: sqlite3.Connection, project: str, row: sqlite3.Row, history: dict, current: bytes, revision: int,
) -> bytes:
    step = row["revision"]
    if row["actor_id"] != row["owner_id"] or row["parent_etag"] != _etag(row["body"], step - 1):
        raise StaleRevision
    if step < revision:
        saved = db.execute(
            "SELECT body FROM story_versions WHERE project_id=? AND revision=?", (project, step),
        ).fetchone()
        if not saved:
            raise StaleRevision
        current = saved[0]
    # Both digests must match, and replacing just the name must reproduce
    # every byte. Neither a full save nor an unrecorded gap is a rename.
    name = story_format.decode(current)["project"]["name"]
    if name == history["project"]["name"] or name != title(name):
        raise StaleRevision
    history["project"]["name"] = name
    if story_format.encode(history) != current or row["intent"] != _etag(current, step).encode():
        raise StaleRevision
    return current


def _verify_receipt(
    row: sqlite3.Row, prior: dict, origin: int,
    parents: dict[int, tuple[str, int]], checked: dict[int, dict],
) -> None:
    # A valid digest alone cannot justify an earlier parent if a conflicting
    # edit was made and then reversed between that parent and the commit.
    start = prior["baseRevision"]
    own = _acknowledged(parents, row["actor_id"], start, origin)
    for step in range(start + 1, row["revision"]):
        # The contiguous replay has already checked every rename. Only
        # timeline gestures participate in the dependency comparison.
        if step not in parents:
            continue
        if step not in checked or (step not in own and not timeline_edits.independent(prior, checked[step])):
            raise StaleRevision
    checked[row["revision"]] = prior


def _returned_timing(local: dict, latest: dict, changes: list[tuple[int, dict]], move: bool) -> str:
    # Equal endpoints alone don't prove a reset. Replay the verified peer
    # gestures on this queue's placement and require both legs of the trip.
    # Only a pure move can disregard an independent right cut.
    original = timeline_edits.placement(local)
    departed = returned = False
    for _, prior in changes:
        if not timeline_edits.apply(local, prior):
            raise StaleRevision
        point = timeline_edits.placement(local)
        away = point["start"] != original["start"] if move else point != original
        if away:
            departed = True
        elif departed:
            returned = True
    if not returned or timeline_edits.placement(local) != timeline_edits.placement(latest):
        raise StaleRevision
    return "move-return" if move else "timing-return"


def _compare_pending(
    edit: dict, local: dict, latest: dict, submitted: int, parents: dict[int, tuple[str, int]],
    own: set[int], checked: dict[int, dict],
) -> str:
    """Compare a queued gesture with the current clip, without authorizing a write."""
    base = edit["baseRevision"]
    kind = edit["kind"]
    if kind in timeline_edits.SETTINGS:
        # A merged acknowledgement may include another device's control
        # change. Only confirmed local gestures establish our starting value.
        disputed = departed = returned = False
        for rev, prior in checked.items():
            if rev <= base or prior["clipId"] != edit["clipId"]:
                continue
            field = prior["kind"]
            if rev in own and field in timeline_edits.SETTINGS:
                # Another control may have been explicitly resolved against
                # a newer peer value. Its verified result still applies, but
                # its starting value need not match this queue's snapshot.
                if field == kind:
                    if local[field] != prior["before"]:
                        raise StaleRevision
                    disputed = departed = returned = False
                local[field] = prior["after"]
            elif field == kind:
                disputed = True
                # Equal endpoints can conceal a peer's explicit reset. Require
                # both legs after the last acknowledged change on this control.
                if prior["before"] == edit["before"]:
                    departed = True
                if departed and prior["after"] == edit["before"]:
                    returned = True
        if not disputed or not timeline_edits.apply(local, edit):
            raise StaleRevision
        # A proposed fade must fit both the local and the latest fade pair.
        proposed = {**latest, kind: edit["after"]}
        if not all(math.isfinite(c["fadeIn"] + c["fadeOut"]) for c in (local, proposed)):
            raise StaleRevision
        if float(latest[kind]) == edit["before"]:
            if not returned:
                raise StaleRevision
            return "setting-return"
        return "setting"

    if kind not in timeline_edits.TIMING:
        raise StaleRevision
    # A move can start before a gain reply and a trim just after it.
    # Earlier gestures may predate the trim, but their verified parent
    # chain must reach its exact base. A merged reply can skip that base.
    step = submitted
    while step > base:
        if step not in own or checked[step]["baseRevision"] > base:
            raise StaleRevision
        step = parents[step][1]
    if step != base:
        raise StaleRevision

    changes = []
    for rev, prior in checked.items():
        if rev <= base or prior["clipId"] != edit["clipId"] or prior["kind"] not in timeline_edits.TIMING:
            continue
        if rev in own:
            # Rebuild the entire acknowledged placement. A left cut also
            # changes the duration a later right cut starts from.
            if not timeline_edits.apply(local, prior):
                raise StaleRevision
        else:
            changes.append((rev, prior))
    disputes = [rev for rev, prior in changes if not timeline_edits.independent(edit, prior)]
    if not disputes or not timeline_edits.apply(local.copy(), edit):
        raise StaleRevision
    move = kind == "move" and all(prior["kind"] in ("move", "trimEnd") for _, prior in changes)
    same = timeline_edits.placement(local) == timeline_edits.placement(latest)
    if same or (move and local["start"] == latest["start"]):
        return _returned_timing(local, latest, changes, move)
    if kind not in ("trimStart", "trimEnd") or min(disputes) >= submitted:
        raise StaleRevision
    # Only one opposing cut identifies a pair of independent edges. A
    # second cut or a disputed handle requires an explicit timing choice.
    if len(changes) == 1 and {changes[0][1]["kind"], kind} == {"trimStart", "trimEnd"}:
        return "edges"
    return "timing"


def _check_merge(
    db: sqlite3.Connection, actor: str, project: str, edit: dict, parent: str, current: bytes, revision: int,
    *, merge_titles: bool, recover: int | None = None, compare: bool = False,
) -> tuple[str | None, int]:
    """Return the recovery tag and the earliest snapshot needed to verify the merge."""
    # Inspect every step, including changes that were later undone. Comparing
    # only the endpoints would permit an old move to overwrite competing work.
    base, submitted = edit["baseRevision"], _revision(parent)
    checked = {}
    proof = None
    original = None
    queued_move = None
    local = None
    # The final timing choice can itself race another cut. Recheck its
    # proof before presenting a fresh choice or applying a stale one.
    reviewing = recover is not None or compare
    renamed = _has_title_change(db, project, base, revision)
    # A cached editor checks the old name when acknowledging a merged
    # reply. Never commit a gesture it would report as unsaved.
    if renamed and not merge_titles:
        raise StaleRevision
    # Prove the same receipts before crossing a rename as on a lost
    # reply. Otherwise a damaged intervening link can strand the retry.
    verify_receipts = reviewing or edit["kind"] == "timing" or renamed
    disputed = False
    changes = []
    last_timing = {}
    try:
        previous, parents = _history_parents(db, project, base, revision)
        own = _acknowledged(parents, actor, base, submitted)
    except ValueError as exc:
        raise StaleRevision from exc
    required_from = previous
    rows = db.execute(
        "SELECT e.actor_id, e.edit_id, e.intent, e.parent_etag, e.revision, v.body, p.owner_id "
        "FROM timeline_edits e JOIN story_versions v ON v.project_id=e.project_id AND v.revision=e.revision-1 "
        "JOIN accounts a ON a.id=e.actor_id JOIN projects p ON p.id=e.project_id "
        "WHERE e.project_id=? AND e.revision>? AND e.revision<=? ORDER BY e.revision",
        (project, previous, revision),
    )
    expected = None
    try:
        for row in rows:
            if row["revision"] != previous + 1:
                raise StaleRevision
            if expected is None:
                history = story_format.decode(row["body"])
                expected = story_format.encode(history)
            if row["body"] != expected:
                raise StaleRevision
            # A matching snapshot digest cannot prove its recording links.
            # Check them before a merge or comparison can rely on this step.
            _verify_links(db, project, previous, history["project"]["clips"])
            # A queued move can follow a receipt that already includes
            # somebody else's move. Rebuild the local starting point from
            # the downloaded clip and only this queue's confirmed edits.
            if previous == base and submitted > base and edit["kind"] == "move" and not reviewing:
                queued_move = _clip(history, edit).copy()
            if compare and previous == base:
                local = _clip(history, edit).copy()
            if previous == submitted:
                if _etag(expected, previous) != parent:
                    raise StaleRevision
                # Check the submitted gesture on the exact clip it began
                # with. Comparing only the newest offset can disguise a cut.
                if edit["kind"] in timeline_edits.TIMING and queued_move is None and not compare:
                    clip = _clip(history, edit)
                    original = timeline_edits.placement(clip)
                    if not timeline_edits.apply(clip.copy(), edit):
                        raise StaleRevision

            if row["edit_id"] == f"title:{row['revision']}":
                expected = _replay_title(db, project, row, history, current, revision)
                previous += 1
                continue

            prior = timeline_edits.decode(row["intent"], project)
            if prior["editId"] != row["edit_id"] or _intent(prior) != row["intent"]:
                raise StaleRevision
            # A previously merged edit keeps its original submitted tag,
            # which can point further back than the immediately preceding body.
            origin = _revision(row["parent_etag"])
            if not 1 <= prior["baseRevision"] <= origin <= previous:
                raise StaleRevision
            if prior["kind"] == "timing" and (
                prior["baseRevision"] != origin or last_timing.get(prior["clipId"], 0) > origin
            ):
                raise StaleRevision
            if prior["kind"] in timeline_edits.TIMING:
                last_timing[prior["clipId"]] = row["revision"]
            source = expected
            if origin < previous:
                older = db.execute("SELECT body FROM story_versions WHERE project_id=? AND revision=?",
                                   (project, origin)).fetchone()
                if older is None:
                    raise StaleRevision
                source = older[0]
            if _etag(source, origin) != row["parent_etag"]:
                raise StaleRevision

            # Only our own confirmed prefix can contain ordered, dependent
            # gestures. Every concurrent edit must commute, even on our account.
            if verify_receipts:
                _verify_receipt(row, prior, origin, parents, checked)
            if not reviewing and row["revision"] in own:
                # Replaying a newer gain decision on the original placement
                # could reject a queued move even though no timing changed.
                if (queued_move is not None and prior["clipId"] == edit["clipId"]
                        and prior["kind"] in timeline_edits.TIMING and not timeline_edits.apply(queued_move, prior)):
                    raise StaleRevision
            elif not reviewing and row["revision"] > base:
                if ((original is not None or queued_move is not None) and prior["clipId"] == edit["clipId"]
                        and prior["kind"] in timeline_edits.TIMING):
                    changes.append(prior["kind"])
                    if not timeline_edits.independent(edit, prior):
                        disputed = True
                elif not timeline_edits.independent(edit, prior):
                    raise StaleRevision
            _apply(history, prior)
            expected = story_format.encode(history)
            previous += 1
            if previous == submitted and queued_move is not None:
                original = timeline_edits.placement(queued_move)
                if not timeline_edits.apply(queued_move, edit):
                    raise StaleRevision
            if previous == recover:
                if row["actor_id"] != actor or prior != edit or row["parent_etag"] != parent:
                    raise StaleRevision
                proof = _etag(expected, previous)
    except ValueError as exc:
        raise StaleRevision from exc
    finally:
        # An early conflict can leave unread rows holding a SQLite lock
        # until a retained exception traceback is collected.
        rows.close()
    if previous != revision or expected != current:
        raise StaleRevision
    if compare:
        if local is None:
            raise StaleRevision
        try:
            marker = _compare_pending(edit, local, _clip(history, edit), submitted, parents, own, checked)
        except ValueError as exc:
            raise StaleRevision from exc
        raise EditConflict(marker)
    if disputed:
        latest = timeline_edits.placement(_clip(history, edit))
        if latest == original:
            raise StaleRevision
        # A peer may have restored both source bounds after moving the
        # clip. The remaining disagreement is only about its position.
        same_bounds = latest["offset"] == original["offset"] and latest["duration"] == original["duration"]
        if edit["kind"] == "move" and (same_bounds or set(changes) <= {"move", "trimEnd"}):
            if latest["start"] == original["start"]:
                raise StaleRevision
            raise EditConflict("move")
        # Only a single opposite handle leaves two independently known
        # source edges. The client must still check that they don't cross.
        if len(changes) == 1 and {edit["kind"], changes[0]} == {"trimStart", "trimEnd"}:
            raise EditConflict("edges")
        raise EditConflict("timing")
    return proof, required_from


def committed_tag(
    db: sqlite3.Connection, actor: str, project: str, edit: dict, parent: str,
    current: bytes, tag: str, committed: int, *, merge_titles: bool = False,
) -> str | None:
    """Called after commit_edit authorizes this receipt, in the very same transaction."""
    revision = _revision(tag)
    if committed == revision:
        return None
    if not 1 <= edit["baseRevision"] <= _revision(parent) < committed < revision < 2**53:
        raise StaleRevision
    proof, _ = _check_merge(
        db, actor, project, edit, parent, current, revision, merge_titles=merge_titles, recover=committed,
    )
    if proof is None:
        raise StaleRevision
    return proof


def commit_edit(
    db: sqlite3.Connection, actor: str, project: str, fields: dict, match: list[str],
    *, merge: bool = False, merge_titles: bool = False,
) -> tuple[bytes, str, int]:
    """The gateway holds the catalog writer from session check through receipt."""
    roles.require(db, actor, project, "editTimeline")
    edit = timeline_edits.validate(fields, project)
    if len(match) != 1:
        raise StaleRevision
    submitted = _revision(match[0])
    if edit["kind"] == "timing" and (not merge or edit["baseRevision"] != submitted):
        raise StaleRevision
    key = (project, actor, edit["editId"])
    intent = _intent(edit)
    receipt = db.execute(
        "SELECT intent, parent_etag, revision FROM timeline_edits WHERE project_id=? AND actor_id=? AND edit_id=?",
        key,
    ).fetchone()
    document, revision = _current(db, project)
    if receipt:
        if receipt["intent"] != intent or receipt["parent_etag"] != match[0]:
            raise roles.ConflictError("Edit ID already used")
        # A reply can disappear after commit. Never reapply the gesture or
        # return an obsolete snapshot after another person has edited.
        if receipt["revision"] > revision:
            raise catalog.CatalogError("Missing committed revision")
        raw, tag = _snapshot(document, revision)
        # A lost reply to a merged edit can still be the head. Its
        # receipt alone cannot attest a rename that preceded the edit.
        if receipt["revision"] == revision and merge and crossed_title(db, project, match[0], tag):
            proof, _ = _check_merge(
                db, actor, project, edit, match[0], raw, revision, merge_titles=merge_titles, recover=revision,
            )
            if proof != tag:
                raise StaleRevision
        return raw, tag, receipt["revision"]

    base = edit["baseRevision"]
    current, current_tag = _snapshot(document, revision)
    if not 1 <= base <= submitted <= revision < 2**53 - 1:
        raise StaleRevision
    if (not merge or submitted == revision) and match[0] != current_tag:
        raise StaleRevision
    required_from = revision
    if base < revision:
        if merge:
            # A changed control needs a verified comparison. When endpoints
            # match, try the ordinary merge first so independent edits can save.
            kind = edit["kind"]
            changed = kind in timeline_edits.SETTINGS and float(_clip(document, edit)[kind]) != edit["before"]
            try:
                _, required_from = _check_merge(
                    db, actor, project, edit, match[0], current, revision, merge_titles=merge_titles, compare=changed,
                )
            except EditConflict:
                raise
            except StaleRevision:
                # A hidden reset or queued opposite trim needs the stronger
                # receipt proof. This path never authorizes a write.
                if not changed:
                    _check_merge(
                        db, actor, project, edit, match[0], current, revision, merge_titles=merge_titles, compare=True,
                    )
                raise
        elif db.execute(
            "SELECT COUNT(*) FROM timeline_edits WHERE project_id=? AND actor_id=? AND revision>? AND revision<=? "
            "AND edit_id NOT GLOB 'title:*'",
            (project, actor, base, revision),
        ).fetchone()[0] != revision - base:
            raise StaleRevision
    _apply(document, edit)
    raw, tag = save(db, actor, document, project, current_tag, from_editor=True)
    # Saving prunes expired snapshots in this transaction. Roll back if
    # that would strand a retry or the next gesture in the same queue.
    if required_from < revision and db.execute(
        "SELECT COUNT(*) FROM story_versions WHERE project_id=? AND revision>=? AND revision<?",
        (project, required_from, revision),
    ).fetchone()[0] != revision - required_from:
        raise StaleRevision
    db.execute(
        "INSERT INTO timeline_edits (project_id, actor_id, edit_id, intent, parent_etag, revision) "
        "VALUES (?,?,?,?,?,?)", (*key, intent, match[0], revision + 1),
    )
    return raw, tag, revision + 1


def save(
    db: sqlite3.Connection, actor: str, document: dict, project: str | None, expected: str | None,
    *, from_editor: bool = False,
) -> tuple[bytes, str]:
    """POST creates a private project. PUT requires the exact revision the caller opened."""
    story_format.validate(document)
    data = document["project"]
    if project is None:
        project = _create_project(db, actor, data)
        revision = 0
        changed = False  # Creation already recorded the time.
    else:
        role = roles.require(db, actor, project, "editTimeline")
        if data["id"] != project:
            raise ValueError("Project ID mismatch")
        current, revision = _current(db, project)
        changed = not revision or current != document
        if expected != _snapshot(current, revision)[1]:
            raise StaleRevision
        if role != "owner" and data["name"] != current["project"]["name"]:
            raise PermissionError("Only the owner can rename a project")
        if from_editor:
            added = {c["audioId"] for c in data["clips"]} - {c["audioId"] for c in current["project"]["clips"]}
            takes.require_placed(db, actor, project, added)

    # Resolve against the previous set of attachments. Never authorize a
    # source by first inserting the link that would grant access to it.
    media = story_audio.resolve(db, actor, project, data["clips"], attach=True)
    return _replace(db, document, revision, media, changed=changed)


def _replace(
    db: sqlite3.Connection, document: dict, revision: int, media: set[str], *,
    changed: bool, timestamp: int | None = None,
) -> tuple[bytes, str]:
    """Commit only links authorized by the caller for this exact document."""
    data = document["project"]
    project = data["id"]
    raw, etag = _snapshot(document, revision + 1)
    _retain(db, project, revision, timestamp)
    db.execute("UPDATE projects SET title=? WHERE id=?", (data["name"], project))
    db.execute("DELETE FROM project_audio WHERE project_id=?", (project,))
    db.executemany("INSERT INTO project_audio (project_id, media_id) VALUES (?,?)",
                   ((project, media_id) for media_id in media))
    db.execute(
        "INSERT INTO story_documents (project_id, revision, body) VALUES (?,?,?) "
        "ON CONFLICT (project_id) DO UPDATE SET revision=excluded.revision, body=excluded.body",
        (project, revision + 1, raw),
    )
    if changed:
        records.touch_project(db, project)
    return raw, etag
