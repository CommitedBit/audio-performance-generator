"""The private backup must contain one cutoff and no live bearer authority."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from contextlib import closing
from uuid import uuid4

import pytest
from test_mix_approvals import SHA, TAG, WAV

from app import backup_snapshot, catalog, records


@pytest.fixture
def site(tmp_path):
    path = tmp_path / "source.db"
    data = tmp_path / "private"
    target = tmp_path / "stage"
    data.mkdir()
    (data / "audio").mkdir()
    (data / "voices").mkdir()
    target.mkdir(mode=0o700)
    catalog.migrate(path)
    with catalog.connect(path) as db:
        owner = records.create_account(db, "Owner")
        records.create_project(db, owner, "First", project_id="story")
        db.execute("INSERT INTO credentials VALUES (?,'owner',?,?,1)", (owner, bytes(16), bytes(32)))
    return path, data, target, owner


def test_only_copy_loses_ephemeral_authority_and_interrupts_unfinished_jobs(site):
    path, data, target, owner = site
    session = b"only in original session"
    with catalog.connect(path) as db:
        # Simulate old freed pages from a build without secure_delete.
        db.execute("PRAGMA secure_delete=OFF")
        db.execute("INSERT INTO drafts VALUES (?,'story','voice','old',1,?,'','',NULL)", (owner, "retired text" * 800))
        db.execute("DELETE FROM drafts")
        db.execute("INSERT INTO sessions VALUES (?,?,1)", (session, owner))
        db.execute("INSERT INTO invitations VALUES (?,?,'pending',NULL,NULL,1)", (b"invite", owner))
        db.execute("INSERT INTO media_relays VALUES (?, 'GET', '/v1/models',1,NULL,NULL)", (b"relay",))
        db.execute("INSERT INTO mix_previews VALUES ('story',?,?,?,?,?,?,NULL)",
                   (owner, session, uuid4().hex, TAG, SHA, WAV))
        db.execute("INSERT INTO approved_mixes VALUES ('story',?,?,?,?,?)", (owner, uuid4().hex, TAG, SHA, WAV))
        db.execute("INSERT INTO deleted_projects VALUES ('gone',1)")
        db.execute("INSERT INTO drafts VALUES (?,'story','voice','d',1,'private words','','',NULL)", (owner,))
        for status, start, finish in (("queued", None, None), ("running", 2, None), ("error", 2, 3)):
            db.execute("INSERT INTO generation_jobs (id,project_id,account_id,request_id,service,kind,provider,digest,"
                       "status,created_at,started_at,finished_at) VALUES (?,'story',?,?,'','speech','stub',?,?,1,?,?)",
                       (status, owner, str(uuid4()), bytes(32), status, start, finish))

    before = path.read_bytes()
    assert session in before and b"retired text" in before
    start = int(time.time() * 1000)
    with catalog.connect(path, read_only=True) as db:
        backup_snapshot.capture(db, data, target)
    assert path.read_bytes() == before
    catalog_copy = target / "catalog.sqlite3"
    assert session not in catalog_copy.read_bytes()
    assert b"retired text" not in catalog_copy.read_bytes()
    metadata = json.loads((target / "manifest.json").read_bytes())
    assert start <= metadata["snapshotAt"] <= int(time.time() * 1000)
    with catalog.connect(catalog_copy, read_only=True) as db:
        for table in ("sessions", "invitations", "media_relays", "mix_previews"):
            assert db.execute(f"SELECT 1 FROM {table}").fetchone() is None
        assert records.deleted(db, "gone")
        assert db.execute("SELECT wav FROM approved_mixes").fetchone()[0] == WAV
        assert db.execute("SELECT admin FROM credentials").fetchone()[0] == 1
        assert db.execute("SELECT text FROM drafts").fetchone()[0] == "private words"
        interrupted = {row[0] for row in db.execute("SELECT job_id FROM generation_interruptions")}
        assert interrupted == {"queued", "running"}
        for row in db.execute("SELECT * FROM generation_jobs"):
            assert row["status"] == "error"
            assert row["finished_at"] == (metadata["snapshotAt"] / 1000 if row["id"] in interrupted else 3)
        assert db.execute("PRAGMA freelist_count").fetchone()[0] == 0
        assert not db.execute("PRAGMA foreign_key_check").fetchall()


def test_earlier_catalog_or_inconsistent_reference_never_completes(site):
    path, data, target, _ = site
    catalog.migrate(path, 19)
    with pytest.raises(catalog.CatalogError), catalog.connect(path, read_only=True) as db:
        backup_snapshot.capture(db, data, target)
    assert not list(target.iterdir())
    catalog.migrate(path)
    with closing(sqlite3.connect(path)) as bad, bad:
        bad.execute("INSERT INTO sessions VALUES (?, 'unknown', 1)", (b"invalid",))
    with pytest.raises(catalog.CatalogError), catalog.connect(path, read_only=True) as db:
        backup_snapshot.capture(db, data, target)
    assert not (target / "manifest.json").exists()


def test_inconsistent_record_fails_integrity_check(site):
    path, data, target, _ = site
    with catalog.connect(path) as db:
        db.execute("PRAGMA ignore_check_constraints=ON")
        db.execute("UPDATE accounts SET kind='damaged'")
    with pytest.raises(catalog.CatalogError), catalog.connect(path, read_only=True) as db:
        backup_snapshot.capture(db, data, target)
    assert not (target / "manifest.json").exists()


@pytest.mark.parametrize("unsafe", ["existing", "symlink"])
def test_capture_requires_a_fresh_unlinked_directory(site, unsafe):
    path, data, target, _ = site
    if unsafe == "existing":
        (target / "catalog.sqlite3").write_bytes(b"untouched")
    else:
        target.rmdir()
        target.symlink_to(data / "audio", target_is_directory=True)
    with pytest.raises(ValueError), catalog.connect(path, read_only=True) as db:
        backup_snapshot.capture(db, data, target)
    if unsafe == "existing":
        assert (target / "catalog.sqlite3").read_bytes() == b"untouched"
    assert not list(data.glob("**/*.*"))


def test_media_uses_a_closed_cutoff_while_a_live_writer_commits(site, monkeypatch):
    from app import backup_media

    path, data, target, _ = site

    def collect(copied, root, stage):
        assert root == data and stage == target
        assert not original.in_transaction
        with catalog.connect(path) as writer:
            writer.execute("UPDATE projects SET title='Later'")
        assert copied.execute("SELECT title FROM projects").fetchone()["title"] == "First"
        for name in ("voices", "audio"):
            (stage / name).mkdir()
            (stage / name / "tone.wav").write_bytes(WAV)

    monkeypatch.setattr(backup_media, "collect", collect)
    with catalog.connect(path, read_only=True) as original:
        backup_snapshot.capture(original, data, target)
    with catalog.connect(path, read_only=True) as db:
        assert db.execute("SELECT title FROM projects").fetchone()[0] == "Later"
    with catalog.connect(target / "catalog.sqlite3", read_only=True) as db:
        assert db.execute("SELECT title FROM projects").fetchone()[0] == "First"
    manifest = json.loads((target / "manifest.json").read_text())
    rows = []
    for name in ("audio/tone.wav", "catalog.sqlite3", "voices/tone.wav"):
        file = target / name
        body = file.read_bytes()
        rows.append({"path": name, "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()})
    assert manifest == {"format": 1, "snapshotAt": manifest["snapshotAt"], "files": rows}
    assert not (target / "manifest.json").stat().st_mode & 0o077
    assert not (target / "catalog.sqlite3").stat().st_mode & 0o077


@pytest.mark.parametrize("invalid", ["link", "directory", "hardlink", "extra", "wrong-kind", "error"])
def test_no_manifest_after_failed_or_unsafe_media_collection(site, monkeypatch, invalid):
    from app import backup_media

    path, data, target, _ = site
    outside = data / "audio" / "external.wav"
    outside.write_bytes(WAV)

    def collect(_db, _root, stage):
        if invalid == "error":
            raise OSError("interrupted")
        if invalid == "directory":
            (stage / "audio").symlink_to(outside.parent, target_is_directory=True)
            return
        (stage / "audio").mkdir()
        entry = stage / "audio" / "tone.wav"
        if invalid == "link":
            entry.symlink_to(outside)
        elif invalid == "hardlink":
            entry.hardlink_to(outside)
        elif invalid == "wrong-kind":
            entry.with_suffix(".m4a").write_bytes(b"unexpected")
        else:
            (stage / "unrelated").write_bytes(b"unrelated")

    monkeypatch.setattr(backup_media, "collect", collect)
    with pytest.raises((ValueError, OSError)), catalog.connect(path, read_only=True) as db:
        backup_snapshot.capture(db, data, target)
    assert not (target / "manifest.json").exists()
    assert outside.read_bytes() == WAV


def test_caller_can_record_the_cutoff_from_before_the_read_transaction(site):
    path, data, target, _ = site
    cutoff = int(time.time() * 1000) - 100
    with catalog.connect(path, read_only=True) as db:
        backup_snapshot.capture(db, data, target, cutoff=cutoff)
    assert json.loads((target / "manifest.json").read_bytes())["snapshotAt"] == cutoff


@pytest.mark.parametrize("cutoff", [-1, 42.5, False])
def test_invalid_cutoff_cannot_produce_a_receipt(site, cutoff):
    path, data, target, _ = site
    with pytest.raises(ValueError), catalog.connect(path, read_only=True) as db:
        backup_snapshot.capture(db, data, target, cutoff=cutoff)
    assert not list(target.iterdir())
