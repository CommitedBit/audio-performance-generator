"""Project access follows the current membership, even after a grant was issued."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import invitations, records, roles, sessions
from app.catalog import connect, migrate

PASSWORD = "a test password"
ACTIONS = {
    "owner": ["manageMembers", "readTimeline", "editTimeline", "generate", "listen"],
    "editor": ["readTimeline", "editTimeline", "generate", "listen"],
    "viewer": ["readTimeline", "listen"],
    "listener": ["listen"],
}


@pytest.fixture
def story(tmp_path):
    path = tmp_path / "catalog.db"
    migrate(path)
    admin = sessions.bootstrap(path, "admin", PASSWORD)
    with connect(path) as db:
        owner = records.create_account(db, "Author")
        sessions.enroll(db, owner, "author", PASSWORD)
        guest = records.create_account(db, "A reader", kind="guest")
        sessions.enroll(db, guest, "reader", PASSWORD)
        project = records.create_project(db, owner, "First")
        other = records.create_project(db, owner, "Second")
    return path, owner, guest, admin, project, other


def test_actions_and_require_match_only_the_current_story(story):
    path, owner, guest, admin, project, other = story
    with connect(path) as db:
        code = invitations.issue(db, owner, "reader", project_id=project, role="editor")
        invitations.redeem(db, code, actor_id=guest)
        previous = "editor"
        for role, allowed in ACTIONS.items():
            actor = owner if role == "owner" else guest
            if role in ("viewer", "listener"):
                roles.change(db, owner, project, account_id=guest, previous_role=previous, role=role)
                previous = role
            assert roles.actions(role) == allowed
            roles.actions(role).append("extra")
            for action in [*ACTIONS["owner"], "extra", None, []]:
                if action in allowed:
                    assert roles.require(db, actor, project, action) == role
                else:
                    with pytest.raises(PermissionError):
                        roles.require(db, actor, project, action)

        for unknown in ("admin", None, []):
            assert roles.actions(unknown) == []
        for actor, story_id in (
            (guest, other), (admin, project), ("0" * 32, project), (owner, "0" * 32),
            ([], project), (owner, None), (owner, "\ud800"),
        ):
            with pytest.raises(PermissionError):
                roles.require(db, actor, story_id, "listen")


def test_only_owner_can_list_or_change_that_projects_members(story):
    path, owner, guest, admin, project, other = story
    with connect(path) as db:
        for story_id, login, actor, role in (
            (project, "reader", guest, "editor"), (other, "admin", admin, "viewer"),
        ):
            code = invitations.issue(db, owner, login, project_id=story_id, role=role)
            invitations.redeem(db, code, actor_id=actor)
        invitations.issue(db, owner, "pending", project_id=project, role="listener")
        before = db.total_changes
        for actor in (guest, admin):
            with pytest.raises(PermissionError):
                roles.members(db, actor, project)
            with pytest.raises(PermissionError):
                roles.change(db, actor, project, account_id=guest, previous_role="editor", role="viewer")
        for target in (admin, owner, "0" * 32):
            with pytest.raises(PermissionError):
                roles.change(db, owner, project, account_id=target, previous_role="viewer", role="remove")
        for target, previous, new in (
            (guest, "owner", "viewer"), (guest, "editor", "owner"),
            (guest, "editor", []), ("", "editor", "remove"),
        ):
            with pytest.raises(ValueError):
                roles.change(db, owner, project, account_id=target, previous_role=previous, role=new)
        assert db.total_changes == before
        assert roles.members(db, owner, project) == [{"id": guest, "login": "reader", "role": "editor"}]
        assert roles.members(db, owner, other) == [{"id": admin, "login": "admin", "role": "viewer"}]


@pytest.mark.parametrize("new_role", ["listener", "remove"])
def test_change_invalidates_only_competing_grants_and_obeys_transaction(story, new_role):
    path, owner, guest, admin, project, other = story
    with connect(path) as db:
        codes = [
            invitations.issue(db, owner, "Reader", project_id=project, role=role)
            for role in ("editor", "editor", "viewer")
        ]
        separate = invitations.issue(db, owner, "reader", project_id=other, role="viewer")
        upgrade = invitations.issue(db, admin, "reader")
        unrelated = invitations.issue(db, owner, "admin", project_id=project, role="viewer")
        invitations.redeem(db, codes[0], actor_id=guest)

    with pytest.raises(RuntimeError, match="interrupted"), connect(path) as db:
        roles.change(db, owner, project, account_id=guest, previous_role="editor", role=new_role)
        raise RuntimeError("interrupted")

    with connect(path) as db:
        assert db.execute("SELECT count(*) FROM invitations").fetchone()[0] == 5
        assert roles.require(db, guest, project, "generate") == "editor"
        before = db.total_changes
        with pytest.raises(roles.ConflictError):
            roles.change(db, owner, project, account_id=guest, previous_role="viewer", role=new_role)
        assert db.total_changes == before
        roles.change(db, owner, project, account_id=guest, previous_role="editor", role=new_role)
        assert db.execute("SELECT count(*) FROM invitations").fetchone()[0] == 3
        if new_role == "listener":
            assert roles.require(db, guest, project, "listen") == "listener"
            with pytest.raises(PermissionError):
                roles.require(db, guest, project, "readTimeline")
            roles.change(db, owner, project, account_id=guest, previous_role="listener", role="remove")

    with connect(path) as db:
        assert roles.members(db, owner, project) == []
        with pytest.raises(PermissionError):
            roles.require(db, guest, project, "listen")
        for code in codes[1:]:
            with pytest.raises(PermissionError):
                invitations.redeem(db, code, actor_id=guest)
        invitations.redeem(db, separate, actor_id=guest)
        invitations.redeem(db, unrelated, actor_id=admin)
        invitations.redeem(db, upgrade, actor_id=guest)
        assert roles.require(db, guest, other, "readTimeline") == "viewer"
        with pytest.raises(PermissionError):
            roles.require(db, guest, project, "listen")


def test_concurrent_owner_changes_cannot_overwrite_each_other(story):
    path, owner, guest, admin, project, other = story
    with connect(path) as db:
        for story_id in (project, other):
            code = invitations.issue(db, owner, "reader", project_id=story_id, role="viewer")
            invitations.redeem(db, code, actor_id=guest)
        code = invitations.issue(db, owner, "admin", project_id=project, role="viewer")
        invitations.redeem(db, code, actor_id=admin)
    start = Barrier(2)

    def change(new_role):
        start.wait(timeout=5)
        try:
            with connect(path) as db:
                roles.change(db, owner, project, account_id=guest, previous_role="viewer", role=new_role)
            return new_role
        except roles.ConflictError:
            return "stale"

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(change, ("editor", "listener")))
    assert results.count("stale") == 1
    with connect(path) as db:
        winner = roles.require(db, guest, project, "listen")
        assert winner in results
        assert roles.require(db, admin, project, "listen") == "viewer"
        assert roles.require(db, guest, other, "listen") == "viewer"
        roles.change(db, owner, project, account_id=guest, previous_role=winner, role="remove")
        assert roles.require(db, admin, project, "listen") == "viewer"
        assert roles.require(db, guest, other, "listen") == "viewer"
