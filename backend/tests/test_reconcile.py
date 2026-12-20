"""Recovery applies known losses only to a new isolated derivative."""
from __future__ import annotations

import hashlib
import json
import secrets
from pathlib import Path
from types import SimpleNamespace

import pyrage
import pytest

from app import backup, catalog, grants, lifecycle, purge, reconcile, records, restore, sessions


def _files(folder):
    return {p.relative_to(folder): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in folder.rglob("*") if p.is_file()}


@pytest.fixture
def kit(tmp_path, monkeypatch):
    base = tmp_path.resolve()
    server, data, drive, dest = [base / name for name in ("server", "data", "drive", "review")]
    for folder in (server, data, data / "audio", data / "voices", drive, dest):
        folder.mkdir(mode=0o700)
    path, source, target = server / "story.db", dest / "held", dest / "restricted"
    catalog.migrate(path)
    secret = secrets.token_urlsafe(28)
    owner = sessions.bootstrap(path, "operator", secret)
    with catalog.connect(path) as db:
        editor = records.create_account(db, "Editor")
        records.create_device(db, editor)
        sessions.enroll(db, editor, "editor", secrets.token_urlsafe(28))
        for key in ("deleted", "kept", "suspended"):
            records.create_project(db, owner, "Private project " + key, project_id=key)
        db.execute("INSERT INTO memberships VALUES ('kept',?,'editor')", (editor,))
        for permission in ("offline", "copy"):
            grants.change(db, owner, "kept", account_id=editor, permission=permission, enabled=True)
    session, _ = sessions.sign_in(path, "operator", secret)
    key = pyrage.x25519.Identity.generate()
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("DATA_DIR", str(data))
    monkeypatch.setenv("STORY_BACKUP_DIR", str(drive))
    monkeypatch.setenv("STORY_BACKUP_RECIPIENT", str(key.to_public()))
    monkeypatch.setattr(backup, "_separate_storage", lambda *_: True)
    record = backup.run("operator", secret, create=True)["lastSuccess"]
    digest = record["sha256"]
    report = restore.run(drive / record["file"], source, digest, str(key))
    start = report["snapshotAt"]
    with catalog.connect(path) as db:
        lifecycle.change(db, owner, "deleted", "trash", 0)
        purge.delete(db, owner, "deleted", 1)
        lifecycle.change(db, owner, "suspended", "trash", 0)
        grants.change(db, owner, "kept", account_id=editor, permission="offline", enabled=False)
        records.create_project(db, owner, "Later story", project_id="later")
        db.execute("UPDATE projects SET title='After backup' WHERE id='kept'")

    # Use a fixed clock for the declared gap so a slow runner cannot change the expected result.
    monkeypatch.setattr(reconcile, "_now", lambda: start + 5010)
    before = [_files(folder) for folder in (source, server, drive)]
    yield SimpleNamespace(dest=dest, path=path, source=source, target=target, digest=digest, token=session,
                          start=start, args=(source, target, digest, start + 5000),
                          opts=dict(evidence=path, as_of=start + 2000, login="operator", password=secret))
    assert before == [_files(folder) for folder in (source, server, drive)]
    assert not any(p.name.startswith(".story-") for p in dest.iterdir())


