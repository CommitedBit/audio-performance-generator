"""Approving a preview pins the heard bytes, independently of later edits and storage rollback."""
from __future__ import annotations

import hashlib
import io
import re
import secrets
import sqlite3
import threading
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from types import SimpleNamespace

import pytest

from app import catalog, mix_approvals, records, sessions

TAG = '"1-' + "a" * 64 + '"'
NEXT = '"2-' + "b" * 64 + '"'


def pcm(frame):
    data = io.BytesIO()
    with wave.open(data, "wb") as file:
        file.setparams((2, 2, 44100, 0, "NONE", ""))
        file.writeframes(frame * 30)
    return data.getvalue()


WAV = pcm(b"\x01\x00\x02\x00")
OTHER = pcm(b"\x04\x00\x08\x00")
SHA = hashlib.sha256(WAV).hexdigest()
SECOND = hashlib.sha256(OTHER).hexdigest()


@pytest.fixture
def studio(tmp_path):
    path = tmp_path / "mix.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        def login(actor):
            token = secrets.token_urlsafe(32)
            db.execute("INSERT INTO sessions VALUES (?,?,?)",
                       (hashlib.sha256(token.encode()).digest(), actor, int(time.time()) + 600))
            return token

        owner = records.create_account(db, "owner")
        editor = records.create_account(db, "editor", kind="guest")
        for actor in (owner, editor):
            db.execute("INSERT INTO credentials VALUES (?,?,?,?,0)", (actor, actor, b"", b""))
        project = records.create_project(db, owner, "Harbor")
        other = records.create_project(db, owner, "Reef")
        db.execute("INSERT INTO memberships VALUES (?,?,'editor')", (project, editor))
        return SimpleNamespace(path=path, owner=owner, editor=editor, project=project, other=other,
                               token=login(owner), device=login(owner), guest=login(editor))


def test_exact_preview_survives_edits_then_approval_outlives_history_and_login(studio):
    s = studio
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO story_documents VALUES (?,1,?)", (s.project, b"original"))
        key = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        assert re.fullmatch("[0-9a-f]{32}", key)
        assert mix_approvals.status(db, s.project) is None
        row = db.execute("SELECT * FROM mix_previews").fetchone()
        assert row["session_digest"] == hashlib.sha256(s.token.encode()).digest()
        assert (row["wav"], row["version"], row["sha256"]) == (WAV, TAG, SHA)
        db.execute("INSERT INTO story_versions VALUES (?,1,?,0)", (s.project, b"original"))
        db.execute("UPDATE story_documents SET revision=2,body=?", (b"changed",))
    with catalog.connect(s.path) as db:
        assert mix_approvals.approve(db, s.owner, s.project, s.token, key, TAG, SHA) == {"version": TAG, "sha256": SHA}
        assert not db.execute("SELECT * FROM mix_previews").fetchall()
        with pytest.raises(mix_approvals.Conflict):
            mix_approvals.approve(db, s.owner, s.project, s.token, key, TAG, SHA)
        db.execute("DELETE FROM story_versions")
    sessions.sign_out(s.path, s.token)
    with catalog.connect(s.path, read_only=True) as db:
        assert mix_approvals.status(db, s.project) == {"version": TAG, "sha256": SHA}
        assert mix_approvals.status(db, s.other) is None
        assert tuple(db.execute("SELECT id,actor_id,wav FROM approved_mixes").fetchone()) == (key, s.owner, WAV)


