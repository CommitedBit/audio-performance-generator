"""Only an authenticated administrator can request a new encrypted backup."""
from __future__ import annotations

import hashlib
import io
import json
import os
import secrets
import sqlite3
import stat
import tarfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Event
from types import SimpleNamespace

import pyrage
import pytest

from app import backup, catalog, records, restore, sessions


@pytest.fixture
def server(tmp_path, monkeypatch):
    path = tmp_path / "private" / "story.sqlite"
    path.parent.mkdir(mode=0o700)
    data = tmp_path / "data"
    (data / "audio").mkdir(parents=True)
    (data / "voices").mkdir()
    drive = tmp_path / "external"
    drive.mkdir(mode=0o700)
    identity = pyrage.x25519.Identity.generate()
    monkeypatch.setenv("DATA_DIR", str(data))
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_BACKUP_DIR", str(drive))
    monkeypatch.setenv("STORY_BACKUP_RECIPIENT", str(identity.to_public()))
    password = secrets.token_hex(20)
    catalog.migrate(path)
    sessions.bootstrap(path, "admin", password)
    return path, drive, password, identity


@pytest.fixture
def mounted(server, monkeypatch):
    # The test runner has one filesystem. Exercise the real refusal separately.
    monkeypatch.setattr(backup, "_separate_storage", lambda *_: True)
    return server


EMPTY = {"lastAttempt": None, "lastSuccess": None}


def test_status_and_authentication_cannot_start_a_backup(server):
    path, drive, password, _ = server
    with catalog.connect(path) as db:
        for login, kind in (("owner", "full"), ("guest", "guest")):
            account = records.create_account(db, login, kind=kind)
            sessions.enroll(db, account, login, password)
            if kind == "full":
                records.create_project(db, account, "Private")
    before = path.read_bytes()
    for who in ("guest", "owner", "unknown", "admin"):
        for create in (False, True):
            with pytest.raises(PermissionError):
                backup.run(who, password if who != "admin" else password + "!", create=create)
    assert backup.run("Admin", password) == EMPTY
    assert path.read_bytes() == before and not list(drive.iterdir())
    assert list(path.parent.iterdir()) == [path]


def test_recheck_authority_at_snapshot(server, monkeypatch):
    path, drive, password, _ = server
    derive = sessions._derive

    def revoke(*args):
        with catalog.connect(path) as db:
            db.execute("UPDATE credentials SET admin=0")
        return derive(*args)

    monkeypatch.setattr(sessions, "_derive", revoke)
    with pytest.raises(PermissionError):
        backup.run("admin", password, create=True)
    assert not list(drive.iterdir()) and list(path.parent.iterdir()) == [path]


def test_reject_same_filesystem_including_a_missing_mount(server):
    _, drive, password, _ = server
    result = backup.run("admin", password, create=True)
    assert result["lastAttempt"]["reason"] == "storage"
    assert result["lastSuccess"] is None and not list(drive.iterdir())


@pytest.mark.parametrize("problem", ["alias", "open", "data", "local", "relative", "missing"])
def test_private_existing_destination_only(mounted, monkeypatch, problem):
    path, drive, password, _ = mounted
    target = drive
    if problem == "alias":
        target = drive.with_name("alias")
        target.symlink_to(drive)
    if problem == "open":
        drive.chmod(0o755)
    if problem == "data":
        target = drive.with_name("data") / "copy"
        target.mkdir(mode=0o700)
    if problem == "local":
        target = path.parent
    if problem == "relative":
        monkeypatch.chdir(drive.parent)
        target = drive.relative_to(drive.parent)
    if problem == "missing":
        target = drive / "missing"
    monkeypatch.setenv("STORY_BACKUP_DIR", str(target))
    result = backup.run("admin", password, create=True)
    assert result["lastAttempt"]["reason"] == "storage"
    assert result["lastSuccess"] is None and not list(drive.iterdir())


