"""Retained versions protect a snapshot and its own recordings independently of the live story."""
from __future__ import annotations

import io
import sqlite3
import wave
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Barrier
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app import catalog, records, storage, story_documents, versions

MONTH = 30 * 86400


@pytest.fixture
def saved(tmp_path, monkeypatch):
    clock = SimpleNamespace(now=1_800_000_000)
    monkeypatch.setattr(versions, "time", SimpleNamespace(time=lambda: clock.now))
    path = tmp_path / "history.db"
    catalog.migrate(path)
    audio = io.BytesIO()
    with wave.open(audio, "wb") as out:
        out.setparams((1, 2, 16000, 0, "NONE", ""))
        out.writeframes(b"\x10\x00\xef\xff" * 8000)
    source = storage.save_audio(audio.getvalue())
    document = {"schemaVersion": 1, "project": {
        "id": "p", "name": "Harbor", "tracks": [{"id": "line", "type": "voice", "name": "Voice"}],
        "clips": [{"id": "c", "trackId": "line", "audioId": source, "label": "Hello", "gain": 1,
                   "start": 0, "offset": 0, "duration": 1, "sourceDuration": 1, "fadeIn": 0, "fadeOut": 0}],
    }}
    with catalog.connect(path) as db:
        actor = records.create_account(db, "Author")
        media = records.register_media(db, actor, "audio", source)
        _, tag = story_documents.save(db, actor, document, None, None)
    return SimpleNamespace(**locals())


def replace(db, s):
    empty = deepcopy(s.document)
    empty["project"]["clips"] = []
    return story_documents.save(db, s.actor, empty, "p", s.tag)[1]


def test_named_current_survives_rollback_replacement_and_expiry(saved):
    s = saved
    with catalog.connect(s.path) as db:
        versions.set_name(db, "p", 1, s.tag, "  Premiere 🎧 ", None)
        original = versions.snapshot(db, "p", 1)
    catalog.migrate(s.path, target=17)
    with catalog.connect(s.path) as db:
        second = replace(db, s)
    for target in (0, 17, 18):
        catalog.migrate(s.path, target=target)
    s.clock.now += 3 * MONTH
    with catalog.connect(s.path) as db:
        assert versions.list_versions(db, "p") == {"versions": [
            {"revision": 2, "version": second, "name": None, "supersededAt": None},
            {"revision": 1, "version": s.tag, "name": "Premiere 🎧", "supersededAt": s.clock.now - 3 * MONTH},
        ], "more": False}
        retained = versions.snapshot(db, "p", 1)
        assert retained == original
        assert not db.execute("SELECT * FROM project_audio").fetchall()
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("DELETE FROM media")
        versions.set_name(db, "p", 1, s.tag, None, "Premiere 🎧")
        assert not db.execute("SELECT * FROM version_audio").fetchall()
        assert not db.execute("SELECT * FROM story_versions").fetchall()
        assert db.execute("SELECT id FROM media").fetchone()[0] == s.media
    assert retained[2][s.source].verify() == original[2][s.source].pin
    assert storage.audio_path(s.source).read_bytes() == s.audio.getvalue()


def test_exact_expiration_and_legacy_placement(saved):
    s = saved
    with catalog.connect(s.path) as db:
        replace(db, s)
        db.execute("INSERT INTO generation_jobs VALUES ('j','p',?,?,'','speech','stub',?,"
                   "'done',0,0,1,?,?,1,16000,'audio/wav')", (s.actor, str(uuid4()), bytes(32), s.media, s.source))
        s.clock.now += MONTH - 1
        assert len(versions.list_versions(db, "p")["versions"]) == 2
        s.clock.now += 1
        with pytest.raises(LookupError):
            versions.snapshot(db, "p", 1)
        with pytest.raises(LookupError):
            versions.set_name(db, "p", 1, s.tag, "Too late", None)
        assert len(versions.list_versions(db, "p")["versions"]) == 1
        assert not db.execute("SELECT * FROM version_audio").fetchall()
        assert tuple(db.execute("SELECT * FROM past_placements").fetchone()) == (s.media, 1)
        assert not db.execute("SELECT * FROM take_placements").fetchall()