def test_exact_session_project_and_approval_fields_required(studio):
    s = studio
    with catalog.connect(s.path) as db:
        key = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        for args in (
            (s.owner, s.project, s.device, key, TAG, SHA), (s.editor, s.project, s.guest, key, TAG, SHA),
            (s.owner, s.other, s.token, key, TAG, SHA), (s.owner, s.project, s.token, "x", TAG, SHA),
            (s.owner, s.project, s.token, key, NEXT, SHA), (s.owner, s.project, s.token, key, TAG, SECOND),
        ):
            with pytest.raises(mix_approvals.Conflict):
                mix_approvals.approve(db, *args)
        with pytest.raises(mix_approvals.Conflict):
            mix_approvals.preview(db, s.editor, s.project, s.token, TAG, WAV)
        assert mix_approvals.status(db, s.project) is None
        assert db.execute("SELECT id FROM mix_previews").fetchone()[0] == key
        db.execute("UPDATE sessions SET expires_at=1")
        with pytest.raises(mix_approvals.ExpiredSession):
            mix_approvals.approve(db, s.owner, s.project, s.token, key, TAG, SHA)


def test_one_pending_per_account_project_and_logout_cleanup(studio):
    s = studio
    with catalog.connect(s.path) as db:
        first = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        second = mix_approvals.preview(db, s.owner, s.project, s.device, TAG, WAV)
        other = mix_approvals.preview(db, s.owner, s.other, s.token, TAG, WAV)
        assert first != second
        with pytest.raises(mix_approvals.Conflict):
            mix_approvals.approve(db, s.owner, s.project, s.token, first, TAG, SHA)
    sessions.sign_out(s.path, s.device)
    with catalog.connect(s.path) as db:
        assert [r[0] for r in db.execute("SELECT id FROM mix_previews")] == [other]


def test_two_competing_sessions_cannot_both_replace_one_mix(studio):
    s = studio
    with catalog.connect(s.path) as db:
        first = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        mix_approvals.approve(db, s.owner, s.project, s.token, first, TAG, SHA)
        candidates = []
        for actor, token in ((s.owner, s.token), (s.editor, s.guest)):
            key = mix_approvals.preview(db, actor, s.project, token, NEXT, OTHER)
            candidates.append((actor, token, key))
        assert {r[0] for r in db.execute("SELECT baseline_id FROM mix_previews")} == {first}
    start = threading.Barrier(2)

    def race(candidate):
        actor, token, key = candidate
        start.wait(timeout=5)
        try:
            with catalog.connect(s.path) as db:
                mix_approvals.approve(db, actor, s.project, token, key, NEXT, SECOND)
        except mix_approvals.Conflict:
            return None
        return key

    with ThreadPoolExecutor(max_workers=2) as pool:
        winner, = filter(None, pool.map(race, candidates))
    with catalog.connect(s.path) as db:
        assert tuple(db.execute("SELECT id,wav FROM approved_mixes").fetchone()) == (winner, OTHER)
        assert not db.execute("SELECT * FROM mix_previews").fetchall()


def test_changed_approval_identity_blocks_stale_preview_even_for_identical_audio(studio):
    s = studio
    with catalog.connect(s.path) as db:
        old = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        mix_approvals.approve(db, s.owner, s.project, s.token, old, TAG, SHA)
        key = mix_approvals.preview(db, s.editor, s.project, s.guest, NEXT, OTHER)
        db.execute("UPDATE approved_mixes SET id=?", ("1"*32,))
        with pytest.raises(mix_approvals.Conflict):
            mix_approvals.approve(db, s.editor, s.project, s.guest, key, NEXT, SECOND)
        assert mix_approvals.status(db, s.project) == {"version": TAG, "sha256": SHA}


