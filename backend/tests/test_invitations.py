"""Invitation scope, single use, and authorization at the time of acceptance."""
from __future__ import annotations

import hashlib
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import invitations, records, sessions
from app.catalog import connect, migrate

PASSWORD = "a test password"


@pytest.fixture
def path(tmp_path):
    path = tmp_path / "catalog.db"
    migrate(path)
    return path


@pytest.fixture
def admin(path):
    return sessions.bootstrap(path, "admin", PASSWORD)


def test_full_invitation_uses_digest_and_allows_a_private_project(path, admin):
    with connect(path) as db:
        code = invitations.issue(db, admin, "Writer.1_X-")
        assert len(code) == 43
        row = db.execute("SELECT digest, login FROM invitations").fetchone()
        assert tuple(row) == (hashlib.sha256(code.encode()).digest(), "writer.1_x-")
    assert code.encode() not in path.read_bytes()

    with connect(path) as db:
        with pytest.raises(PermissionError):
            invitations.redeem(db, code, login="wrong", password=PASSWORD)
        with pytest.raises(ValueError):
            invitations.redeem(db, code, login="writer.1_x-", password="short")
        assert db.execute("SELECT count(*) FROM accounts").fetchone()[0] == 1
        result = invitations.redeem(db, code, login="WRITER.1_X-", password=PASSWORD)
        assert result == {"kind": "full", "projectId": None, "role": None}
        assert db.execute("SELECT count(*) FROM invitations").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM sessions").fetchone()[0] == 0

    _, writer = sessions.sign_in(path, "writer.1_x-", PASSWORD)
    assert writer["kind"] == "full" and writer["admin"] is False
    with connect(path) as db:
        records.create_project(db, writer["id"], "Private story")
        assert db.execute("SELECT owner_id FROM projects").fetchone()[0] == writer["id"]
        assert not db.execute("SELECT 1 FROM memberships").fetchone()
        with pytest.raises(PermissionError):
            invitations.redeem(db, code, actor_id=writer["id"])


def test_guest_accepts_two_projects_then_upgrades_without_losing_either(path, admin):
    with connect(path) as db:
        a = records.create_project(db, admin, "First")
        b = records.create_project(db, admin, "Second")
        first = invitations.issue(db, admin, "reader", project_id=a, role="editor")
        second = invitations.issue(db, admin, "Reader", project_id=b, role="listener")
        assert invitations.redeem(db, first, login="reader", password=PASSWORD) == {
            "kind": "guest", "projectId": a, "role": "editor"
        }
    _, reader = sessions.sign_in(path, "reader", PASSWORD)
    guest = reader["id"]
    assert reader["kind"] == "guest" and reader["admin"] is False
    with connect(path) as db:
        with pytest.raises(PermissionError):
            records.create_project(db, guest, "Unrelated")
        with pytest.raises(PermissionError):
            invitations.issue(db, guest, "elsewhere", project_id=a, role="viewer")
        with pytest.raises(PermissionError):
            invitations.redeem(db, second, actor_id=admin)
        with pytest.raises(PermissionError):
            invitations.redeem(db, second, login="reader", password=PASSWORD + "!")
        with pytest.raises(ValueError):
            invitations.redeem(db, second, actor_id=guest, login="reader", password=PASSWORD)
        assert invitations.redeem(db, second, actor_id=guest) == {
            "kind": "guest", "projectId": b, "role": "listener"
        }
        full = invitations.issue(db, admin, "reader")
        assert invitations.redeem(db, full, actor_id=guest)["kind"] == "full"
        records.create_project(db, guest, "Now private")
        assert {tuple(r) for r in db.execute("SELECT project_id, account_id, role FROM memberships")} == {
            (a, guest, "editor"), (b, guest, "listener")
        }
    _, upgraded = sessions.sign_in(path, "reader", PASSWORD)
    assert upgraded == {**reader, "kind": "full"}