def test_restore_twice_with_known_removals_and_no_stale_access(kit):
    reports = []
    for n in range(2):
        dest = kit.dest / f"restricted-{n}"
        report = reconcile.run(kit.source, dest, kit.digest, kit.start + 5000, **kit.opts)
        reports.append(report)
        assert report == {
            "status": "restricted", "reviewRequired": True, "snapshotAt": kit.start, "gapMs": 5000,
            "lossAt": kit.start + 5000, "evidenceAt": kit.start + 2000, "uncheckedMs": 3000,
            "sha256": kit.digest, "files": 1, "blockedLogins": 2,
            "removed": {"deletedProjects": 1, "newTombstones": 1, "suspendedProjects": 1, "memberships": 0,
                        "editorGrants": 1, "voiceGrants": 0, "mixes": 0, "uncertainProjects": 0},
        }
        stored = json.loads((dest / "recovery.json").read_bytes())
        assert report.items() <= stored.items()
        assert kit.opts["password"] not in json.dumps(stored)
        with pytest.raises(catalog.CatalogError), catalog.connect(dest / "private/catalog.sqlite3"):
            pytest.fail("Opened a restricted catalog")
        with restore.review(dest) as (path, data):
            assert sessions.current(path, kit.token) is None
            with pytest.raises(PermissionError):
                sessions.sign_in(path, "operator", kit.opts["password"])
            with catalog.connect(path) as db:
                assert records.deleted(db, "deleted")
                assert lifecycle.state(db, "suspended")[0] == "trash"
                assert dict(db.execute("SELECT id,title FROM projects")) == {
                    "kept": "Private project kept", "suspended": "Private project suspended",
                }
                assert [r[0] for r in db.execute("SELECT permission FROM editor_grants")] == ["copy"]
                assert not db.execute("SELECT 1 FROM devices").fetchone()
            assert not _files(data)
    assert reports[0] == reports[1]
    with restore.review(kit.source) as (path, _), catalog.connect(path) as db:
        assert not records.deleted(db, "deleted") and db.execute("SELECT count(*) FROM devices").fetchone()[0] == 1
    with pytest.raises(reconcile.ReconcileError):
        reconcile.run(dest, kit.target, kit.digest, kit.start + 5000, **kit.opts)
    assert not kit.target.exists()


def test_no_evidence_suspends_all_sharing_without_guessing_deletions(kit):
    report = reconcile.run(*kit.args)
    assert report["status"] == "restricted" and report["reviewRequired"] is True
    assert report["uncheckedMs"] == report["gapMs"] == 5000 and report["evidenceAt"] is None
    assert report["removed"]["uncertainProjects"] == 3 and report["removed"]["deletedProjects"] == 0
    with restore.review(kit.target) as (path, _), catalog.connect(path) as db:
        assert db.execute("SELECT count(*) FROM projects").fetchone()[0] == 3
        assert not db.execute("SELECT 1 FROM memberships").fetchone()
        assert not db.execute("SELECT 1 FROM editor_grants").fetchone()
        assert not db.execute("SELECT 1 FROM devices").fetchone()


@pytest.mark.parametrize("case", ["digest", "early", "future", "float", "stale", "beyond", "typed",
                                  "login", "secret", "as_of", "evidence", "missing", "denied", "occupied",
                                  "overlap", "marker", "relative"])
def test_inconsistent_request_never_publishes_a_recovery(kit, case):
    src, target, digest, loss = kit.args
    opts = dict(kit.opts)
    if case == "digest":
        digest = "0" * 64
    elif case == "early":
        loss = kit.start - 1
        opts.clear()
    elif case == "future":
        loss += 11
    elif case == "float":
        loss = float(loss)
    elif case == "stale":
        opts["as_of"] = kit.start
    elif case == "beyond":
        opts["as_of"] = loss + 1
    elif case == "typed":
        opts["as_of"] = float(loss)
    elif case in ("login", "secret", "as_of", "evidence"):
        del opts["password" if case == "secret" else case]
    elif case == "missing":
        opts["evidence"] = kit.dest / "unavailable"
    elif case == "denied":
        opts["password"] = "invalid"
    elif case == "occupied":
        target.mkdir(mode=0o700)
    elif case == "overlap":
        target = src / "private" / "new"
    elif case == "relative":
        src = Path(src.name)
    elif case == "marker":
        src = kit.dest / "empty"
        src.mkdir(mode=0o700)

    with pytest.raises(reconcile.ReconcileError) as failure:
        reconcile.run(src, target, digest, loss, **opts)
    assert str(kit.dest) not in str(failure.value) and kit.opts["password"] not in str(failure.value)
    assert (target.exists() and not list(target.iterdir())) if case == "occupied" else not target.exists()