def test_failed_commit_restores_both_pending_and_previous_mix(studio):
    s = studio
    with catalog.connect(s.path) as db:
        first = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        mix_approvals.approve(db, s.owner, s.project, s.token, first, TAG, SHA)
        new = mix_approvals.preview(db, s.editor, s.project, s.guest, NEXT, OTHER)
    with pytest.raises(sqlite3.DatabaseError), catalog.connect(s.path) as db:
        mix_approvals.approve(db, s.editor, s.project, s.guest, new, NEXT, SECOND)
        db.set_authorizer(lambda action, name, *_: sqlite3.SQLITE_DENY if action == sqlite3.SQLITE_TRANSACTION
                          and name == "COMMIT" else sqlite3.SQLITE_OK)
    with catalog.connect(s.path) as db:
        assert mix_approvals.status(db, s.project) == {"version": TAG, "sha256": SHA}
        assert db.execute("SELECT wav FROM mix_previews").fetchone()[0] == OTHER
        mix_approvals.approve(db, s.editor, s.project, s.guest, new, NEXT, SECOND)
        assert mix_approvals.status(db, s.project) == {"version": NEXT, "sha256": SECOND}


def test_corruption_never_releases_or_replaces_verified_bytes(studio):
    s = studio
    with catalog.connect(s.path) as db:
        key = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        mix_approvals.approve(db, s.owner, s.project, s.token, key, TAG, SHA)
        new = mix_approvals.preview(db, s.owner, s.project, s.token, NEXT, OTHER)
        db.execute("UPDATE mix_previews SET wav=?", (WAV,))
        with pytest.raises(catalog.CatalogError):
            mix_approvals.approve(db, s.owner, s.project, s.token, new, NEXT, SECOND)
        assert mix_approvals.status(db, s.project) == {"version": TAG, "sha256": SHA}
        db.execute("UPDATE approved_mixes SET version='invalid'")
        with pytest.raises(catalog.CatalogError):
            mix_approvals.status(db, s.project)


def test_metadata_poll_and_repair_preview_do_not_read_an_old_recording(studio):
    s = studio
    with catalog.connect(s.path) as db:
        key = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        mix_approvals.approve(db, s.owner, s.project, s.token, key, TAG, SHA)
        db.execute("UPDATE approved_mixes SET wav=?", (OTHER,))

        def metadata_only(action, table, column, *unused):
            if action == sqlite3.SQLITE_READ and table == "approved_mixes" and column == "wav":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(metadata_only)
        assert mix_approvals.status(db, s.project) == {"version": TAG, "sha256": SHA}
        new = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
    with catalog.connect(s.path) as db:
        mix_approvals.approve(db, s.owner, s.project, s.token, new, TAG, SHA)
        assert tuple(db.execute("SELECT id, wav FROM approved_mixes").fetchone()) == (new, WAV)


def test_reject_invalid_render_before_replacing_preview(studio):
    s = studio
    with catalog.connect(s.path) as db:
        key = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        for version, wav in [(TAG, WAV[:-4]), (TAG, WAV+b"tail"), (TAG, b"x"*len(WAV)),
                             (TAG.strip('"'), WAV), (TAG, WAV[:22]+b"\x01"+WAV[23:])]:
            with pytest.raises(catalog.CatalogError):
                mix_approvals.preview(db, s.owner, s.project, s.token, version, wav)
        assert db.execute("SELECT id FROM mix_previews").fetchone()[0] == key


def test_rollback_keeps_only_the_published_copy(studio):
    s = studio
    with catalog.connect(s.path) as db:
        key = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        mix_approvals.approve(db, s.owner, s.project, s.token, key, TAG, SHA)
        mix_approvals.preview(db, s.owner, s.project, s.token, NEXT, OTHER)
    for version in (16, 0, 16, 17, 17):
        catalog.migrate(s.path, target=version)
        with closing(sqlite3.connect(s.path)) as db:
            prefix = "" if version == 17 else "_saved_v17_"
            assert not db.execute(f"SELECT * FROM {prefix}mix_previews").fetchall()
            assert db.execute(f"SELECT wav FROM {prefix}approved_mixes").fetchone()[0] == WAV
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
        if version == 16:
            with pytest.raises(catalog.CatalogError), catalog.connect(s.path) as db:
                mix_approvals.status(db, s.project)
    with catalog.connect(s.path) as db:
        assert mix_approvals.status(db, s.project) == {"version": TAG, "sha256": SHA}
