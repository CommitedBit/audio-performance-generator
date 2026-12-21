"""Permanent deletion forgets the story, without making its takes personal recordings."""
from __future__ import annotations

import sqlite3
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest
from test_mix_approvals import SHA, WAV
from test_place_take import generate
from test_takes import studio as studio

from app import catalog, lifecycle, purge, records, roles, story_documents, story_format, versions


def test_owner_must_confirm_this_visit_to_trash(studio):
    owner = studio.people["owner"]
    with catalog.connect(studio.path) as db:
        with pytest.raises(lifecycle.Conflict):
            purge.delete(db, owner, "harbor", 0)
        for i, action in enumerate(("archive", "trash", "restore", "trash")):
            lifecycle.change(db, owner, "harbor", action, i)
        for value in (False, 4.0, -1, 2**53):
            with pytest.raises(ValueError):
                purge.delete(db, owner, "harbor", value)
        for role in ("other", "editor", "viewer", "listener"):
            with pytest.raises(PermissionError):
                purge.delete(db, studio.people[role], "harbor", 4)
        with pytest.raises(lifecycle.Conflict):
            purge.delete(db, owner, "harbor", 2)
        assert lifecycle.state(db, "harbor") == ("trash", 4)
        assert not records.deleted(db, "harbor")
        purge.delete(db, owner, "harbor", 4)
        with pytest.raises(PermissionError):
            purge.delete(db, owner, "harbor", 4)


def test_retired_id_cannot_be_reused_by_save_copy_or_title(studio, monkeypatch):
    s = studio
    owner = s.people["owner"]
    with catalog.connect(s.path) as db:
        raw, _ = story_documents.open_story(db, owner, "harbor")
        _, tag = story_documents.open_story(db, owner, "elsewhere")
        lifecycle.change(db, owner, "harbor", "trash", 0)
        purge.delete(db, owner, "harbor", 1)
        with pytest.raises(roles.ConflictError):
            story_documents.save(db, owner, story_format.decode(raw), None, None)
        with pytest.raises(roles.ConflictError):
            story_documents.copy_project(db, owner, "elsewhere", {"id": "harbor", "title": "New"}, [tag])
    monkeypatch.setattr(records, "uuid4", lambda: SimpleNamespace(hex="harbor"))
    for target in (19, 8, 1, 20):
        catalog.migrate(s.path, target)
        with catalog.connect(s.path) as db:
            assert records.deleted(db, "harbor")
            assert not records.deleted(db, "elsewhere")
            for project in ("harbor", None):
                with pytest.raises(sqlite3.IntegrityError):
                    records.create_project(db, s.people["other"], "Different story", project_id=project)
            table = catalog.installed_table(db, 20, "retired_takes")
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 1
            if target < 20:
                with pytest.raises(catalog.CatalogError):
                    purge.delete(db, owner, "elsewhere", 0)


