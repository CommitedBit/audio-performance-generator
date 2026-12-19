"""Credential setup and session authority across independent catalog connections."""
from __future__ import annotations

import hashlib
import hmac
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import records, sessions
from app.catalog import connect, migrate

PASSWORD = "a test password"  # 15 characters


@pytest.fixture
def path(tmp_path):
    db_path = tmp_path / "accounts.db"
    migrate(db_path)
    return db_path


def test_only_one_installer_can_bootstrap(path):
    ready = Barrier(2)

    def install(login):
        ready.wait(timeout=5)
        try:
            return sessions.bootstrap(path, login, PASSWORD)
        except PermissionError:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        ids = list(pool.map(install, ["alice", "bob"]))
    assert ids.count(None) == 1
    with connect(path) as db:
        assert [r[0] for r in db.execute("SELECT id FROM accounts")] == [x for x in ids if x]
        assert [r[0] for r in db.execute("SELECT admin FROM credentials")] == [1]


def test_bootstrap_refuses_existing_accounts_even_without_logins(path):
    with connect(path) as db:
        records.create_account(db, "Existing")
    with pytest.raises(PermissionError):
        sessions.bootstrap(path, "operator", PASSWORD)
    with connect(path) as db:
        assert db.execute("SELECT count(*) FROM accounts").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM credentials").fetchone()[0] == 0


@pytest.mark.parametrize(("login", "password"), [
    ("", PASSWORD), ("x" * 65, PASSWORD), ("a\n", PASSWORD), ("a b", PASSWORD),
    ("K", PASSWORD), (None, PASSWORD), ("a", "x" * 14), ("a", "x" * 129), ("a", None),
])
def test_invalid_setup_does_not_reserve_the_installer_slot(path, login, password):
    with pytest.raises(ValueError):
        sessions.bootstrap(path, login, password)
    with connect(path) as db:
        assert db.execute("SELECT count(*) FROM accounts").fetchone()[0] == 0


def test_only_password_verifiers_and_token_digests_are_stored(path):
    login = "A._-" + "B" * 60
    admin = sessions.bootstrap(path, login, PASSWORD)
    with connect(path) as db:
        user = records.create_account(db, "Second")
        sessions.enroll(db, user, "y", PASSWORD)
    token, identity = sessions.sign_in(path, login.lower(), PASSWORD)
    assert identity == {"id": admin, "name": login.lower(), "kind": "full", "admin": True}
    assert identity["admin"] is True
    assert sessions.current(path, token) == identity
    with connect(path) as db:
        first, second = db.execute("SELECT * FROM credentials ORDER BY admin DESC")
        assert first["login"] == login.lower()
        assert len(first["salt"]) >= 16 and first["salt"] != second["salt"]
        assert first["verifier"] != second["verifier"]
        assert first["verifier"] == hashlib.pbkdf2_hmac("sha256", PASSWORD.encode(), first["salt"], 600_000)
        row = db.execute("SELECT digest, account_id FROM sessions").fetchone()
        assert tuple(row) == (hashlib.sha256(token.encode()).digest(), admin)
    assert PASSWORD.encode() not in path.read_bytes()
    assert token.encode() not in path.read_bytes()


def test_invalid_credentials_and_unknown_login_do_the_same_work(path, monkeypatch):
    sessions.bootstrap(path, "found", PASSWORD)
    calls = []
    derive, compare = hashlib.pbkdf2_hmac, hmac.compare_digest

    def track_derive(name, password, salt, iterations):
        calls.append((name, iterations))
        return derive(name, password, salt, iterations)

    def track_compare(actual, expected):
        calls.append((len(actual), len(expected)))
        return compare(actual, expected)

    monkeypatch.setattr(hashlib, "pbkdf2_hmac", track_derive)
    monkeypatch.setattr(hmac, "compare_digest", track_compare)
    for login in ("found", "missing"):
        calls.clear()
        with pytest.raises(PermissionError, match="^invalid login or password$"):
            sessions.sign_in(path, login, PASSWORD + "!")
        assert calls == [("sha256", 600_000), (32, 32)]
    with connect(path) as db:
        assert db.execute("SELECT count(*) FROM sessions").fetchone()[0] == 0


