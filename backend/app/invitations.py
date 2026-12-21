"""One-use invitations. The caller supplies a catalog transaction and authenticated actor."""
from __future__ import annotations

import hashlib
import re
import secrets
import sqlite3
import time

from . import records, sessions

TTL_SECONDS = 7 * 24 * 60 * 60
_DENIED = "invitation unavailable"


def _authorize(
    db: sqlite3.Connection, issuer_id: str, login: str, project_id: str | None
) -> sqlite3.Row | None:
    """Recheck both sides at acceptance. Ownership, admin rights and memberships can change."""
    issuer = db.execute("SELECT admin FROM credentials WHERE account_id = ?", (issuer_id,)).fetchone()
    if issuer is None:
        raise PermissionError(_DENIED)
    if project_id is None:
        if not issuer["admin"]:
            raise PermissionError(_DENIED)
    elif not db.execute(
        "SELECT 1 FROM projects WHERE id = ? AND owner_id = ?", (project_id, issuer_id)
    ).fetchone():
        raise PermissionError(_DENIED)

    target = db.execute(
        "SELECT a.id, a.kind FROM accounts a JOIN credentials c ON a.id = c.account_id WHERE c.login = ?",
        (login,),
    ).fetchone()
    if target is not None:
        if target["id"] == issuer_id or (project_id is None and target["kind"] == "full"):
            raise PermissionError(_DENIED)
        if db.execute(
            "SELECT 1 FROM memberships WHERE project_id = ? AND account_id = ?", (project_id, target["id"])
        ).fetchone():
            raise PermissionError(_DENIED)
    return target


def issue(
    db: sqlite3.Connection, actor_id: str, login: str, *, project_id: str | None = None, role: str | None = None,
) -> str:
    login = sessions.normalize_login(login)
    if project_id is not None or role is not None:
        if not isinstance(project_id, str) or not re.fullmatch(r"[0-9a-f]{32}", project_id):
            raise ValueError("invalid project id")
        if role not in ("editor", "viewer", "listener"):
            raise ValueError("invalid project role")
    _authorize(db, actor_id, login, project_id)
    code = secrets.token_urlsafe(32)
    db.execute(
        "INSERT INTO invitations (digest, issuer_id, login, project_id, role, expires_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (hashlib.sha256(code.encode()).digest(), actor_id, login, project_id, role, int(time.time()) + TTL_SECONDS),
    )
    return code


def redeem(
    db: sqlite3.Connection, code: str, *, actor_id: str | None = None,
    login: str | None = None, password: str | None = None,
) -> dict[str, str | None]:
    if not isinstance(code, str) or not code:
        raise ValueError("invitation code required")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", code):
        raise PermissionError(_DENIED)
    digest = hashlib.sha256(code.encode()).digest()
    invite = db.execute(
        "SELECT issuer_id, login, project_id, role FROM invitations WHERE digest = ? AND expires_at > ?",
        (digest, int(time.time())),
    ).fetchone()
    if invite is None:
        raise PermissionError(_DENIED)

    project_id, role = invite["project_id"], invite["role"]
    target = _authorize(db, invite["issuer_id"], invite["login"], project_id)
    if actor_id is None:
        if login is None or password is None:
            raise ValueError("login and password required")
        if target is not None or sessions.normalize_login(login) != invite["login"]:
            raise PermissionError(_DENIED)
        kind = "full" if project_id is None else "guest"
        # A rejected password must not leave a login-less account even if the
        # caller catches the validation error and retries in this transaction.
        db.execute("SAVEPOINT signup")
        try:
            actor_id = records.create_account(db, invite["login"], kind=kind)
            sessions.enroll(db, actor_id, login, password)
        except Exception:
            db.execute("ROLLBACK TO signup")
            raise
        finally:
            db.execute("RELEASE signup")
    else:
        if login is not None or password is not None:
            raise ValueError("signed-in acceptance requires only the code")
        if target is None or target["id"] != actor_id:
            raise PermissionError(_DENIED)
        kind = target["kind"]
        if project_id is None:
            db.execute("UPDATE accounts SET kind = 'full' WHERE id = ?", (actor_id,))
            kind = "full"

    if project_id is not None:
        db.execute(
            "INSERT INTO memberships (project_id, account_id, role) VALUES (?, ?, ?)",
            (project_id, actor_id, role),
        )
    db.execute("DELETE FROM invitations WHERE digest = ?", (digest,))
    return {"kind": kind, "projectId": project_id, "role": role}