def test_delete_only_project_scoped_data_and_keep_copy_and_files(studio):
    s = studio
    owner, editor = s.people["owner"], s.people["editor"]
    generate(s, "unplaced")
    generate(s, "other", project="elsewhere")
    files = {p: p.read_bytes() for p in s.folder.iterdir()}
    with catalog.connect(s.path) as db:
        personal = records.register_media(db, owner, "audio", "personal")
        legacy = records.register_media(db, owner, "audio", "legacy")
        db.execute("INSERT INTO private_takes VALUES (?, 'harbor')", (legacy,))
        _, tag = story_documents.open_story(db, editor, "harbor")
        _, tag, clip = story_documents.place_take(db, editor, "harbor", "voice", [tag])
        versions.set_name(db, "harbor", 2, tag, "First", None)
        copied = story_documents.copy_project(db, owner, "harbor", {"id": "spare", "title": "Independent"}, [tag])
        story_documents.commit_edit(db, editor, "harbor", {
            "editId": str(uuid4()), "baseRevision": 2, "clipId": clip, "projectId": "harbor",
            "kind": "move", "before": 0, "after": 1,
        }, [tag])
        db.execute("INSERT INTO invitations VALUES (?,?,'pending','harbor','editor',123)", (b"x", owner))
        db.execute("INSERT INTO editor_grants VALUES ('harbor',?,'offline',?)", (editor, owner))
        db.execute("INSERT INTO drafts VALUES (?,'harbor','voice','draft',1,'Words','','',NULL)", (editor,))
        db.execute("INSERT INTO draft_requests VALUES (1,?,'harbor','voice','draft',1,'request',?)", (editor, bytes(32)))
        db.execute("INSERT INTO approved_mixes VALUES ('harbor',?,?,?,?,?)", (owner, uuid4().hex, tag, SHA, WAV))
        db.execute("INSERT INTO past_placements SELECT id,2 FROM media WHERE source_id='voice'")
        db.execute("INSERT INTO media_relays SELECT ?, 'GET', 'scope',123,digest,'harbor' FROM sessions "
                   "WHERE account_id=?", (b"relay", owner))
        lifecycle.change(db, owner, "harbor", "trash", 0)
        db.execute("INSERT INTO mix_previews SELECT 'harbor',account_id,digest,?,?,?,?,NULL FROM sessions "
                   "WHERE account_id=?", (uuid4().hex, tag, SHA, WAV, owner))
        media = list(db.execute("SELECT * FROM media ORDER BY id"))
        pins = list(db.execute("SELECT * FROM recording_hashes"))
        before = int(time.time())
        purge.delete(db, owner, "harbor", 1)

    with catalog.connect(s.path) as db:
        row = db.execute("SELECT * FROM deleted_projects").fetchone()
        assert row.keys() == ["project_id", "deleted_at"]
        assert row[0] == "harbor" and before <= row[1] <= int(time.time())
        assert not db.execute("SELECT 1 FROM projects WHERE id='harbor'").fetchone()
        for table, in db.execute("SELECT name FROM sqlite_master WHERE type='table'"):
            if table != "deleted_projects" and any(r[1] == "project_id" for r in db.execute(f"PRAGMA table_info({table})")):
                assert not db.execute(f"SELECT 1 FROM {table} WHERE project_id='harbor'").fetchone(), table
        retired = {r[0] for r in db.execute("SELECT media_id FROM retired_takes")}
        assert personal not in retired
        assert retired == {m["id"] for m in media if m["source_id"] in ("voice", "unplaced", "legacy")}
        assert not db.execute("SELECT 1 FROM past_placements").fetchone()
        assert [r[0] for r in db.execute("SELECT source_id FROM media JOIN take_placements ON id=media_id")] == ["other"]
        assert list(db.execute("SELECT * FROM media ORDER BY id")) == media
        assert list(db.execute("SELECT * FROM recording_hashes")) == pins
        assert story_documents.open_story(db, owner, "spare") == copied
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    assert {p: p.read_bytes() for p in s.folder.iterdir()} == files


def test_failed_delete_rolls_back_every_marker_and_prompt(studio):
    owner = studio.people["owner"]
    generate(studio)
    with catalog.connect(studio.path) as db:
        lifecycle.change(db, owner, "harbor", "trash", 0)
        before = list(db.iterdump())
    with pytest.raises(sqlite3.IntegrityError, match="interrupted"), catalog.connect(studio.path) as db:
        db.execute("CREATE TEMP TRIGGER stop BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT,'interrupted'); END")
        purge.delete(db, owner, "harbor", 1)
    with catalog.connect(studio.path) as db:
        assert list(db.iterdump()) == before


@pytest.mark.parametrize("damage", ["missing", "different", "foreign"])
def test_ambiguous_take_ownership_stops_deletion_before_any_writes(studio, damage):
    owner = studio.people["owner"]
    generate(studio, "other", project="elsewhere")
    with catalog.connect(studio.path) as db:
        lifecycle.change(db, owner, "harbor", "trash", 0)
        if damage == "missing":
            db.execute("DELETE FROM private_takes WHERE project_id='harbor'")
        elif damage == "different":
            db.execute("UPDATE private_takes SET project_id='elsewhere' WHERE project_id='harbor'")
        else:
            db.execute("UPDATE private_takes SET project_id='harbor' WHERE project_id='elsewhere'")
        before = list(db.iterdump())
        with pytest.raises(catalog.CatalogError):
            purge.delete(db, owner, "harbor", 1)
        assert list(db.iterdump()) == before
