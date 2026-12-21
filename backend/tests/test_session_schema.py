"""Exercise credential migration separately from the sign-in handlers."""
from __future__ import annotations

import sqlite3
from contextlib import closing

import pytest

from app import catalog


def test_upgrade_legacy_account_and_park_without_reviving_sessions(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path, target=1)
    with catalog.connect(path) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 1
        db.execute("INSERT INTO accounts VALUES ('a', 'Alice', 'full')")

    catalog.migrate(path, target=2)
    with catalog.connect(path) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 2
        db.execute("INSERT INTO credentials VALUES ('a', 'alice', ?, ?, 1)", (b"s" * 16, b"h" * 32))
        db.execute("INSERT INTO sessions VALUES (?, 'a', 500)", (b"t" * 32,))
    catalog.migrate(path, target=2)
    with catalog.connect(path) as db:
        assert db.execute("SELECT count(*) FROM sessions").fetchone()[0] == 1
    for target in (1, 0, 1, 2):
        catalog.migrate(path, target)
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == target
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            if target < 2:
                with pytest.raises(sqlite3.OperationalError):
                    db.execute("SELECT * FROM credentials")
    with catalog.connect(path) as db:
        assert db.execute("SELECT name FROM accounts").fetchone()[0] == "Alice"
        assert tuple(db.execute("SELECT login, admin FROM credentials").fetchone()) == ("alice", 1)
        assert not db.execute("SELECT * FROM sessions").fetchall()


def test_credential_table_loss_cannot_reopen_setup(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    with closing(sqlite3.connect(path)) as db:
        db.execute("DROP TABLE credentials")
    with pytest.raises(catalog.CatalogError):
        catalog.migrate(path)
