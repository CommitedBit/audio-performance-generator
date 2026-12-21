"""A private copy owns its current snapshot and recording links, not the source's permissions."""
from __future__ import annotations

import copy
import hashlib
import io
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from uuid import uuid4

import pytest
from helpers import make_wav

from app import catalog, drafts, grants, records, roles, storage, story_audio, story_documents, story_format

SOURCE = "scene-a"
TARGET = "independent"
FIELDS = {"id": TARGET, "title": "  A new scene  "}


@pytest.fixture
def scene(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        owner = records.create_account(db, "owner")
        editor = records.create_account(db, "editor")
        db.execute("INSERT INTO credentials VALUES (?, 'editor', ?, ?, 0)", (editor, b"", b""))
        guest = records.create_account(db, "guest", kind="guest")
        viewer = records.create_account(db, "viewer")
        listener = records.create_account(db, "listener")
        other = records.create_account(db, "other")
        records.create_project(db, owner, "Original", project_id=SOURCE)
        records.create_project(db, owner, "Blank", project_id="blank")
        for uid, role in ((guest, "editor"), (editor, "editor"), (viewer, "viewer"), (listener, "listener")):
            db.execute("INSERT INTO memberships VALUES (?,?,?)", (SOURCE, uid, role))
        for permission in ("approveMix", "copy"):
            grants.change(db, owner, SOURCE, account_id=editor, permission=permission, enabled=True)
        sample = records.register_media(db, other, "voice", "sample")
        grants.change(db, other, SOURCE, account_id=editor, permission="voice", voice_id=sample, enabled=True)
        for uid in (editor, owner):
            drafts.command(db, uid, SOURCE, "voice", {
                "id": None, "revision": 0, "text": "Unfinished", "requestId": str(uuid4()),
                "settings": {"model": "model", "voice": "sample", "seconds": None},
            })
        sources = {}
        for key in ("history", "unplaced", "voice", "music"):
            source = storage.save_audio(make_wav(channels=2 if key == "music" else 1))
            sources[key] = source
            mid = records.register_media(db, owner, "audio", source)
            if key != "music":
                db.execute("INSERT INTO private_takes VALUES (?,?)", (mid, SOURCE))
        clip = {
            "id": "one", "trackId": "speech", "audioId": sources["history"], "label": "Dialogue 🦊\n" * 80,
            "start": 0.25, "duration": 0.625, "offset": 0.125, "sourceDuration": 1,
            "gain": 0.375, "fadeIn": 0.25, "fadeOut": 0.375,
        }
        doc = {"schemaVersion": 1, "project": {
            "id": SOURCE, "name": "Original", "clips": [clip],
            "tracks": [{"id": "score", "type": "music", "name": "Overture"},
                       {"id": "speech", "type": "voice", "name": "Narrator"}],
        }}
        _, initial = story_documents.open_story(db, owner, SOURCE)
        _, old = story_documents.save(db, owner, doc, SOURCE, initial)
        clip["audioId"] = sources["voice"]
        doc["project"]["clips"].extend([
            dict(clip, id="two", start=2),
            dict(clip, id="three", trackId="score", audioId=sources["music"], label="Score"),
        ])
        _, tag = story_documents.save(db, owner, doc, SOURCE, old)

    def duplicate(who=editor, fields=FIELDS, match=None, project=SOURCE):
        with catalog.connect(path) as db:
            return story_documents.copy_project(db, who, project, fields, [tag] if match is None else match)

    return SimpleNamespace(**locals())


def _state(path):
    with catalog.connect(path) as db:
        tables = db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()
        return {table: list(map(tuple, db.execute(f'SELECT * FROM "{table}" ORDER BY rowid'))) for (table,) in tables}


def test_authorized_copy_keeps_only_current_media_and_survives_revocation(scene):
    s = scene
    for key in ("history", "unplaced"):
        storage.audio_path(s.sources[key]).unlink()
    before = _state(s.path)
    raw, tag = s.duplicate()
    expected = copy.deepcopy(s.doc)
    expected["project"].update(id=TARGET, name="A new scene")
    assert raw == story_format.encode(expected)
    assert tag == f'"1-{hashlib.sha256(raw).hexdigest()}"'
    after = _state(s.path)
    for table, rows in before.items():
        extra = {"projects": 1, "story_documents": 1, "project_activity": 1, "project_audio": 2}.get(table, 0)
        assert after[table][:len(rows)] == rows and len(after[table]) == len(rows) + extra
    with catalog.connect(s.path) as db:
        assert roles.require(db, s.editor, TARGET, "manageMembers") == "owner"
        assert story_documents.open_story(db, s.editor, TARGET) == (raw, tag)
        assert drafts.command(db, s.editor, TARGET, "voice", None) == {"drafts": []}
        with pytest.raises(PermissionError):
            story_documents.open_story(db, s.owner, TARGET)
        with pytest.raises(PermissionError):
            grants.require(db, s.editor, TARGET, "voice", voice_id=s.sample)
        roles.change(db, s.owner, SOURCE, account_id=s.editor, previous_role="editor", role="remove")
        s.doc["project"]["clips"].clear()
        story_documents.save(db, s.owner, s.doc, SOURCE, s.tag)

    with catalog.connect(s.path) as db:
        with pytest.raises(PermissionError):
            story_documents.open_story(db, s.editor, SOURCE)
        for key in ("voice", "music"):
            source = s.sources[key]
            media = db.execute("SELECT id FROM media WHERE source_id=?", (source,)).fetchone()[0]
            output = io.BytesIO()
            story_audio.attachment(db, TARGET, source, media).verify(output)
            assert output.getvalue() == storage.audio_path(source).read_bytes()
        expected["project"]["clips"][0]["start"] = 3
        revised, new_tag = story_documents.save(db, s.editor, expected, TARGET, tag)
        assert new_tag.startswith('"2-') and revised == story_format.encode(expected)
        assert story_documents.open_story(db, s.owner, SOURCE)[0] == story_format.encode(s.doc)


def test_live_scope_and_account_status_are_required_before_media_access(scene, monkeypatch):
    s = scene
    with catalog.connect(s.path) as db:
        grants.change(db, s.owner, SOURCE, account_id=s.editor, permission="copy", enabled=False)
        db.execute("INSERT INTO memberships VALUES ('blank',?,'editor')", (s.editor,))
        grants.change(db, s.owner, "blank", account_id=s.editor, permission="copy", enabled=True)
        # A stale row cannot override the full-account restriction.
        db.execute("INSERT INTO editor_grants VALUES (?,?,'copy',?)", (SOURCE, s.guest, s.owner))

    def fail(*args, **kwargs):
        pytest.fail("access denied before touching recordings")

    monkeypatch.setattr(story_audio, "resolve", fail)
    for actor in (s.editor, s.guest, s.viewer, s.listener, s.other):
        with pytest.raises(PermissionError):
            s.duplicate(actor)
    with pytest.raises(PermissionError):
        s.duplicate(s.owner, project="unknown")


def test_title_only_source_requires_the_current_exact_snapshot(scene):
    s = scene
    with catalog.connect(s.path) as db:
        _, old = story_documents.open_story(db, s.owner, "blank")
        story_documents.rename_track(db, "blank", {
            "trackId": "track-voice", "previousName": "Voice", "name": "Narrator",
        })
        source, current = story_documents.open_story(db, s.owner, "blank")
        assert old != current and old.startswith('"0-') and current.startswith('"0-')
    for match in ([], ["*"], [old], [current, current], [current, old]):
        with pytest.raises(story_documents.StaleRevision):
            s.duplicate(s.owner, match=match, project="blank")
    raw, tag = s.duplicate(s.owner, match=[current], project="blank")
    expected = story_format.decode(source)
    expected["project"].update(id=TARGET, name="A new scene")
    assert story_format.encode(expected) == raw and tag.startswith('"1-')


def test_no_client_content_or_invalid_destination(scene):
    s = scene
    before = _state(s.path)
    for fields in ({}, {"id": TARGET}, {"title": "X"}, {**FIELDS, "clips": []},
                   *(dict(FIELDS, id=bad) for bad in ("", "../x", "x" * 65, None, False)),
                   *(dict(FIELDS, title=bad) for bad in (" ", "x\0y", "x" * 161, None, False))):
        with pytest.raises(ValueError):
            s.duplicate(fields=fields)
    with pytest.raises(story_documents.StaleRevision):
        s.duplicate(match=[s.old])
    for pid in (SOURCE, "blank"):
        with pytest.raises(roles.ConflictError):
            s.duplicate(fields=dict(FIELDS, id=pid))
    assert _state(s.path) == before


@pytest.mark.parametrize("fault", ["missing", "changed", "ambiguous", "link", "unlinked"])
def test_damaged_private_take_or_bad_links_leave_no_destination(scene, fault):
    s = scene
    path = storage.audio_path(s.sources["voice"])
    if fault == "missing":
        path.unlink()
    elif fault == "changed":
        data = path.read_bytes()
        path.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
    elif fault == "ambiguous":
        path.with_suffix(".mp3").write_bytes(b"other")
    elif fault == "link":
        path.symlink_to(path.rename(s.path.parent / "elsewhere"))
    else:
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM project_audio WHERE media_id IN (SELECT id FROM media WHERE source_id=?)",
                       (s.sources["voice"],))
    before = _state(s.path)
    with pytest.raises(catalog.CatalogError if fault == "unlinked" else ValueError):
        s.duplicate()
    assert _state(s.path) == before


def test_upgrade_and_interrupted_insert_do_not_partially_copy(scene):
    s = scene
    catalog.migrate(s.path, 10)
    with pytest.raises(catalog.CatalogError):
        s.duplicate()
    catalog.migrate(s.path)
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM recording_hashes")
    before = _state(s.path)
    with pytest.raises(sqlite3.DatabaseError), catalog.connect(s.path) as db:
        db.set_authorizer(lambda action, table, *_: sqlite3.SQLITE_DENY
                          if action == sqlite3.SQLITE_INSERT and table == "story_documents" else sqlite3.SQLITE_OK)
        story_documents.copy_project(db, s.editor, SOURCE, FIELDS, [s.tag])
    assert _state(s.path) == before
    s.duplicate()
    assert len(_state(s.path)["recording_hashes"]) == 2


def test_simultaneous_duplicate_and_lost_reply_retry_do_not_replace_a_copy(scene):
    s = scene

    def attempt(_):
        try:
            s.duplicate()
            return "created"
        except roles.ConflictError:
            return "exists"

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(attempt, range(2))) == ["created", "exists"]
    before = _state(s.path)
    with pytest.raises(roles.ConflictError):
        s.duplicate(fields=dict(FIELDS, title="Changed"))
    assert _state(s.path) == before
