"""Restoration is a fresh, guarded edit using only links from the selected retained version."""
from __future__ import annotations

import hashlib
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from uuid import uuid4

import pytest
from test_mix_approvals import SHA, WAV
from test_place_take import clip
from test_takes import studio as studio

from app import catalog, records, story_audio, story_documents, story_format, versions

PROJECT = "harbor"


def _unchanged(db):
    tables = ("memberships", "editor_grants", "private_takes", "generation_jobs", "take_placements",
              "drafts", "approved_mixes", "version_names", "media", "recording_hashes")
    return {name: [tuple(row) for row in db.execute(f"SELECT * FROM {name} ORDER BY rowid")] for name in tables}


@pytest.fixture
def past(studio):
    s = studio
    s.owner = s.people["owner"]
    editor = s.people["editor"]
    s.finish("private")
    (s.folder / "music.wav").write_bytes(s.audio)
    with catalog.connect(s.path) as db:
        _, tag = story_documents.open_story(db, editor, PROJECT)
        s.old, s.selected, _ = story_documents.place_take(db, editor, PROJECT, "voice", [tag])
        versions.set_name(db, PROJECT, 2, s.selected, "Premiere", None)
        records.register_media(db, s.owner, "audio", "music")
        doc = story_format.decode(s.old)
        doc["project"].update(name="Later", tracks=[{"id": "m", "name": "Music", "type": "music"}],
                              clips=[clip("music", "m", 2)])
        s.latest, s.expected = story_documents.save(db, s.owner, doc, PROJECT, s.selected)
        versions.set_name(db, PROJECT, 3, s.expected, "Second cast", None)
        db.execute("DELETE FROM memberships WHERE project_id=? AND account_id=?", (PROJECT, editor))
        db.execute("INSERT INTO memberships VALUES (?,?,'editor')", (PROJECT, s.people["other"]))
        db.execute("INSERT INTO editor_grants VALUES (?,?,'offline',?)", (PROJECT, s.people["other"], s.owner))
        db.execute("INSERT INTO drafts VALUES (?,?,'voice','d',1,'private draft','','',NULL)", (editor, PROJECT))
        db.execute("INSERT INTO approved_mixes VALUES (?,?,?,?,?,?)",
                   (PROJECT, s.owner, uuid4().hex, s.expected, SHA, WAV))
        s.before = _unchanged(db)
    with catalog.connect(s.path, read_only=True) as db:
        _, _, s.sources = versions.snapshot(db, PROJECT, 2)
    for attachment in s.sources.values():
        assert attachment.verify() == attachment.pin
    return s


def _restore(db, s):
    return versions.restore(db, s.owner, PROJECT, 2, s.selected, s.expected, s.sources)


def test_detached_take_restores_exactly_without_widening_put(past, monkeypatch):
    s = past
    with catalog.connect(s.path) as db:
        with pytest.raises(PermissionError):
            story_documents.save(db, s.owner, story_format.decode(s.old), PROJECT, s.expected, from_editor=True)
        db.execute("UPDATE project_activity SET updated_at=0 WHERE project_id=?", (PROJECT,))
        monkeypatch.setattr(story_audio.Attachment, "measure", lambda *_: pytest.fail("file read in writer"))
        restored = _restore(db, s)
    tag = '"4-' + hashlib.sha256(s.old).hexdigest() + '"'
    assert restored == (s.old, tag)
    with catalog.connect(s.path) as db:
        assert story_documents.open_story(db, s.people["viewer"], PROJECT) == restored
        assert story_documents.changed_story(db, PROJECT, s.expected) == restored
        assert _unchanged(db) == s.before
        assert db.execute("SELECT updated_at FROM project_activity WHERE project_id=?", (PROJECT,)).fetchone()[0]
        assert versions.snapshot(db, PROJECT, 4)[2] == s.sources
        current, latest, original, _ = versions.list_versions(db, PROJECT)["versions"]
        assert [current["name"], latest["name"], original["name"]] == [None, "Second cast", "Premiere"]
        later, expected, pins = versions.snapshot(db, PROJECT, 3)
        assert story_format.encode(later) == s.latest and expected == s.expected and set(pins) == {"music"}
        with pytest.raises(story_documents.StaleRevision):
            _restore(db, s)
        # A deliberate restore of an identical performance still makes a new edit.
        db.execute("UPDATE project_activity SET updated_at=0 WHERE project_id=?", (PROJECT,))
        raw, again = versions.restore(db, s.owner, PROJECT, 2, s.selected, tag, s.sources)
        assert raw == s.old and again.startswith('"5-')
        assert db.execute("SELECT updated_at FROM project_activity WHERE project_id=?", (PROJECT,)).fetchone()[0]