@pytest.mark.parametrize("case", ["gap", "loss", "unknown", "evidence", "blocked", "bool", "count", "hold", "extra"])
def test_review_rejects_inconsistent_restriction_report(kit, case):
    reconcile.run(*kit.args, **kit.opts)
    marker = kit.target / "recovery.json"
    receipt = json.loads(marker.read_bytes())
    del receipt["receiptSha256"]
    if case == "gap":
        receipt["gapMs"] += 1
    elif case == "loss":
        receipt["lossAt"] = float(receipt["lossAt"])
    elif case == "unknown":
        receipt["uncheckedMs"] += 1
    elif case == "evidence":
        receipt["evidenceAt"] = receipt["snapshotAt"]
        receipt["uncheckedMs"] = receipt["gapMs"]
    elif case == "blocked":
        receipt["blockedLogins"] = 0
    elif case == "bool":
        receipt["reviewRequired"] = 1
    elif case == "count":
        receipt["removed"]["memberships"] = True
    elif case == "hold":
        receipt["status"] = "isolated"
    else:
        receipt["extra"] = True
    receipt["receiptSha256"] = restore._checksum(receipt)
    marker.write_text(json.dumps(receipt))
    with pytest.raises(restore.RestoreError), restore.review(kit.target):
        pytest.fail("Accepted an inconsistent reconciliation report")


@pytest.mark.parametrize("case", ["logins", "uncertain", "approval", "deletions"])
def test_restriction_record_has_to_match_the_review_catalog(kit, case):
    reconcile.run(*kit.args, **(kit.opts if case == "approval" else {}))
    marker = kit.target / "recovery.json"
    receipt = json.loads(marker.read_bytes())
    del receipt["receiptSha256"]
    if case == "logins":
        receipt["blockedLogins"] += 1
    elif case == "uncertain":
        receipt["removed"]["uncertainProjects"] -= 1
    elif case == "approval":
        # Reclassifying a selective recovery as a blanket suspension
        # would mislead the operator about the retained grants.
        receipt["evidenceAt"] = None
        receipt["uncheckedMs"] = receipt["gapMs"]
        receipt["removed"].update(uncertainProjects=2, deletedProjects=0, newTombstones=0, suspendedProjects=0)
    else:
        receipt["removed"].update(deletedProjects=1, newTombstones=1)
    receipt["receiptSha256"] = restore._checksum(receipt)
    marker.write_text(json.dumps(receipt))
    with pytest.raises(restore.RestoreError), restore.review(kit.target):
        pytest.fail("Accepted a report inconsistent with the recovery catalog")


def test_declared_evidence_cutoff_cannot_predate_a_deletion(kit, tmp_path):
    import shutil
    import sqlite3
    from contextlib import closing
    other = tmp_path.resolve() / "later.sqlite"
    shutil.copyfile(kit.path, other)
    with closing(sqlite3.connect(other)) as db, db:
        db.execute("UPDATE deleted_projects SET deleted_at=?", (kit.opts["as_of"] // 1000 + 1,))
    with pytest.raises(reconcile.ReconcileError):
        reconcile.run(*kit.args, **{**kit.opts, "evidence": other})
    assert not kit.target.exists()


def test_interruption_during_rebuild_leaves_input_and_empty_destination(kit, monkeypatch):
    def stop(*args, **kwargs):
        raise KeyboardInterrupt
    monkeypatch.setattr(reconcile.backup_snapshot, "capture", stop)
    with pytest.raises(KeyboardInterrupt):
        reconcile.run(*kit.args, **kit.opts)
    assert not kit.target.exists()


def test_command_refuses_implicit_fallback_and_prompts_privately(kit, capsys, monkeypatch):
    args = [str(kit.source), str(kit.target), "--sha256", kit.digest, "--loss-at", str(kit.args[-1])]
    with pytest.raises(SystemExit):
        reconcile.main(args)
    with pytest.raises(SystemExit):
        reconcile.main([*args, "--evidence", str(kit.path)])
    capsys.readouterr()
    prompts = []
    monkeypatch.setattr(reconcile, "getpass", lambda message: prompts.append(message) or kit.opts["password"])
    options = ["--evidence", str(kit.path), "--as-of", str(kit.opts["as_of"]), "--admin", "operator"]
    assert reconcile.main(args + options) == 0
    assert len(prompts) == 1
    result = capsys.readouterr()
    assert json.loads(result.out)["status"] == "restricted" and not result.err
    assert kit.opts["password"] not in result.out and str(kit.source) not in result.out
    assert reconcile.main(args + options) == 1
    result = capsys.readouterr()
    assert not result.out and result.err == "Reconciliation failed. Check the source, evidence, times and destination.\n"
    args[1] = str(kit.dest / "unknown")
    assert reconcile.main([*args, "--no-evidence"]) == 0
    assert json.loads(capsys.readouterr().out)["evidenceAt"] is None and len(prompts) == 2
