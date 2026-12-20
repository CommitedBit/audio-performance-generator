"""Exercise the schema against disposable databases, including interrupted DDL."""
from __future__ import annotations

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest

from app import catalog

TABLES = {"accounts", "devices", "projects", "media"}


def inspect(path):
    with closing(sqlite3.connect(path)) as db:
        version = db.execute("PRAGMA user_version").fetchone()[0]
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        return version, tables


def test_round_trip_preserves_ids_and_old_media(tmp_path):
    old = tmp_path / "audio"
    old.mkdir()
    (old / "clip.wav").write_bytes(b"original recording")
    snapshot = tmp_path / "old.snapshot"
    snapshot.write_bytes(b"old backup")
    before = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    path = tmp_path / "catalog.db"
    catalog.migrate(path, target=1)
    rows = {
        "accounts": ("a", "Alice", "full"),
        "devices": ("d", "a"),
        "projects": ("p", "a", "Harbor"),
        "media": ("m", "a", "audio", "clip"),
    }
    with catalog.connect(path) as db:
        for table, data in rows.items():
            db.execute(f"INSERT INTO {table} VALUES ({','.join('?' for _ in data)})", data)

    for version in (1, 0, 0, 1, 1):
        catalog.migrate(path, target=version)
        actual, tables = inspect(path)
        assert actual == version
        assert {p: p.read_bytes() for p in before} == before
        if version == 0:
            assert tables.isdisjoint(TABLES)
            with pytest.raises(catalog.CatalogError), catalog.connect(path):
                pass
        else:
            assert tables == TABLES
            with catalog.connect(path) as db:
                for table, data in rows.items():
                    assert [tuple(row) for row in db.execute(f"SELECT * FROM {table}")] == [data]
                assert not db.execute("PRAGMA foreign_key_check").fetchall()


def test_reject_unknown_or_incomplete_schema(tmp_path):
    for i, sql in enumerate((
        "CREATE TABLE other(id TEXT)", "PRAGMA user_version=99", "PRAGMA application_id=12",
        "DROP TABLE media", "ALTER TABLE accounts ADD COLUMN extra TEXT",
    )):
        path = tmp_path / f"case{i}.db"
        if i >= 3:
            catalog.migrate(path)
        with closing(sqlite3.connect(path)) as db:
            db.execute(sql)
        before = path.read_bytes()
        for target in (0, 1):
            with pytest.raises(catalog.CatalogError):
                catalog.migrate(path, target=target)
            assert path.read_bytes() == before


@pytest.mark.parametrize("target", [0, 1])
def test_interrupted_schema_change_is_atomic(tmp_path, monkeypatch, target):
    path = tmp_path / "catalog.db"
    if target == 0:
        catalog.migrate(path, target=1)
    real_connect = sqlite3.connect

    def interrupt(*args, **kwargs):
        db = real_connect(*args, **kwargs)
        # Deny only the second table change, after the first has succeeded.
        count = 0

        def authorize(action, *unused):
            nonlocal count
            if action in (sqlite3.SQLITE_CREATE_TABLE, sqlite3.SQLITE_ALTER_TABLE):
                count += 1
                if count == 2:
                    return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorize)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupt)
        with pytest.raises(sqlite3.DatabaseError):
            catalog.migrate(path, target=target)
    assert inspect(path) == ((1, TABLES) if target == 0 else (0, set()))
    catalog.migrate(path, target=target)
    assert inspect(path)[0] == target


def test_foreign_keys_and_transaction_rollback(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    with pytest.raises(sqlite3.IntegrityError), catalog.connect(path) as db:
        db.execute("INSERT INTO accounts VALUES ('a','Alice','full')")
        db.execute("INSERT INTO devices VALUES ('d','missing')")
    with catalog.connect(path) as db:
        assert not db.execute("SELECT * FROM accounts").fetchall()


def test_repeated_installers_serialize(tmp_path):
    path = tmp_path / "catalog.db"
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(catalog.migrate, [path] * 8))
    assert inspect(path) == (15, TABLES | {
        "generation_interruptions",
        "take_placements",
        "generation_jobs", "project_activity", "recording_hashes", "drafts", "draft_requests",
        "story_versions", "version_audio",
        "private_takes", "project_audio", "media_relays", "legacy_import", "story_documents",
        "credentials", "sessions", "memberships", "invitations", "track_names", "editor_grants", "voice_grants",
    })


def test_invalid_target_cannot_create_a_catalog(tmp_path):
    path = tmp_path / "catalog.db"
    for target in (16, -1, True, 1.0):
        with pytest.raises(ValueError):
            catalog.migrate(path, target=target)
    assert not path.exists()


def test_only_explicit_install_creates_database(tmp_path):
    path = tmp_path / "catalog #1.db"
    with pytest.raises(sqlite3.OperationalError), catalog.connect(path):
        pass
    catalog.migrate(path, target=0)
    assert not path.exists()
    catalog.migrate(path)
    with catalog.connect(path) as db:
        assert db.execute("SELECT count(*) FROM media").fetchone()[0] == 0


@pytest.mark.parametrize("version", [0, 1])
def test_repeated_migration_checks_existing_references(tmp_path, version):
    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    catalog.migrate(path, target=version)
    table = "devices" if version else "_saved_v1_devices"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys = OFF")
        db.execute(f"INSERT INTO {table} VALUES ('d', 'unknown')")
    with pytest.raises(catalog.CatalogError):
        catalog.migrate(path, target=version)


def test_database_rejects_hidden_filename_suffix(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        db.execute("INSERT INTO accounts VALUES ('a', 'Alice', 'full')")
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO media VALUES ('m','a','audio',?)", ("take\x00.wav",))