def test_encrypted_tar_receipt_and_fresh_status(mounted, monkeypatch):
    path, drive, password, identity = mounted
    monkeypatch.setenv("ELEVENLABS_API_KEY", secrets.token_hex(32))
    with catalog.connect(path) as db:
        owner = db.execute("SELECT id FROM accounts").fetchone()[0]
        records.create_project(db, owner, "A private rehearsal")
    before = path.read_bytes()
    report = backup.run("admin", password, create=True)
    success = report["lastSuccess"]
    assert success and success == report["lastAttempt"]
    assert success["status"] == "success" and success["startedAt"] <= success["finishedAt"]
    result = drive / success["file"]
    assert result.name == f"story-{success['id']}.tar.age"
    assert stat.S_IMODE(result.stat().st_mode) == 0o600
    assert list(drive.iterdir()) == [result]
    encrypted = result.read_bytes()
    assert hashlib.sha256(encrypted).hexdigest() == success["sha256"] and len(encrypted) == success["bytes"]
    assert encrypted.startswith(b"age-encryption.org/v1\n")
    assert b"A private rehearsal" not in encrypted and b"SQLite format" not in encrypted
    clear = pyrage.decrypt(encrypted, [identity])
    assert b"A private rehearsal" in clear
    for secret in (password, str(identity), os.environ["ELEVENLABS_API_KEY"]):
        assert secret.encode() not in clear and secret not in json.dumps(report)
    with tarfile.open(fileobj=io.BytesIO(clear)) as archive:
        assert sorted(archive.getnames()) == ["catalog.sqlite3", "manifest.json"]
        assert all(m.isfile() and m.mode == 0o600 for m in archive)
        db = archive.extractfile("catalog.sqlite3").read()
        manifest = json.load(archive.extractfile("manifest.json"))
        assert success["snapshotAt"] == manifest["snapshotAt"]
        assert manifest["files"] == [{"path": "catalog.sqlite3", "bytes": len(db),
                                      "sha256": hashlib.sha256(db).hexdigest()}]
    assert path.read_bytes() == before
    monkeypatch.delenv("STORY_BACKUP_DIR")
    monkeypatch.delenv("STORY_BACKUP_RECIPIENT")
    assert backup.run("admin", password) == report and list(drive.iterdir()) == [result]
    assert not any(p.is_dir() for p in path.parent.iterdir())


def test_cli_reports_snapshot_before_a_later_change_and_publication(mounted, monkeypatch, capsys):
    path, drive, password, identity = mounted
    start = backup.time.time_ns() // 1_000_000
    clock = SimpleNamespace(time_ns=lambda: now * 1_000_000)
    now = start
    monkeypatch.setattr(backup, "time", clock)
    monkeypatch.setattr(sessions, "time", clock)
    monkeypatch.setattr(backup, "getpass", lambda _: password)
    publish = backup._publish

    def ready(*args):
        nonlocal now
        now += 10
        return True

    def late(*args):
        nonlocal now
        now += 20
        with catalog.connect(path) as db:
            owner = db.execute("SELECT id FROM accounts").fetchone()[0]
            records.create_project(db, owner, "After the cutoff")
        now += 30
        return publish(*args)

    monkeypatch.setattr(backup, "_separate_storage", ready)
    monkeypatch.setattr(backup, "_publish", late)
    assert backup.main(["admin", "--create"]) == 0
    report = json.loads(capsys.readouterr().out)
    success = report["lastSuccess"]
    assert report["lastAttempt"] == success
    assert success["startedAt"] == start and success["finishedAt"] == start + 60
    packed = pyrage.decrypt((drive / success["file"]).read_bytes(), [identity])
    with tarfile.open(fileobj=io.BytesIO(packed)) as archive:
        assert b"After the cutoff" not in archive.extractfile("catalog.sqlite3").read()
        manifest = json.load(archive.extractfile("manifest.json"))
    assert success["snapshotAt"] == manifest["snapshotAt"] == start + 10
    assert backup.main(["admin"]) == 0
    assert json.loads(capsys.readouterr().out) == report


