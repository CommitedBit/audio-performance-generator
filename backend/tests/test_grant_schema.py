"""A membership must never inherit a previous Editor's privileges."""
from __future__ import annotations

import sqlite3

import pytest

from app import catalog, records, roles


@pytest.fixture
def seeded(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path, target=4)
    with catalog.connect(path) as db:
        owner = records.create_account(db, "Pat")
        editor = records.create_account(db, "Lee")
        db.execute("INSERT INTO credentials VALUES (?, 'lee', ?, ?, 0)", (editor, b"", b""))
        project = records.create_project(db, owner, "Harbor")
        voice = records.register_media(db, owner, "voice", "original")
        db.execute("INSERT INTO memberships VALUES (?, ?, 'editor')", (project, editor))
    catalog.migrate(path, target=5)
    return path, owner, editor, project, voice


def seed_grants(db, owner, editor, project, voice):
    db.execute("INSERT INTO editor_grants VALUES (?, ?, 'offline', ?)", (project, editor, owner))
    db.execute("INSERT INTO voice_grants VALUES (?, ?, ?, ?)", (project, editor, voice, owner))


def test_v5_constraints_and_rollback(seeded):
    path, owner, editor, project, voice = seeded
    with catalog.connect(path) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 5
        seed_grants(db, owner, editor, project, voice)
        for row in ((project, editor, "offline", owner), (project, owner, "copy", owner),
                    (project, editor, "voice", owner), (project, editor, "copy", "missing")):
            with pytest.raises(sqlite3.IntegrityError):
                db.execute("INSERT INTO editor_grants VALUES (?, ?, ?, ?)", row)
        for row in ((project, editor, voice, owner), (project, editor, "missing", owner),
                    (project, owner, voice, owner), (project, editor, voice, "missing")):
            with pytest.raises(sqlite3.IntegrityError):
                db.execute("INSERT INTO voice_grants VALUES (?, ?, ?, ?)", row)
    catalog.migrate(path, target=5)
    with catalog.connect(path) as db:
        assert db.execute("SELECT count(*) FROM editor_grants").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM voice_grants").fetchone()[0] == 1
    for version in (4, 5, 0, 2, 3, 4, 5):
        catalog.migrate(path, version)
        if version == 5:
            with catalog.connect(path) as db:
                assert not db.execute("SELECT * FROM editor_grants").fetchall()
                assert not db.execute("SELECT * FROM voice_grants").fetchall()
                assert tuple(db.execute("SELECT * FROM memberships").fetchone()) == (project, editor, "editor")
                assert db.execute("SELECT id FROM media").fetchone()[0] == voice
                seed_grants(db, owner, editor, project, voice)


@pytest.mark.parametrize("next_role", ["viewer", "listener", "remove"])
def test_new_membership_does_not_revive_grants(seeded, next_role):
    path, owner, editor, project, voice = seeded
    with catalog.connect(path) as db:
        seed_grants(db, owner, editor, project, voice)
        roles.change(db, owner, project, account_id=editor, previous_role="editor", role="editor")
        assert db.execute("SELECT count(*) FROM editor_grants").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM voice_grants").fetchone()[0] == 1
        roles.change(db, owner, project, account_id=editor, previous_role="editor", role=next_role)
        if next_role == "remove":
            db.execute("INSERT INTO memberships VALUES (?, ?, 'editor')", (project, editor))
        else:
            roles.change(db, owner, project, account_id=editor, previous_role=next_role, role="editor")
        assert not db.execute("SELECT * FROM editor_grants").fetchall()
        assert not db.execute("SELECT * FROM voice_grants").fetchall()


def test_interrupted_permission_migration_restores_the_previous_schema(seeded, monkeypatch):
    path, owner, editor, project, voice = seeded
    with catalog.connect(path) as db:
        seed_grants(db, owner, editor, project, voice)
    original = sqlite3.connect

    def interrupt(*args, **kwargs):
        db = original(*args, **kwargs)

        def authorize(action, database, table, *args):
            if action == sqlite3.SQLITE_ALTER_TABLE and table == "voice_grants":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorize)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupt)
        with pytest.raises(sqlite3.DatabaseError):
            catalog.migrate(path, 4)
    with catalog.connect(path) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 5
        assert db.execute("SELECT count(*) FROM editor_grants").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM voice_grants").fetchone()[0] == 1
