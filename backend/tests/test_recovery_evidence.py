"""Only an authenticated later catalog from the same installation can inform recovery."""
from __future__ import annotations

import secrets
import shutil
import sqlite3
from contextlib import closing
from types import SimpleNamespace

import pytest

from app import catalog, records, restore_checks, sessions

_REJECTED = (ValueError, OSError, catalog.CatalogError, sqlite3.Error)


def _surviving(db, s, *, path=None, login="admin", password=None):
    from app import recovery_evidence

    return recovery_evidence.surviving(db, path or s.later, login, password or s.password)


def _block(db):
    from app import recovery_evidence

    return recovery_evidence.block_clients(db)


@pytest.fixture(scope="module")
def seed(tmp_path_factory):
    path = tmp_path_factory.mktemp("seed").resolve() / "original.sqlite"
    password, other = secrets.token_urlsafe(26), secrets.token_urlsafe(26)
    catalog.migrate(path)
    owner = sessions.bootstrap(path, "admin", password)
    with catalog.connect(path) as db:
        guest = records.create_account(db, "Guest", kind="guest")
        sessions.enroll(db, guest, "member", other)
        records.create_device(db, owner)
        records.create_device(db, guest)
        records.create_project(db, owner, "Survives", project_id="story")
        db.execute("INSERT INTO deleted_projects VALUES ('gone', 7)")
        retired = records.register_media(db, owner, "audio", "old")
        db.execute("INSERT INTO retired_takes VALUES (?)", (retired,))
    return path, password, other


@pytest.fixture
def pair(tmp_path, seed):
    path, password, other = seed
    root = tmp_path.resolve()
    held = shutil.copyfile(path, root / "private.sqlite")
    later = shutil.copyfile(path, root / "surviving.sqlite")
    return SimpleNamespace(held=held, later=later, password=password, other=other)


def _edit(path, sql):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA ignore_check_constraints=ON")
        db.execute("PRAGMA foreign_keys=OFF")
        db.execute(sql)


def test_later_snapshot_read_only_under_current_enrollment(pair):
    s = pair
    s.password = secrets.token_urlsafe(27)
    with catalog.connect(s.later) as db:
        db.execute("UPDATE credentials SET salt=?, verifier=? WHERE admin=1",
                   sessions._credentials("admin", s.password)[1:])
        records.create_account(db, "Later")
        db.execute("UPDATE accounts SET kind='full'")
        db.execute("INSERT INTO deleted_projects VALUES ('more', 11)")
        db.execute("INSERT INTO sessions SELECT x'00', account_id, 1 FROM credentials WHERE admin=1")
        records.register_media(db, db.execute("SELECT owner_id FROM projects").fetchone()[0], "audio", "missing")
    before = s.later.read_bytes()
    with catalog.connect(s.held) as db, _surviving(db, s, login="ADMIN") as later:
        assert later.in_transaction and later.execute("SELECT count(*) FROM accounts").fetchone()[0] == 3
        with pytest.raises(sqlite3.OperationalError):
            later.execute("DELETE FROM sessions")
        assert db.execute("SELECT count(*) FROM accounts").fetchone()[0] == 2
    with pytest.raises(sqlite3.ProgrammingError):
        later.execute("SELECT 1")
    assert before == s.later.read_bytes()
    assert set(s.held.parent.iterdir()) == {s.held, s.later}


@pytest.mark.parametrize("problem", ["relative", "linked", "hardlink", "ancestor", "same", "journal", "wal", "shm",
                                     "wal-mode", "trailing", "missing"])
def test_only_distinct_standalone_regular_file(pair, monkeypatch, problem):
    s = pair
    path = s.later
    if problem == "relative":
        monkeypatch.chdir(path.parent)
        path = path.relative_to(path.parent)
    elif problem == "linked":
        path.symlink_to(path.rename(path.with_suffix(".real")))
    elif problem == "hardlink":
        path.with_suffix(".second").hardlink_to(path)
    elif problem == "ancestor":
        alias = path.parent / "alias"
        alias.symlink_to(path.parent, target_is_directory=True)
        path = alias / path.name
    elif problem == "same":
        path = s.held
    elif problem == "wal-mode":
        with closing(sqlite3.connect(path)) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
    elif problem == "trailing":
        path.write_bytes(path.read_bytes() + b"tail")
    elif problem == "missing":
        path.unlink()
    else:
        path.with_name(path.name + "-" + problem).touch()
    before = set(s.held.parent.iterdir())
    with pytest.raises(_REJECTED), catalog.connect(s.held) as db, _surviving(db, s, path=path):
        pytest.fail("Ambiguous catalog accepted")
    assert before == set(s.held.parent.iterdir())


@pytest.mark.parametrize("change", [
    "CREATE TABLE alien(id)",
    "PRAGMA application_id=0",
    "INSERT INTO devices VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','missing')",
    "INSERT INTO project_lifecycle VALUES ('story','trash',0)",
    "UPDATE credentials SET admin=0 WHERE login='admin'",
    "UPDATE credentials SET login='renamed' WHERE login='member'",
    "DELETE FROM credentials WHERE login='member'",
    "DELETE FROM deleted_projects",
    "UPDATE deleted_projects SET deleted_at=19",
    "INSERT INTO deleted_projects VALUES ('story', 22)",
    "DELETE FROM retired_takes",
    "UPDATE media SET source_id='another'",
    "INSERT INTO private_takes SELECT media_id,'story' FROM retired_takes",
])
def test_reject_incompatible_or_corrupt_survivor(pair, change):
    _edit(pair.later, change)
    before = pair.later.read_bytes()
    with pytest.raises(_REJECTED), catalog.connect(pair.held) as db, _surviving(db, pair):
        pytest.fail("Corrupt or incompatible catalog accepted")
    assert pair.later.read_bytes() == before