@pytest.mark.parametrize("journal", ["DELETE", "WAL"])
def test_snapshot_waits_for_a_catalog_writer_and_dates_the_restored_contents(mounted, monkeypatch, journal):
    path, drive, password, identity = mounted
    ready, locked, starting = Event(), Event(), Event()
    connect = sqlite3.connect

    def observe(*args, **kwargs):
        db = connect(*args, **kwargs)
        db.set_trace_callback(lambda sql: starting.set() if sql.startswith("BEGIN") else None)
        return db

    def available(*args):
        ready.set()
        assert locked.wait(10)
        return True

    with ThreadPoolExecutor(max_workers=1) as pool, monkeypatch.context() as change:
        change.setattr(backup, "_separate_storage", available)
        with closing(connect(path)) as writer, writer:
            assert writer.execute(f"PRAGMA journal_mode={journal}").fetchone()[0] == journal.lower()
            request = pool.submit(backup.run, "admin", password, create=True)
            assert ready.wait(10)
            writer.execute("BEGIN EXCLUSIVE")
            change.setattr(sqlite3, "connect", observe)
            locked.set()
            assert starting.wait(10)
            # The backup has attempted its transaction. Let the real clock
            # advance past that millisecond before writing the included row.
            time.sleep(0.01)
            owner = writer.execute("SELECT id FROM accounts").fetchone()[0]
            records.create_project(writer, owner, "During the wait", project_id="during")
        success = request.result()["lastSuccess"]

    assert success
    target = drive / "isolated"
    restored = restore.run(drive / success["file"], target, success["sha256"], str(identity))
    manifest = json.loads((target / "recovery.json").read_bytes())["manifest"]
    assert restored["snapshotAt"] == manifest["snapshotAt"] == success["snapshotAt"]
    with restore.review(target) as (copy, _), catalog.connect(copy, read_only=True) as db:
        row = db.execute("SELECT updated_at FROM project_activity WHERE project_id='during'").fetchone()
        assert row is not None and row[0] <= success["snapshotAt"]


@pytest.mark.parametrize("journal", ["DELETE", "WAL"])
def test_readonly_catalog_cannot_confirm_a_writer_reservation(mounted, monkeypatch, journal):
    path, drive, password, _ = mounted
    connect = sqlite3.connect

    def readonly(database, *args, **kwargs):
        # Force SQLite's read-only fallback even on CI running as root.
        if database == path.as_uri() + "?mode=rw":
            database = path.as_uri() + "?mode=ro"
        return connect(database, *args, **kwargs)

    with closing(connect(path)) as live:
        assert live.execute(f"PRAGMA journal_mode={journal}").fetchone()[0] == journal.lower()
        before = path.read_bytes()
        version = live.execute("PRAGMA data_version").fetchone()
        good = backup.run("admin", password, create=True)["lastSuccess"]
        assert good
        monkeypatch.setattr(sqlite3, "connect", readonly)
        report = backup.run("admin", password, create=True)
        assert report["lastAttempt"]["status"] == "failed" and report["lastAttempt"]["reason"] == "snapshot"
        assert report["lastSuccess"] == good and list(drive.iterdir()) == [drive / good["file"]]
        assert backup.run("admin", password) == report
        # Neither a successful reservation nor a failed probe may alter live data.
        assert live.execute("PRAGMA data_version").fetchone() == version
        assert path.read_bytes() == before


def test_wal_writer_can_commit_after_the_cutoff_before_copying_starts(mounted, monkeypatch):
    path, drive, password, identity = mounted
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
    capture = backup.backup_snapshot.capture

    def write_then_copy(db, *args, **kwargs):
        with closing(sqlite3.connect(path, timeout=0)) as writer, writer:
            writer.execute("BEGIN IMMEDIATE")
            owner = writer.execute("SELECT id FROM accounts").fetchone()[0]
            records.create_project(writer, owner, "Later WAL commit", project_id="later")
        capture(db, *args, **kwargs)

    monkeypatch.setattr(backup.backup_snapshot, "capture", write_then_copy)
    success = backup.run("admin", password, create=True)["lastSuccess"]
    assert success
    with catalog.connect(path, read_only=True) as db:
        assert db.execute("SELECT id FROM projects").fetchone()[0] == "later"
    packed = pyrage.decrypt((drive / success["file"]).read_bytes(), [identity])
    with tarfile.open(fileobj=io.BytesIO(packed)) as archive:
        assert b"Later WAL commit" not in archive.extractfile("catalog.sqlite3").read()