def test_only_the_owner_can_invite_and_cannot_replace_an_existing_role(path, admin):
    with connect(path) as db:
        owner = records.create_account(db, "Artist")
        sessions.enroll(db, owner, "artist", PASSWORD)
        project = records.create_project(db, owner, "An artist's story")
        with pytest.raises(PermissionError):
            invitations.issue(db, owner, "new")
        with pytest.raises(PermissionError):
            invitations.issue(db, admin, "new", project_id=project, role="editor")
        with pytest.raises(PermissionError):
            invitations.issue(db, owner, "ARTIST", project_id=project, role="editor")
        with pytest.raises(PermissionError):
            invitations.issue(db, admin, "admin")
        read = invitations.issue(db, owner, "admin", project_id=project, role="viewer")
        write = invitations.issue(db, owner, "admin", project_id=project, role="editor")
        assert invitations.redeem(db, read, actor_id=admin) == {
            "kind": "full", "projectId": project, "role": "viewer"
        }
        with pytest.raises(PermissionError):
            invitations.redeem(db, write, actor_id=admin)
        with pytest.raises(PermissionError):
            invitations.issue(db, owner, "admin", project_id=project, role="editor")
        assert db.execute("SELECT role FROM memberships").fetchone()[0] == "viewer"
        assert db.execute("SELECT owner_id FROM projects").fetchone()[0] == owner
        records.create_project(db, admin, "Still full")


def test_invalid_invitation_shapes_are_not_full_invites(path, admin):
    with connect(path) as db:
        project = records.create_project(db, admin, "First")
        for kwargs in ({"role": "viewer"}, {"project_id": project},
                       {"project_id": project, "role": "owner"}, {"project_id": "", "role": "editor"}):
            with pytest.raises(ValueError):
                invitations.issue(db, admin, "other", **kwargs)
        for login in ("x" * 65, "user\n", "a b", "K", "", None):
            with pytest.raises(ValueError):
                invitations.issue(db, admin, login)
        for code in ("no-such-code", "a" * 43):
            with pytest.raises(PermissionError):
                invitations.redeem(db, code, actor_id=admin)
        assert not db.execute("SELECT 1 FROM invitations").fetchone()


def test_issuer_must_still_have_authority_at_redemption(path, admin):
    with connect(path) as db:
        another = records.create_account(db, "New owner")
        project = records.create_project(db, admin, "Transfer")
        full = invitations.issue(db, admin, "new")
        single = invitations.issue(db, admin, "new", project_id=project, role="viewer")
        db.execute("UPDATE credentials SET admin = 0 WHERE account_id = ?", (admin,))
        db.execute("UPDATE projects SET owner_id = ? WHERE id = ?", (another, project))
        for code in (full, single):
            with pytest.raises(PermissionError):
                invitations.redeem(db, code, login="new", password=PASSWORD)
        assert db.execute("SELECT count(*) FROM accounts").fetchone()[0] == 2
        assert not db.execute("SELECT 1 FROM memberships").fetchone()


def test_seven_day_expiry_boundary(path, admin, monkeypatch):
    now = 2_000_000_000
    monkeypatch.setattr(invitations.time, "time", lambda: now)
    with connect(path) as db:
        before = invitations.issue(db, admin, "before")
        expired = invitations.issue(db, admin, "expired")
        now += 7 * 86400 - 1
        invitations.redeem(db, before, login="before", password=PASSWORD)
        now += 1
        with pytest.raises(PermissionError):
            invitations.redeem(db, expired, login="expired", password=PASSWORD)


def test_interrupted_redemption_can_be_retried_once_across_connections(path, admin):
    with connect(path) as db:
        project = records.create_project(db, admin, "Race")
        code = invitations.issue(db, admin, "guest", project_id=project, role="editor")
    with pytest.raises(RuntimeError, match="interrupt"), connect(path) as db:
        invitations.redeem(db, code, login="guest", password=PASSWORD)
        raise RuntimeError("interrupt")

    ready = Barrier(2)

    def accept(_):
        ready.wait(timeout=5)
        try:
            with connect(path) as db:
                invitations.redeem(db, code, login="guest", password=PASSWORD)
        except PermissionError:
            return False
        return True

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(accept, range(2))) == [False, True]
    with connect(path) as db:
        assert db.execute("SELECT count(*) FROM accounts").fetchone()[0] == 2
        assert db.execute("SELECT count(*) FROM memberships").fetchone()[0] == 1
        assert not db.execute("SELECT 1 FROM invitations").fetchone()
