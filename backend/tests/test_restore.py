"""Restore only to a fresh isolated location. Never publish a live catalog."""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
import stat
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier

import pyrage
import pytest

from app import backup, catalog, records, restore, sessions


@pytest.fixture
def kit(tmp_path, monkeypatch):
    root = tmp_path.resolve()
    private, data, drive, review = (root / name for name in ("private", "data", "drive", "review"))
    for directory in (private, data, data / "audio", data / "voices", drive, review):
        directory.mkdir(mode=0o700)
    path = private / "story.sqlite"
    catalog.migrate(path)
    password = secrets.token_urlsafe(28)
    owner = sessions.bootstrap(path, "admin", password)
    with catalog.connect(path) as db:
        records.create_project(db, owner, "Kept story", project_id="before")
    key = pyrage.x25519.Identity.generate()
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("DATA_DIR", str(data))
    monkeypatch.setenv("STORY_BACKUP_DIR", str(drive))
    monkeypatch.setenv("STORY_BACKUP_RECIPIENT", str(key.to_public()))
    monkeypatch.setattr(backup, "_separate_storage", lambda *_: True)
    success = backup.run("admin", password, create=True)["lastSuccess"]
    archive = drive / success["file"]
    with catalog.connect(path) as db:
        records.create_project(db, owner, "Later work", project_id="later")
    live, saved = path.read_bytes(), archive.read_bytes()
    yield archive, review / "cold", success["sha256"], str(key)
    assert path.read_bytes() == live and archive.read_bytes() == saved
    assert not any(p.name.startswith(".story-") for p in review.iterdir())


def test_restored_catalog_stays_isolated_across_review_and_restart(kit):
    archive, target, digest, identity = kit
    result = restore.run(*kit)
    assert result.keys() == {"status", "snapshotAt", "sha256", "files"}
    assert result["status"] == "isolated" and result["sha256"] == digest
    assert result["files"] == 1 and type(result["snapshotAt"]) is int
    receipt = json.loads((target / "recovery.json").read_bytes())
    assert result.items() <= receipt.items()
    assert receipt["manifest"]["snapshotAt"] == result["snapshotAt"]
    assert identity not in json.dumps(receipt) and str(archive) not in json.dumps(receipt)
    for item in (target, *target.rglob("*")):
        assert not item.is_symlink()
        assert stat.S_IMODE(item.stat().st_mode) == (0o700 if item.is_dir() else 0o600)
    held = target / "private/catalog.sqlite3"
    original = held.read_bytes()
    assert receipt["heldSha256"] == hashlib.sha256(original).hexdigest()
    with closing(sqlite3.connect(held)) as db:
        assert db.execute("PRAGMA application_id").fetchone()[0] == 0x53545231
    with pytest.raises(catalog.CatalogError), catalog.connect(held):
        pytest.fail("Opened a pending recovery for normal use")
    with pytest.raises(catalog.CatalogError):
        catalog.migrate(held)
    for _ in range(2):
        with restore.review(target) as (path, data):
            assert (data / "audio").is_dir() and (data / "voices").is_dir()
            assert not path.is_relative_to(target) and not data.is_relative_to(target)
            with catalog.connect(path) as db:
                assert [r[0] for r in db.execute("SELECT id FROM projects")] == ["before"]
                db.execute("UPDATE projects SET title='review only'")
            (data / "audio" / "example").write_bytes(b"private")
        assert not path.exists() and not data.exists() and held.read_bytes() == original
        assert not list((target / "data/audio").iterdir())
    with pytest.raises(restore.RestoreError):
        restore.run(*kit)
    assert held.read_bytes() == original


@pytest.mark.parametrize("problem", ["key", "invalid", "short", "truncated", "damaged", "wrong", "unencrypted"])
def test_only_exact_encrypted_copy_and_separate_receipt_are_accepted(kit, problem):
    archive, target, digest, identity = kit
    raw = archive.read_bytes()
    if problem == "wrong":
        digest = "0" * 64
    elif problem == "short":
        digest = digest[:16]
    elif problem == "key":
        identity = str(pyrage.x25519.Identity.generate())
    elif problem == "invalid":
        identity = "invalid"
    else:
        archive = archive.with_name("broken")
        if problem == "truncated":
            raw = raw[:-8]
        elif problem == "unencrypted":
            raw = pyrage.decrypt(raw, [pyrage.x25519.Identity.from_str(identity)])
        else:
            raw = raw[:-1] + bytes([raw[-1] ^ 1])
        archive.write_bytes(raw)
        digest = hashlib.sha256(raw).hexdigest()
    with pytest.raises(restore.RestoreError) as error:
        restore.run(archive, target, digest, identity)
    assert not target.exists() and not list(target.parent.iterdir())
    assert str(archive) not in str(error.value) and identity not in str(error.value)


@pytest.mark.parametrize("problem", ["existing", "empty", "linked", "hardlink", "dangling", "alias",
                                      "shared", "relative", "configured", "fifo"])
