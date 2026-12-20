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
    assert inspect(path) == (20, TABLES | {
        "deleted_projects", "retired_takes",
        "project_lifecycle",
        "version_names", "past_placements", "retired_versions",
        "mix_previews", "approved_mixes",
        "timeline_edits", "generation_interruptions",
        "take_placements",
        "generation_jobs", "project_activity", "recording_hashes", "drafts", "draft_requests",
        "story_versions", "version_audio",
        "private_takes", "project_audio", "media_relays", "legacy_import", "story_documents",
        "credentials", "sessions", "memberships", "invitations", "track_names", "editor_grants", "voice_grants",
    })


def test_invalid_target_cannot_create_a_catalog(tmp_path):
    path = tmp_path / "catalog.db"
    for target in (21, -1, True, 1.0):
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


def test_edit_receipt_identity_and_project_order(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        db.execute("INSERT INTO accounts VALUES ('a','Alice','full'), ('b','Bob','guest')")
        db.execute("INSERT INTO projects VALUES ('p','a','Harbor'), ('q','a','Reef')")
        sql = "INSERT INTO timeline_edits (project_id, actor_id, edit_id, intent, parent_etag, revision) VALUES (?,?,?,?,?,?)"
        key = "6e632bea-3cf9-4d92-a102-e321ce011251"
        receipt = ("p", "a", key, b'{"kind":"move"}', '"parent"', 2)
        db.execute(sql, receipt)
        # The same client-generated UUID can belong to another actor or another story.
        db.execute(sql, ("p", "b", *receipt[2:5], 3))
        db.execute(sql, ("q", *receipt[1:]))
        with pytest.raises(sqlite3.IntegrityError):
            db.execute(sql, (*receipt[:5], 4))  # Same edit, different revision.
        unused = ("p", "b", "68048037-ef6b-45a3-b65e-f82e1c8955cc", *receipt[3:5], 4)
        for slot, value in (
            (0, "missing"), (1, "missing"), (2, None), (3, None), (3, "text"), (3, b""),
            (3, b"x" * 1_048_577), (4, None), (5, 0), (5, 1.5), (5, 2),
        ):
            bad = list(unused)
            bad[slot] = value
            with pytest.raises(sqlite3.IntegrityError):
                db.execute(sql, bad)
        db.execute(sql, unused)


def test_edit_receipts_survive_parking_and_outlive_membership_and_history(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path, target=15)
    with catalog.connect(path) as db:
        db.execute("INSERT INTO accounts VALUES ('a','Alice','full'), ('b','Bob','guest')")
        db.execute("INSERT INTO projects VALUES ('p','a','Harbor')")
        db.execute("INSERT INTO memberships VALUES ('p','b','editor')")
        db.execute("INSERT INTO story_documents VALUES ('p',1,?)", (b"original",))
    catalog.migrate(path)
    receipt = ("p", "b", "6e632bea-3cf9-4d92-a102-e321ce011251", b'{"kind":"move"}', '"parent"', 2)
    with catalog.connect(path) as db:
        assert not db.execute("SELECT * FROM timeline_edits").fetchall()
        db.execute("INSERT INTO story_versions VALUES ('p',1,?,0)", (b"original",))
        db.execute("UPDATE story_documents SET revision=2, body=?", (b"edited",))
        db.execute("INSERT INTO timeline_edits VALUES (?,?,?,?,?,?)", receipt)
        db.execute("DELETE FROM memberships")
        db.execute("DELETE FROM story_versions")

    for version in (15, 0, 15, 16, 16):
        catalog.migrate(path, target=version)
        with closing(sqlite3.connect(path)) as db:
            name = "timeline_edits" if version == 16 else "_saved_v16_timeline_edits"
            assert catalog.installed_table(db, 16, "timeline_edits") == name
            assert db.execute(f"SELECT * FROM {name}").fetchall() == [receipt]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
    with catalog.connect(path) as db:
        assert tuple(db.execute("SELECT revision, body FROM story_documents").fetchone()) == (2, b"edited")


@pytest.mark.parametrize("target, tables", [
    (17, ("mix_previews", "approved_mixes")),
    (18, ("version_names", "past_placements", "retired_versions")),
    (19, ("project_lifecycle",)),
    (20, ("deleted_projects", "retired_takes")),
])
def test_failed_upgrade_leaves_the_previous_catalog_intact(tmp_path, monkeypatch, target, tables):
    path = tmp_path / "catalog.db"
    catalog.migrate(path, target=target - 1)
    before = inspect(path)
    connect = sqlite3.connect

    def interrupt(*args, **kwargs):
        db = connect(*args, **kwargs)

        def deny_last(action, name, *unused):
            if action == sqlite3.SQLITE_CREATE_TABLE and name == tables[-1]:
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(deny_last)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupt)
        with pytest.raises(sqlite3.DatabaseError):
            catalog.migrate(path, target=target)
    assert inspect(path) == before
    catalog.migrate(path, target=target)
    assert inspect(path) == (target, before[1] | set(tables))


def test_covering_expiry_index_upgrades_existing_history_and_parks(tmp_path):
    path = tmp_path / "catalog.db"
    catalog.migrate(path, 17)
    for target in (18, 19, 20, 17, 0, 20):
        catalog.migrate(path, target)
        with closing(sqlite3.connect(path)) as db:
            columns = [row[2] for row in db.execute("PRAGMA index_info(story_expiry)")]
            assert columns == (["project_id", "superseded_at", "revision"] if target >= 18 else [])