def test_write_prunes_atomically_without_losing_edit_receipts(saved):
    s = saved
    edit = {"projectId": "p", "editId": str(uuid4()), "clipId": "c",
            "kind": "move", "before": 0, "after": 2, "baseRevision": 1}
    with catalog.connect(s.path) as db:
        story_documents.commit_edit(db, s.actor, "p", edit, [s.tag])
    rename = {"trackId": "line", "previousName": "Voice", "name": "Narrator"}
    s.clock.now += MONTH
    with pytest.raises(RuntimeError, match="interrupt"), catalog.connect(s.path) as db:
        story_documents.rename_track(db, "p", rename)
        assert [r[0] for r in db.execute("SELECT revision FROM story_versions")] == [2]
        raise RuntimeError("interrupt")
    with catalog.connect(s.path) as db:
        assert [r[0] for r in db.execute("SELECT revision FROM version_audio")] == [1]
        story_documents.rename_track(db, "p", rename)
        assert [r[0] for r in db.execute("SELECT revision FROM version_audio")] == [2]
        _, latest, committed = story_documents.commit_edit(db, s.actor, "p", edit, [s.tag])
        assert latest.startswith('"3-') and committed == 2


def test_pagination_is_exclusive_and_project_local(saved):
    s = saved
    with catalog.connect(s.path) as db:
        title_only = records.create_project(db, s.actor, "Other")
        assert versions.list_versions(db, title_only) == {"versions": [], "more": False}
        with pytest.raises(LookupError):
            versions.snapshot(db, title_only, 1)
        tag = s.tag
        for n in range(1, 22):
            s.document["project"]["clips"][0]["start"] = n
            _, tag = story_documents.save(db, s.actor, s.document, "p", tag)
        first = versions.list_versions(db, "p")
        assert first["more"] and [r["revision"] for r in first["versions"]] == list(range(22, 2, -1))
        last = versions.list_versions(db, "p", before=3)
        assert not last["more"] and [r["revision"] for r in last["versions"]] == [2, 1]
        assert not versions.list_versions(db, "p", before=21)["more"]


def test_two_tabs_cannot_overwrite_a_new_name(saved):
    s = saved
    start = Barrier(2)

    def attempt(name):
        start.wait(timeout=5)
        try:
            with catalog.connect(s.path) as db:
                versions.set_name(db, "p", 1, s.tag, name, None)
            return name
        except story_documents.StaleRevision:
            return None

    with ThreadPoolExecutor(2) as pool:
        winners = list(filter(None, pool.map(attempt, ("A", "B"))))
    with catalog.connect(s.path) as db:
        assert winners == [versions.list_versions(db, "p")["versions"][0]["name"]]
        with pytest.raises(story_documents.StaleRevision):
            versions.set_name(db, "p", 1, '"stale"', None, winners[0])
        versions.set_name(db, "p", 1, s.tag, "É" * 80, winners[0])
        for bad in ("", "  ", "a" * 81, "\na", "a\x00", "a\x7f", "\ud800", " \ufeffHi", "Hi\ufeff ", 3):
            with pytest.raises(ValueError):
                versions.set_name(db, "p", 1, s.tag, bad, "É" * 80)


@pytest.mark.parametrize("damage", [
    "DELETE FROM version_audio",
    "UPDATE story_versions SET body=x'7b7d'",
    "UPDATE version_names SET version='not the named version'",
    "UPDATE story_versions SET superseded_at=-1",
    "UPDATE story_versions SET superseded_at=8640000000001",
])
def test_invalid_snapshot_fails_closed(saved, damage):
    s = saved
    with catalog.connect(s.path) as db:
        replace(db, s)
        db.execute("DELETE FROM recording_hashes")
        assert versions.snapshot(db, "p", 1)[2][s.source].pin is None
        versions.set_name(db, "p", 1, s.tag, "Archive", None)
        db.execute(damage)
        with pytest.raises(catalog.CatalogError):
            versions.snapshot(db, "p", 1)


@pytest.mark.parametrize("when", ["before", "after"])
def test_expiry_cannot_conceal_a_missing_current_document(saved, when):
    s = saved
    with catalog.connect(s.path) as db:
        replace(db, s)
        s.clock.now += MONTH
        if when == "after":
            versions.list_versions(db, "p")
            assert not db.execute("SELECT 1 FROM story_versions").fetchone()
        db.execute("DELETE FROM story_documents")
        with pytest.raises(catalog.CatalogError):
            versions.list_versions(db, "p")
    for target in (17, 8, 18):
        catalog.migrate(s.path, target)
        with catalog.connect(s.path) as db, pytest.raises(catalog.CatalogError):
            story_documents.open_story(db, s.actor, "p")


def test_orphan_name_cannot_be_hidden_or_reused(saved):
    s = saved
    with catalog.connect(s.path) as db:
        versions.set_name(db, "p", 1, s.tag, "Premiere", None)
        replace(db, s)
        db.execute("DELETE FROM version_audio")
        db.execute("DELETE FROM story_versions")
        with pytest.raises(catalog.CatalogError):
            versions.list_versions(db, "p")
        with pytest.raises(catalog.CatalogError):
            versions.snapshot(db, "p", 1)
