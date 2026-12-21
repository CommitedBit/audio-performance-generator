"""Stable catalog identities, including retries of legacy media imports."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import UUID

import pytest

from app import records
from app.catalog import connect, migrate


@pytest.fixture
def catalog(tmp_path):
    path = tmp_path / "catalog.sqlite3"
    migrate(path)
    return path


def test_distinct_ids_and_relationships_survive_reopening(catalog):
    with connect(catalog) as db:
        owner = records.create_account(db, "O'Neil")
        device = records.create_device(db, owner)
        second = records.create_device(db, owner)
        project = records.create_project(db, owner, "The Harbor · Scene 1")
        media = records.register_media(db, owner, "audio", "take_1-B")

    ids = {owner, device, second, project, media}
    assert len(ids) == 5
    for value in ids:
        assert UUID(value).hex == value and UUID(value).version == 4

    with connect(catalog) as db:
        assert tuple(db.execute("SELECT id, name, kind FROM accounts").fetchone()) == (owner, "O'Neil", "full")
        assert {tuple(row) for row in db.execute("SELECT id, account_id FROM devices")} == {
            (device, owner), (second, owner)
        }
        assert tuple(db.execute("SELECT id, owner_id, title FROM projects").fetchone()) == (
            project, owner, "The Harbor · Scene 1"
        )
        assert records.register_media(db, owner, "audio", "take_1-B") == media


def test_guest_can_have_a_device_but_cannot_create_projects(catalog):
    with connect(catalog) as db:
        guest = records.create_account(db, "Reader", kind="guest")
        records.create_device(db, guest)
        with pytest.raises(PermissionError):
            records.create_project(db, guest, "Uninvited")
        assert db.execute("SELECT count(*) FROM projects").fetchone()[0] == 0


def test_media_retry_keeps_source_namespace_and_original_owner(catalog):
    source = "x" * 64
    with connect(catalog) as db:
        owner = records.create_account(db, "Lee")
        other = records.create_account(db, "Dana")
        audio = records.register_media(db, owner, "audio", source)
        voice = records.register_media(db, other, "voice", source)
        assert voice != audio
        assert records.register_media(db, owner, "audio", source) == audio

    with connect(catalog) as db:
        with pytest.raises(PermissionError):
            records.register_media(db, other, "audio", source)
        assert records.register_media(db, other, "voice", source) == voice
        assert {tuple(row) for row in db.execute("SELECT id, owner_id, kind, source_id FROM media")} == {
            (audio, owner, "audio", source), (voice, other, "voice", source)
        }


def test_concurrent_media_retries_return_one_id(catalog):
    with connect(catalog) as db:
        owner = records.create_account(db, "Owner")

    ready = Barrier(4)

    def register(_):
        ready.wait(timeout=5)
        with connect(catalog) as db:
            return records.register_media(db, owner, "audio", "shared")

    with ThreadPoolExecutor(max_workers=4) as pool:
        ids = list(pool.map(register, range(16)))
    assert len(set(ids)) == 1
    with connect(catalog) as db:
        assert [row[0] for row in db.execute("SELECT id FROM media")] == [ids[0]]


@pytest.mark.parametrize("source", ["", "x" * 65, "../clip", "take.wav", "clip\n", "a\x00b", "é", 42])
def test_rejects_invalid_legacy_source_ids(catalog, source):
    with connect(catalog) as db:
        owner = records.create_account(db, "Owner")
        with pytest.raises(ValueError):
            records.register_media(db, owner, "audio", source)
        assert db.execute("SELECT count(*) FROM media").fetchone()[0] == 0


@pytest.mark.parametrize("account", ["", "a" * 31, "A" * 32, "g" * 32, "a" * 32 + "\n", None])
def test_malformed_account_id_is_rejected_by_every_writer(catalog, account):
    with connect(catalog) as db:
        with pytest.raises(ValueError):
            records.create_device(db, account)
        with pytest.raises(ValueError):
            records.create_project(db, account, "Story")
        with pytest.raises(ValueError):
            records.register_media(db, account, "voice", "sample")


def test_invalid_kinds_and_empty_names(catalog):
    with connect(catalog) as db:
        with pytest.raises(ValueError):
            records.create_account(db, "User", kind="admin")
        with pytest.raises(ValueError):
            records.create_account(db, "  ")
        owner = records.create_account(db, "Owner")
        with pytest.raises(ValueError):
            records.create_project(db, owner, "\t")
        with pytest.raises(ValueError):
            records.register_media(db, owner, "other", "sample")


def test_helpers_leave_transaction_control_to_caller(catalog):
    with pytest.raises(RuntimeError, match="interrupted"), connect(catalog) as db:
        owner = records.create_account(db, "Owner")
        records.create_device(db, owner)
        records.create_project(db, owner, "Story")
        records.register_media(db, owner, "voice", "sample")
        raise RuntimeError("interrupted")

    with connect(catalog) as db:
        assert db.execute("SELECT count(*) FROM accounts").fetchone()[0] == 0