def test_legacy_success_has_unknown_cutoff_and_read_does_not_rewrite_it(mounted, monkeypatch, capsys):
    path, drive, password, _ = mounted
    monkeypatch.setattr(backup, "getpass", lambda _: password)
    backup.run("admin", password, create=True)
    status = path.with_name(path.name + ".backup.json")
    legacy = json.loads(status.read_bytes())
    for item in legacy.values():
        item.pop("snapshotAt", None)
    status.write_text(json.dumps(legacy))
    before = status.read_bytes()
    assert backup.main(["admin"]) == 0
    assert json.loads(capsys.readouterr().out) == {
        key: {**item, "snapshotAt": None} for key, item in legacy.items()
    }
    assert status.read_bytes() == before
    monkeypatch.delenv("STORY_BACKUP_RECIPIENT")
    assert backup.main(["admin", "--create"]) == 1
    failed = json.loads(capsys.readouterr().out)
    assert "snapshotAt" not in failed["lastAttempt"]
    assert failed["lastSuccess"] == {**legacy["lastSuccess"], "snapshotAt": None}
    assert backup.main(["admin"]) == 0
    assert json.loads(capsys.readouterr().out) == failed
    assert len(list(drive.iterdir())) == 1


def test_changed_staged_cutoff_cannot_publish(mounted, monkeypatch):
    _, drive, password, _ = mounted
    capture = backup.backup_snapshot.capture

    def substitute(db, data, stage, *, cutoff):
        capture(db, data, stage, cutoff=cutoff + 1)

    monkeypatch.setattr(backup.backup_snapshot, "capture", substitute)
    result = backup.run("admin", password, create=True)
    assert result["lastAttempt"]["reason"] == "snapshot"
    assert result["lastSuccess"] is None and not list(drive.iterdir())


def test_clock_step_does_not_replace_an_earlier_success_or_break_status(mounted, monkeypatch):
    _, drive, password, _ = mounted
    good = backup.run("admin", password, create=True)["lastSuccess"]
    saved = drive / good["file"]
    original = saved.read_bytes()
    # A backwards clock during publication can put the end before the cutoff.
    stamps = iter([1_000_000, 0])
    monkeypatch.setattr(backup, "time", SimpleNamespace(time_ns=lambda: next(stamps)))
    result = backup.run("admin", password, create=True)
    failed = result["lastAttempt"]
    assert failed["status"] == "failed" and failed["reason"] == "publish"
    assert "snapshotAt" not in failed and "file" not in failed
    assert result["lastSuccess"] == good
    assert backup.run("admin", password) == result
    # The archive was linked before the clock check. It stays unconfirmed.
    unconfirmed = drive / f"story-{failed['id']}.tar.age"
    assert set(drive.iterdir()) == {saved, unconfirmed}
    assert saved.read_bytes() == original and unconfirmed.is_file()


def test_status_refuses_invalid_success_cutoffs(mounted):
    path, _, password, _ = mounted
    report = backup.run("admin", password, create=True)
    status = path.with_name(path.name + ".backup.json")
    success = report["lastSuccess"]
    for bad in (-1, True, None, "unknown", float(success["startedAt"]),
                success["startedAt"] - 1, success["finishedAt"] + 1):
        success["snapshotAt"] = bad
        status.write_text(json.dumps(report))
        with pytest.raises(ValueError):
            backup._load(status)


@pytest.mark.parametrize("problem", ["recipient", "disk", "corrupt", "collision", "snapshot"])
def test_failed_attempt_preserves_last_success(mounted, monkeypatch, problem):
    path, drive, password, _ = mounted
    good = backup.run("admin", password, create=True)["lastSuccess"]
    saved = drive / good["file"]
    original = saved.read_bytes()
    reason = "publish"

    def fail(*args, **kwargs):
        raise OSError("private failure")

    encrypt = pyrage.encrypt_io

    def partial(reader, writer, recipients):
        writer.write(b"partial")
        fail()

    def damage(reader, writer, recipients):
        encrypt(reader, writer, recipients)
        writer.flush()
        os.pwrite(writer.fileno(), b"!", 5)

    if problem == "recipient":
        reason = "recipient"
        monkeypatch.setenv("STORY_BACKUP_RECIPIENT", "invalid")
    if problem == "disk":
        monkeypatch.setattr(pyrage, "encrypt_io", partial)
    if problem == "corrupt":
        monkeypatch.setattr(pyrage, "encrypt_io", damage)
    if problem == "collision":
        monkeypatch.setattr(backup, "token_hex", lambda n: good["id"])
    if problem == "snapshot":
        reason = "snapshot"
        monkeypatch.setattr(backup.backup_snapshot, "capture", fail)
    report = backup.run("admin", password, create=True)
    assert report["lastAttempt"]["status"] == "failed" and report["lastAttempt"]["reason"] == reason
    assert "snapshotAt" not in report["lastAttempt"] and type(good["snapshotAt"]) is int
    assert report["lastSuccess"] == good and "private failure" not in json.dumps(report)
    assert list(drive.iterdir()) == [saved] and saved.read_bytes() == original
    assert not any(p.is_dir() for p in path.parent.iterdir())
    assert backup.run("admin", password) == report


