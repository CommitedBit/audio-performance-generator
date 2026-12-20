"""Local credentials and opaque, server-revocable browser sessions."""
from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import sqlite3
import time
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from pathlib import Path
from typing import TypedDict

from .catalog import connect
from .records import create_account

TTL_SECONDS = 43_200
_DENIED = "invalid login or password"


class Identity(TypedDict):
    id: str
    name: str
    kind: str
    admin: bool


def _identity(row: sqlite3.Row) -> Identity:
    return {"id": row["id"], "name": row["name"], "kind": row["kind"], "admin": bool(row["admin"])}


def normalize_login(login: str) -> str:
    if not isinstance(login, str) or not re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", login):
        raise ValueError("login must contain 1–64 ASCII letters, digits, dots, underscores or hyphens")
    return login.lower()


def _validate(login: str, password: str) -> tuple[str, bytes]:
    login = normalize_login(login)
    if not isinstance(password, str) or not 15 <= len(password) <= 128:
        raise ValueError("password must contain 15–128 characters")
    return login, password.encode("utf-8")


def _derive(secret: bytes, salt: bytes) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", secret, salt, 600_000)


def _credentials(login: str, password: str) -> tuple[str, bytes, bytes]:
    login, secret = _validate(login, password)
    salt = secrets.token_bytes(16)
    return login, salt, _derive(secret, salt)


def bootstrap(path: Path, login: str, password: str) -> str:
    """Only the installer may create the first account and grant administrator access."""
    login, salt, verifier = _credentials(login, password)
    with connect(path) as db:
        if db.execute("SELECT 1 FROM accounts UNION ALL SELECT 1 FROM credentials LIMIT 1").fetchone():
            raise PermissionError("initial setup has already completed")
        account_id = create_account(db, login)
        db.execute(
            "INSERT INTO credentials (account_id, login, salt, verifier, admin) VALUES (?, ?, ?, ?, 1)",
            (account_id, login, salt, verifier),
        )
    return account_id


def enroll(db: sqlite3.Connection, account_id: str, login: str, password: str) -> None:
    """Attach a non-admin login in the caller's account creation transaction."""
    login, salt, verifier = _credentials(login, password)
    db.execute(
        "INSERT INTO credentials (account_id, login, salt, verifier, admin) VALUES (?, ?, ?, ?, 0)",
        (account_id, login, salt, verifier),
    )


def _digest(token: str | None) -> bytes | None:
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
        return None
    return hashlib.sha256(token.encode("ascii")).digest()


def _lookup(db: sqlite3.Connection, login: str) -> sqlite3.Row | None:
    return db.execute(
        "SELECT a.id, a.name, a.kind, c.login, c.admin, c.salt, c.verifier "
        "FROM credentials c JOIN accounts a ON a.id = c.account_id WHERE c.login = ?", (login,)
    ).fetchone()


def _authenticate(path: Path, login: str, password: str) -> sqlite3.Row:
    try:
        login, secret = _validate(login, password)
    except ValueError:
        raise PermissionError(_DENIED) from None

    with connect(path, read_only=True) as db:
        row = _lookup(db, login)
    # Unknown logins still pay for a full derivation and comparison.
    salt, verifier = (row["salt"], row["verifier"]) if row else (bytes(16), bytes(32))
    if not hmac.compare_digest(_derive(secret, salt), verifier) or row is None:
        raise PermissionError(_DENIED)
    return row


def administrator(
    path: Path, login: str, password: str,
) -> Callable[[], AbstractContextManager[tuple[sqlite3.Connection, int]]]:
    """Recheck the administrator at each cutoff without issuing a browser session."""
    row = _authenticate(path, login, password)
    if not row["admin"] or row["kind"] != "full":
        raise PermissionError(_DENIED)

    @contextmanager
    def snapshot() -> Iterator[tuple[sqlite3.Connection, int]]:
        cutoff = time.time_ns() // 1_000_000
        with connect(path, read_only=True) as db:
            if _lookup(db, row["login"]) != row:
                raise PermissionError(_DENIED)
            yield db, cutoff

    return snapshot


def sign_in(
    path: Path, login: str, password: str, previous: str | None = None,
) -> tuple[str, Identity]:
    row = _authenticate(path, login, password)
    login = row["login"]

    token = secrets.token_urlsafe(32)
    with connect(path) as db:
        # The password check ran outside the writer lock. Credentials may
        # have been replaced while it ran.
        if _lookup(db, login) != row:
            raise PermissionError(_DENIED)
        now = int(time.time())
        db.execute("DELETE FROM sessions WHERE digest = ? OR expires_at <= ?", (_digest(previous), now))
        db.execute(
            "INSERT INTO sessions (digest, account_id, expires_at) VALUES (?, ?, ?)",
            (_digest(token), row["id"], now + TTL_SECONDS),
        )
    return token, _identity(row)


def current(path: Path, raw_token: str | None) -> Identity | None:
    if raw_token is None:
        return None
    with connect(path) as db:
        return current_in(db, raw_token)


def current_in(db: sqlite3.Connection, raw_token: str | None) -> Identity | None:
    """Check a cookie under the same writer lock as the operation it authorizes."""
    digest = _digest(raw_token)
    if digest is None:
        return None
    row = db.execute(
        "SELECT a.id, a.name, a.kind, c.admin FROM sessions s "
        "JOIN credentials c ON c.account_id = s.account_id JOIN accounts a ON a.id = s.account_id "
        "WHERE s.digest = ? AND s.expires_at > ?", (digest, int(time.time()))
    ).fetchone()
    return _identity(row) if row else None


def sign_out(path: Path, raw_token: str | None) -> None:
    digest = _digest(raw_token)
    if digest is not None:
        with connect(path) as db:
            db.execute("DELETE FROM sessions WHERE digest = ?", (digest,))