def test_earlier_schema(pair):
    catalog.migrate(pair.later, 19)
    with pytest.raises(_REJECTED), catalog.connect(pair.held) as db, _surviving(db, pair):
        pytest.fail("Parked deletion evidence")


@pytest.mark.parametrize("change", ["admin", "guest", "unknown", "unrelated", "new-admin", "demoted", "missing"])
def test_no_authority_substitution(pair, change):
    s = pair
    login, secret = "admin", s.password
    if change == "admin":
        secret = secrets.token_urlsafe(29)
    elif change == "guest":
        login, secret = "member", s.other
    elif change == "unknown":
        login = "absent"
    elif change == "unrelated":
        s.later.unlink()
        catalog.migrate(s.later)
        sessions.bootstrap(s.later, login, secret)
    elif change == "new-admin":
        with catalog.connect(s.later) as later:
            later.execute("UPDATE accounts SET kind='full'")
            later.execute("UPDATE credentials SET admin=1")
        login, secret = "member", s.other
    elif change == "demoted":
        with catalog.connect(s.held) as db:
            db.execute("UPDATE accounts SET kind='full'")
    elif change == "missing":
        with catalog.connect(s.held) as db:
            records.create_account(db, "Legacy")
    with pytest.raises(_REJECTED), catalog.connect(s.held) as db, _surviving(db, s, login=login, password=secret):
        pytest.fail("Incompatible evidence accepted")


def test_recheck_authority_between_login_and_cutoff(pair, monkeypatch):
    administrator = sessions.administrator

    def revoke(path, login, password):
        reader = administrator(path, login, password)
        _edit(path, "UPDATE credentials SET admin=0")
        return reader

    monkeypatch.setattr(sessions, "administrator", revoke)
    with pytest.raises(PermissionError), catalog.connect(pair.held) as db, _surviving(db, pair):
        pytest.fail("Lost administrator reached recovery")


def test_reject_replacement_during_use_and_abort_derived_change(pair):
    with pytest.raises(_REJECTED), catalog.connect(pair.held) as db, _surviving(db, pair):
        db.execute("UPDATE projects SET title='Discard'")
        shutil.copyfile(pair.later, pair.later.with_suffix(".tmp")).replace(pair.later)
    with catalog.connect(pair.held) as db:
        assert db.execute("SELECT title FROM projects").fetchone()[0] == "Survives"


def test_prior_logins_and_bearers_cannot_return(pair):
    s = pair
    token, _ = sessions.sign_in(s.held, "admin", s.password)
    with catalog.connect(s.held) as db:
        db.execute("INSERT INTO invitations SELECT x'00',owner_id,'offered',NULL,NULL,1 FROM projects")
        db.execute("INSERT INTO media_relays VALUES (x'00','GET','/v1/models',1,NULL,NULL)")
        db.execute("INSERT INTO mix_previews SELECT 'story',account_id,digest,?,'tag',?,?,NULL FROM sessions",
                   ("a"*32, "b"*64, bytes(48)))
        old = [tuple(r) for r in db.execute("SELECT * FROM credentials ORDER BY account_id")]
        assert _block(db) == 2
        assert db.in_transaction
        new = [tuple(r) for r in db.execute("SELECT * FROM credentials ORDER BY account_id")]
        assert len(new) == 2
        for prior, current in zip(old, new, strict=True):
            assert prior[:2] == current[:2] and prior[4] == current[4]
            changed = prior[2] != current[2] and prior[3] != current[3]
            assert changed
        for column in (2, 3):
            assert len({row[column] for row in new}) == 2
        restore_checks._accounts(db)
        for table in ("sessions", "invitations", "media_relays", "mix_previews", "devices"):
            assert db.execute(f"SELECT 1 FROM {table}").fetchone() is None
    assert sessions.current(s.held, token) is None
    for login, password in (("admin", s.password), ("member", s.other)):
        with pytest.raises(PermissionError):
            sessions.sign_in(s.held, login, password)
    assert sessions.administrator(s.later, "admin", s.password)


@pytest.mark.parametrize("column", ["salt", "verifier"])
def test_malformed_survivor_enrollment(pair, column):
    _edit(pair.later, f"UPDATE credentials SET {column}='invalid' WHERE admin=1")
    with pytest.raises(_REJECTED), catalog.connect(pair.held) as db, _surviving(db, pair):
        pytest.fail("Malformed enrollment")


def test_no_implicit_transaction(pair):
    before = pair.held.read_bytes()
    with closing(sqlite3.connect(pair.held)) as db:
        with pytest.raises(catalog.CatalogError), _surviving(db, pair):
            pytest.fail("Started without a transaction")
        with pytest.raises(catalog.CatalogError):
            _block(db)
        assert not db.in_transaction
    assert pair.held.read_bytes() == before


def test_later_authority_change_before_yield_is_rejected(pair, monkeypatch):
    administrator = sessions.administrator

    def replace(path, login, password):
        reader = administrator(path, login, password)
        shutil.copyfile(path, path.with_suffix(".second")).replace(path)
        return reader

    monkeypatch.setattr(sessions, "administrator", replace)
    with pytest.raises(_REJECTED), catalog.connect(pair.held) as db, _surviving(db, pair):
        pytest.fail("Evidence changed before use")