def test_actor_tags_and_selected_scope_are_rechecked(past):
    s = past
    with catalog.connect(s.path) as db:
        for actor in ("other", "editor", "listener"):
            with pytest.raises(PermissionError):
                versions.restore(db, s.people[actor], PROJECT, 2, s.selected, s.expected, s.sources)
        with pytest.raises(LookupError):
            versions.restore(db, s.owner, "elsewhere", 2, s.selected, s.expected, s.sources)
        with pytest.raises(story_documents.StaleRevision):
            versions.restore(db, s.owner, PROJECT, 2, '"2-' + "f" * 64 + '"', s.expected, s.sources)
        with pytest.raises(story_documents.StaleRevision):
            versions.restore(db, s.owner, PROJECT, 2, s.selected, '"3-' + "a" * 64 + '"', s.sources)
        _, current, sources = versions.snapshot(db, PROJECT, 3)
        with pytest.raises(story_documents.StaleRevision):
            versions.restore(db, s.owner, PROJECT, 3, current, current, sources)
        assert story_documents.open_story(db, s.owner, PROJECT) == (s.latest, s.expected)
    catalog.migrate(s.path, 17)
    with catalog.connect(s.path) as db, pytest.raises(catalog.CatalogError):
        _restore(db, s)


def test_changed_pin_links_and_unpinned_legacy_fail_closed(past):
    s = past
    source = s.sources["voice"]
    with catalog.connect(s.path) as db:
        for invalid in ({}, {**s.sources, "private": source},
                        {"voice": story_audio.Attachment("voice", 2, source.pin)}):
            with pytest.raises(story_documents.StaleRevision):
                versions.restore(db, s.owner, PROJECT, 2, s.selected, s.expected, invalid)
        db.execute("UPDATE recording_hashes SET sha256=?", ("0" * 64,))
        with pytest.raises(story_documents.StaleRevision):
            _restore(db, s)
        db.execute("DELETE FROM recording_hashes")
        _, _, s.sources = versions.snapshot(db, PROJECT, 2)
        with pytest.raises(catalog.CatalogError):
            _restore(db, s)
        db.execute("DELETE FROM version_audio")
        with pytest.raises(catalog.CatalogError):
            _restore(db, s)
        assert story_documents.open_story(db, s.owner, PROJECT) == (s.latest, s.expected)


def test_automatic_target_expires_while_checking_sources(past, monkeypatch):
    s = past
    with catalog.connect(s.path) as db:
        versions.set_name(db, PROJECT, 2, s.selected, None, "Premiere")
        stamp = db.execute("SELECT superseded_at FROM story_versions WHERE revision=2").fetchone()[0]
    monkeypatch.setattr(versions, "time", SimpleNamespace(time=lambda: stamp + 30 * 86400))
    with catalog.connect(s.path) as db, pytest.raises(LookupError):
        _restore(db, s)
    with catalog.connect(s.path) as db:
        assert story_documents.open_story(db, s.owner, PROJECT) == (s.latest, s.expected)


def test_two_owner_tabs_commit_only_once(past):
    s = past
    gate = Barrier(2)

    def attempt(_):
        gate.wait(timeout=5)
        try:
            with catalog.connect(s.path) as db:
                return _restore(db, s)
        except story_documents.StaleRevision:
            return None

    with ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(attempt, range(2)))
    assert replies.count(None) == 1
    with catalog.connect(s.path) as db:
        restored = story_documents.open_story(db, s.owner, PROJECT)
        assert restored in replies and restored[1].startswith('"4-')
        assert _unchanged(db) == s.before


def test_interrupted_write_rolls_back_body_links_and_names(past):
    s = past
    with pytest.raises(sqlite3.DatabaseError), catalog.connect(s.path) as db:
        db.execute("CREATE TEMP TRIGGER interrupt BEFORE UPDATE ON story_documents "
                   "BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
        _restore(db, s)
    with catalog.connect(s.path) as db:
        assert _unchanged(db) == s.before
        assert story_documents.open_story(db, s.owner, PROJECT) == (s.latest, s.expected)
        assert db.execute("SELECT count(*) FROM story_versions").fetchone()[0] == 2
        assert db.execute("SELECT count(*) FROM version_audio").fetchone()[0] == 1
        assert _restore(db, s)[1].startswith('"4-')


def test_selected_and_retained_use_one_deadline(past, monkeypatch):
    s = past
    with catalog.connect(s.path) as db:
        versions.set_name(db, PROJECT, 2, s.selected, None, "Premiere")
        stamp = db.execute("SELECT superseded_at FROM story_versions WHERE revision=2").fetchone()[0]
        deadline = stamp + 30 * 86400
        ticks = iter([deadline - 1, deadline])
        monkeypatch.setattr(versions, "time", SimpleNamespace(time=lambda: next(ticks)))
        assert _restore(db, s)[0] == s.old
        assert db.execute("SELECT superseded_at FROM story_versions WHERE revision=3").fetchone()[0] == deadline - 1
        assert db.execute("SELECT body FROM story_versions WHERE revision=2").fetchone()[0] == s.old


@pytest.mark.parametrize("invalid", ["damaged", 2**53 - 1])
def test_invalid_head_cannot_allocate_a_new_revision(past, invalid):
    s = past
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM version_names WHERE revision=3")
        db.execute("UPDATE story_documents SET revision=? WHERE project_id=?", (invalid, PROJECT))
        with pytest.raises(catalog.CatalogError):
            _restore(db, s)