def test_single_flight_reports_running_and_interrupted(mounted, monkeypatch):
    _, drive, password, _ = mounted
    waiting, release = Event(), Event()

    def pause(*args, **kwargs):
        waiting.set()
        assert release.wait(10)
        raise KeyboardInterrupt

    with monkeypatch.context() as change:
        change.setattr(backup.backup_snapshot, "capture", pause)
        with ThreadPoolExecutor(max_workers=1) as pool:
            request = pool.submit(backup.run, "admin", password, create=True)
            try:
                assert waiting.wait(10)
                active = backup.run("admin", password)
                assert active["lastAttempt"]["status"] == "running" and active["lastSuccess"] is None
                with pytest.raises(BlockingIOError):
                    backup.run("admin", password, create=True)
            finally:
                release.set()
            with pytest.raises(KeyboardInterrupt):
                request.result()
    stopped = backup.run("admin", password)
    assert stopped["lastAttempt"]["status"] == "interrupted" and not list(drive.iterdir())
    assert stopped["lastAttempt"]["id"] == active["lastAttempt"]["id"]
    assert backup.run("admin", password, create=True)["lastSuccess"]


@pytest.mark.parametrize("revoke", [False, True])
def test_fresh_snapshot_after_storage_preparation(mounted, monkeypatch, revoke):
    path, drive, password, identity = mounted
    completed = []

    def available(*args):
        # Storage may take time to respond. Writers must remain free, and
        # changes that commit here must be reflected at the backup cutoff.
        with catalog.connect(path) as db:
            owner = db.execute("SELECT id FROM accounts").fetchone()[0]
            records.create_project(db, owner, "Later work")
            if revoke:
                db.execute("UPDATE credentials SET admin=0")
        completed.append(backup.time.time_ns() // 1_000_000)
        return True

    monkeypatch.setattr(backup, "_separate_storage", available)
    result = backup.run("admin", password, create=True)
    assert completed
    if revoke:
        assert result["lastAttempt"]["status"] == "failed" and not list(drive.iterdir())
    else:
        packed = pyrage.decrypt((drive / result["lastSuccess"]["file"]).read_bytes(), [identity])
        with tarfile.open(fileobj=io.BytesIO(packed)) as archive:
            assert json.load(archive.extractfile("manifest.json"))["snapshotAt"] >= completed[0]
            assert b"Later work" in archive.extractfile("catalog.sqlite3").read()


def test_manifest_bytes_must_reach_the_tar_intact(mounted, monkeypatch):
    _, drive, password, _ = mounted
    add = tarfile.TarFile.addfile

    def corrupt(self, member, stream):
        if member.name == "manifest.json":
            stream = io.BytesIO(b"x" * member.size)
        return add(self, member, stream)

    monkeypatch.setattr(tarfile.TarFile, "addfile", corrupt)
    result = backup.run("admin", password, create=True)
    assert result["lastAttempt"]["status"] == "failed"
    assert result["lastSuccess"] is None and not list(drive.iterdir())


@pytest.mark.parametrize("when", ["checking", "copying"])
def test_disconnected_destination_cannot_be_replaced_during_copy(mounted, monkeypatch, when):
    _, drive, password, _ = mounted
    module, name = ((backup, "_separate_storage") if when == "checking"
                    else (backup.backup_snapshot, "capture"))
    original = getattr(module, name)

    def switch(*args, **kwargs):
        result = original(*args, **kwargs)
        drive.rename(drive.with_name("removed"))
        drive.mkdir(mode=0o700)
        return result

    monkeypatch.setattr(module, name, switch)
    result = backup.run("admin", password, create=True)
    assert result["lastAttempt"]["status"] == "failed"
    assert not list(drive.iterdir()) and not list(drive.with_name("removed").iterdir())


def test_incomplete_inventory_cannot_publish(mounted, monkeypatch):
    _, drive, password, _ = mounted
    capture = backup.backup_snapshot.capture

    def drop(db, data, stage, **kwargs):
        capture(db, data, stage, **kwargs)
        manifest = stage / "manifest.json"
        manifest.write_text(json.dumps({**json.loads(manifest.read_bytes()), "files": []}))

    monkeypatch.setattr(backup.backup_snapshot, "capture", drop)
    result = backup.run("admin", password, create=True)
    assert result["lastAttempt"]["status"] == "failed" and not list(drive.iterdir())


def test_short_encryption_cannot_publish(mounted, monkeypatch):
    _, drive, password, _ = mounted

    def short(source, output, recipients):
        output.write(b"partial")

    monkeypatch.setattr(pyrage, "encrypt_io", short)
    result = backup.run("admin", password, create=True)
    assert result["lastAttempt"]["status"] == "failed" and not list(drive.iterdir())


def test_corrupt_status_fails_closed_without_overwriting_it(mounted, monkeypatch, capsys):
    path, drive, password, _ = mounted
    bad = path.with_name(path.name + ".backup.json")
    bad.write_text('{"lastAttempt":null,"lastSuccess":{"status":"success","file":"private"}}')
    before = bad.read_bytes()
    monkeypatch.setattr(backup, "getpass", lambda _: password)
    assert backup.main(["admin", "--create"]) == 1
    out = capsys.readouterr()
    assert not out.out and "private" not in out.err
    assert before == bad.read_bytes() and not list(drive.iterdir())


def test_cli_requires_explicit_action_and_keeps_failures_private(mounted, monkeypatch, capsys):
    _, drive, password, _ = mounted
    monkeypatch.setattr(backup, "getpass", lambda _: password)
    assert backup.main(["admin"]) == 0 and not list(drive.iterdir())
    assert json.loads(capsys.readouterr().out) == EMPTY
    with pytest.raises(SystemExit):
        backup.main(["admin", "--cre"])
    assert not list(drive.iterdir())
    capsys.readouterr()
    assert backup.main(["admin", "--create"]) == 0 and len(list(drive.iterdir())) == 1
    assert json.loads(capsys.readouterr().out)["lastSuccess"]
    monkeypatch.delenv("STORY_BACKUP_RECIPIENT")
    assert backup.main(["admin", "--create"]) == 1
    assert json.loads(capsys.readouterr().out)["lastAttempt"]["status"] == "failed"
    assert backup.main(["guest"]) == 1
    out = capsys.readouterr()
    assert not out.out and out.err == "Backup unavailable. Check administrator access and configuration.\n"


def test_invalid_start_time_cannot_poison_the_last_receipt(mounted, monkeypatch):
    _, drive, password, _ = mounted
    good = backup.run("admin", password, create=True)["lastSuccess"]
    stamps = iter([-1_000_000, 2**62])
    monkeypatch.setattr(backup, "time", SimpleNamespace(time_ns=lambda: next(stamps)))
    failed = backup.run("admin", password, create=True)
    assert failed["lastAttempt"]["status"] == "failed"
    assert backup.run("admin", password)["lastSuccess"] == good
    assert list(drive.iterdir()) == [drive / good["file"]]


def test_staged_cutoff_must_be_an_integer_even_if_numerically_equal(mounted, monkeypatch):
    _, drive, password, _ = mounted
    capture = backup.backup_snapshot.capture

    def substitute(db, data, stage, *, cutoff):
        capture(db, data, stage, cutoff=cutoff)
        manifest = stage / "manifest.json"
        manifest.write_text(json.dumps({**json.loads(manifest.read_bytes()), "snapshotAt": float(cutoff)}))

    monkeypatch.setattr(backup.backup_snapshot, "capture", substitute)
    result = backup.run("admin", password, create=True)
    assert result["lastAttempt"]["reason"] == "snapshot"
    assert result["lastSuccess"] is None and not list(drive.iterdir())
