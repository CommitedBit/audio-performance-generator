"""Upgrades preserve identity and membership without reviving invite codes."""
from __future__ import annotations

import sqlite3

import pytest

from app import catalog, sessions


def test_normalize_login_and_check_session_in_current_transaction(tmp_path):
    assert sessions.normalize_login("Alice-O") == "alice-o"
    with pytest.raises(ValueError):
        sessions.normalize_login("Alice O")
    path = tmp_path / "account.db"
    catalog.migrate(path)
    sessions.bootstrap(path, "Alice-O", "disposable password")
    token, identity = sessions.sign_in(path, "alice-o", "disposable password")
    with catalog.connect(path) as db:
        assert sessions.current_in(db, token) == identity
        db.execute("DELETE FROM sessions")
        assert sessions.current_in(db, token) is None


def test_upgrade_and_park_sharing(tmp_path):
    path = tmp_path / "sharing.db"
    catalog.migrate(path, target=2)
    with catalog.connect(path) as db:
        db.execute("INSERT INTO accounts VALUES ('a', 'Anna', 'full'), ('b', 'Ben', 'guest')")
        db.execute("INSERT INTO projects VALUES ('p', 'a', 'Story')")
    catalog.migrate(path, target=3)
    with catalog.connect(path) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 3
        db.execute("INSERT INTO memberships VALUES ('p', 'b', 'viewer')")
        db.execute("INSERT INTO invitations VALUES (?, 'a', 'chris', 'p', 'editor', 500)", (b'x',))
        for project, role in ((None, "viewer"), ("p", None), ("p", "owner"), ("bad", "editor")):
            with pytest.raises(sqlite3.IntegrityError):
                db.execute("INSERT INTO invitations VALUES (?, 'a', 'eve', ?, ?, 500)", (b'y', project, role))
    catalog.migrate(path, target=3)
    with catalog.connect(path) as db:
        assert db.execute("SELECT count(*) FROM invitations").fetchone()[0] == 1
    for target in (2, 1, 0, 2, 3, 0, 3):
        catalog.migrate(path, target)
        if target:
            with catalog.connect(path) as db:
                if target == 3:
                    assert tuple(db.execute("SELECT * FROM memberships").fetchone()) == ("p", "b", "viewer")
                    assert not db.execute("SELECT * FROM invitations").fetchall()
                else:
                    with pytest.raises(sqlite3.OperationalError):
                        db.execute("SELECT * FROM memberships")