def test_account_switch_replaces_only_the_presented_session(path):
    sessions.bootstrap(path, "admin", PASSWORD)
    guest_secret = "ø" * 128
    with connect(path) as db:
        guest = records.create_account(db, "Guest name", kind="guest")
        sessions.enroll(db, guest, "reader", guest_secret)
    old, original = sessions.sign_in(path, "admin", PASSWORD)
    other, _ = sessions.sign_in(path, "admin", PASSWORD)
    with pytest.raises(PermissionError):
        sessions.sign_in(path, "reader", PASSWORD, previous=old)
    assert sessions.current(path, old) == original
    new, identity = sessions.sign_in(path, "READER", guest_secret, previous=old)
    assert len({old, other, new}) == 3
    assert sessions.current(path, old) is None
    assert sessions.current(path, other) == original
    assert sessions.current(path, new) == identity == {
        "id": guest, "name": "Guest name", "kind": "guest", "admin": False
    }
    assert identity["admin"] is False
    sessions.sign_out(path, new)
    sessions.sign_out(path, new)
    assert sessions.current(path, new) is None
    assert sessions.current(path, other) == original


def test_failed_session_insert_rolls_back_revocation(path, monkeypatch):
    sessions.bootstrap(path, "admin", PASSWORD)
    old, identity = sessions.sign_in(path, "admin", PASSWORD)
    other, _ = sessions.sign_in(path, "admin", PASSWORD)
    monkeypatch.setattr(sessions.secrets, "token_urlsafe", lambda n: other)
    with pytest.raises(sqlite3.IntegrityError):
        sessions.sign_in(path, "admin", PASSWORD, previous=old)
    assert sessions.current(path, old) == identity
    assert sessions.current(path, other) == identity


def test_expiry_is_absolute_and_malformed_cookies_do_not_affect_it(path, monkeypatch):
    sessions.bootstrap(path, "Admin", PASSWORD)
    now = 2_000_000_000
    monkeypatch.setattr(sessions.time, "time", lambda: now)
    token, identity = sessions.sign_in(path, "admin", PASSWORD, previous="invalid")
    for invalid in (None, "", 123, b"bytes", "x" * 4096, token + "\n", "é" * 43, "z" * 43):
        assert sessions.current(path, invalid) is None
        sessions.sign_out(path, invalid)
    now += 43_199
    assert sessions.current(path, token) == identity
    now += 1
    assert sessions.current(path, token) is None


def test_duplicate_enrollment_cannot_replace_the_administrator(path):
    admin = sessions.bootstrap(path, "admin", PASSWORD)
    with pytest.raises(sqlite3.IntegrityError), connect(path) as db:
        duplicate = records.create_account(db, "Duplicate")
        sessions.enroll(db, duplicate, "ADMIN", PASSWORD + "!")
    with connect(path) as db:
        assert [r[0] for r in db.execute("SELECT id FROM accounts")] == [admin]
    _, identity = sessions.sign_in(path, "admin", PASSWORD)
    assert identity["id"] == admin and identity["admin"] is True


def test_sign_in_rechecks_credentials_after_derivation(path, monkeypatch):
    sessions.bootstrap(path, "admin", PASSWORD)
    derive = sessions._derive

    def rotate_during_verification(secret, salt):
        result = derive(secret, salt)
        # Another writer must be able to replace a credential during a slow
        # check. The old password must then be insufficient to start a session.
        with connect(path) as db:
            db.execute("UPDATE credentials SET verifier = ?", (bytes(32),))
        return result

    monkeypatch.setattr(sessions, "_derive", rotate_during_verification)
    with pytest.raises(PermissionError):
        sessions.sign_in(path, "admin", PASSWORD)
    with connect(path) as db:
        assert db.execute("SELECT count(*) FROM sessions").fetchone()[0] == 0


def test_invalid_sign_in_inputs_are_generic_failures(path):
    for login, password in (("missing", None), (None, PASSWORD), ("bad login", PASSWORD), ("x", "short")):
        with pytest.raises(PermissionError, match="^invalid login or password$"):
            sessions.sign_in(path, login, password)