def test_protect_existing_paths_and_require_private_destination(kit, problem, monkeypatch):
    archive, target, digest, identity = kit
    parent = target.parent
    if problem in ("existing", "empty"):
        target.mkdir(mode=0o700)
        if problem == "existing":
            (target / "catalog.sqlite3").write_bytes(b"keep")
    elif problem in ("linked", "hardlink", "fifo"):
        name = archive.with_name("other")
        if problem == "linked":
            name.symlink_to(archive)
        elif problem == "hardlink":
            name.hardlink_to(archive)
        else:
            os.mkfifo(name)
        archive = name
    elif problem == "dangling":
        target.symlink_to(parent / "missing")
    elif problem == "alias":
        other = parent.with_name("alias")
        other.symlink_to(parent)
        target = other / "cold"
    elif problem == "relative":
        monkeypatch.chdir(parent)
        target = target.relative_to(parent)
    elif problem == "configured":
        monkeypatch.setenv("DATA_DIR", str(parent))
    elif problem == "shared":
        parent.chmod(0o755)
    before = sorted(p.name for p in parent.iterdir())
    with pytest.raises(restore.RestoreError):
        restore.run(archive, target, digest, identity)
    assert sorted(p.name for p in parent.iterdir()) == before
    if problem == "existing":
        assert (target / "catalog.sqlite3").read_bytes() == b"keep"


@pytest.mark.parametrize("problem", ["hold", "database", "marker", "file", "alias", "missing",
                                      "receipt", "unexpected", "boolean", "digest", "type"])
def test_review_revalidates_the_held_copy(kit, problem):
    target = kit[1]
    restore.run(*kit)
    database = target / "private/catalog.sqlite3"
    marker = target / "recovery.json"
    receipt = json.loads(marker.read_bytes())
    if problem == "database":
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("UPDATE projects SET title='Unexpected'")
    elif problem == "hold":
        with closing(sqlite3.connect(database)) as db, db:
            db.execute(f"PRAGMA application_id={catalog._APPLICATION_ID}")
        receipt["heldSha256"] = hashlib.sha256(database.read_bytes()).hexdigest()
    elif problem == "receipt":
        receipt["sha256"] = "0" * 64
    elif problem == "unexpected":
        receipt["other"] = 1
    elif problem == "boolean":
        receipt["files"] = True
    elif problem == "type":
        receipt["snapshotAt"] = float(receipt["snapshotAt"])
    elif problem == "digest":
        del receipt["manifest"]["files"][0]["sha256"]
    elif problem == "marker":
        receipt["snapshotAt"] += 1
    elif problem == "missing":
        marker.unlink()
    elif problem == "alias":
        marker.rename(target.parent / "marker")
        marker.symlink_to(target.parent / "marker")
    else:
        (target / "data/voices/extra.wav").write_bytes(b"unused")
    if problem in ("hold", "receipt", "unexpected", "boolean", "digest", "type", "marker"):
        if problem != "receipt":
            del receipt["receiptSha256"]
            raw = json.dumps(receipt, sort_keys=True, separators=(",", ":")).encode()
            receipt["receiptSha256"] = hashlib.sha256(raw).hexdigest()
        marker.write_text(json.dumps(receipt))
    with pytest.raises(restore.RestoreError), restore.review(target):
        pytest.fail("Reviewed a changed copy")


def test_interrupted_install_has_no_completion_record(kit, monkeypatch):
    target = kit[1]
    rename = os.rename

    def interrupt(source, dest, **kwargs):
        if dest == "recovery.json":
            raise OSError
        rename(source, dest, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "rename", interrupt)
        with pytest.raises(restore.RestoreError):
            restore.run(*kit)
    assert target.exists() and not (target / "recovery.json").exists()
    with pytest.raises(restore.RestoreError), restore.review(target):
        pytest.fail("Reviewed an incomplete installation")
    with pytest.raises(catalog.CatalogError):
        catalog.migrate(target / "private/catalog.sqlite3")
    with pytest.raises(restore.RestoreError):
        restore.run(*kit)


def test_one_of_two_simultaneous_restores_can_claim_the_target(kit):
    gate = Barrier(2)

    def attempt(_):
        gate.wait(timeout=10)
        try:
            return restore.run(*kit)["status"]
        except restore.RestoreError:
            return "rejected"

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(attempt, (0, 1))) == ["isolated", "rejected"]
    with restore.review(kit[1]) as (path, _), catalog.connect(path) as db:
        assert db.execute("SELECT count(*) FROM projects").fetchone()[0] == 1


def test_refuse_unverified_content_and_cleanup_interrupted_scratch(kit, monkeypatch):
    def stop(*args):
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(restore.restore_checks, "verify", stop)
        with pytest.raises(KeyboardInterrupt):
            restore.run(*kit)
    assert not list(kit[1].parent.iterdir())
    restore.run(*kit)
    with pytest.raises(KeyboardInterrupt), restore.review(kit[1]) as (path, _):
        raise KeyboardInterrupt
    assert not path.exists()


def test_cli_uses_hidden_identity_and_reports_only_the_outcome(kit, capsys, monkeypatch):
    archive, target, digest, identity = kit
    args = [str(archive), str(target), "--sha256", digest]
    with pytest.raises(SystemExit):
        restore.main(args[:2])
    capsys.readouterr()
    monkeypatch.setattr(restore, "getpass", lambda _: "invalid")
    assert restore.main(args) == 1
    output = capsys.readouterr()
    assert not output.out and output.err == "Recovery failed. Check the archive, receipt, identity and destination.\n"
    monkeypatch.setattr(restore, "getpass", lambda _: identity)
    assert restore.main(args) == 0
    output = capsys.readouterr()
    assert not output.err and identity not in output.out and str(archive) not in output.out
    assert json.loads(output.out)["status"] == "isolated"
