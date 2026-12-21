"""An intact file list alone does not make a usable, isolated Story catalog."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from contextlib import closing
from types import SimpleNamespace

import pytest
from test_backup_media import frozen as frozen

from app import backup_media, backup_snapshot, catalog, records

_REJECTED = (ValueError, OSError, sqlite3.Error, catalog.CatalogError)


def _verify(s):
    from app import restore_checks

    restore_checks.verify(s.root, s.manifest)


def _files(root):
    return sorted((p.relative_to(root), p.stat().st_mtime_ns, p.read_bytes() if p.is_file() else None)
                  for p in root.rglob("*"))


def _row(file, name):
    return {"path": name, "bytes": file.stat().st_size, "sha256": hashlib.sha256(file.read_bytes()).hexdigest()}


def _seal(s):
    # Give a logically corrupt restoration a matching physical inventory.
    entries = [_row(s.path, "catalog.sqlite3")]
    for p in s.data.glob("*/*"):
        if p.is_file():
            entries.append(_row(p, p.relative_to(s.data).as_posix()))
    s.manifest["files"] = sorted(entries, key=lambda row: row["path"])


@pytest.fixture
def unpacked(frozen):
    db, root = frozen.db, frozen.stage
    owner = db.execute("SELECT owner_id FROM projects").fetchone()[0]
    guest = db.execute("SELECT id FROM accounts WHERE kind='guest'").fetchone()[0]
    db.executemany("INSERT INTO credentials VALUES (?,?,zeroblob(16),zeroblob(32),?)",
                   [(owner, "admin", 1), (guest, "guest", 0)])
    db.execute("INSERT INTO memberships VALUES ('copy',?,'editor')", (guest,))
    db.execute("INSERT INTO editor_grants VALUES ('copy',?,'offline',?)", (guest, owner))
    db.execute("INSERT INTO voice_grants SELECT 'copy',?,id,? FROM media WHERE kind='voice'", (guest, owner))
    db.execute("INSERT INTO drafts VALUES (?,'copy','voice','line',1,'Words','','',NULL)", (guest,))
    db.execute("INSERT INTO draft_requests VALUES (1,?,'copy','voice','line',1,?,zeroblob(32))", (guest, "a"*36))
    db.execute("INSERT INTO take_placements SELECT media_id, 'Private', NULL FROM private_takes")
    db.execute("INSERT INTO deleted_projects VALUES ('retired',1)")
    records.create_project(db, owner, "Kept", project_id="archived")
    db.execute("INSERT INTO project_lifecycle VALUES ('archived','archived',1)")
    db.commit()
    db.execute("BEGIN")
    backup_snapshot.capture(db, frozen.data, root)
    manifest = json.loads((root / "manifest.json").read_bytes())
    (root / "manifest.json").unlink()
    for directory in ("data", "private"):
        (root / directory).mkdir()
    path = (root / "catalog.sqlite3").rename(root / "private" / "catalog.sqlite3")
    data = root / "data"
    for folder in ("audio", "voices"):
        (root / folder).rename(data / folder)
    return SimpleNamespace(path=path, root=root, data=data, manifest=manifest)


def _edit(s, statement):
    with closing(sqlite3.connect(s.path)) as db, db:
        db.execute("PRAGMA foreign_keys=OFF")
        db.execute("PRAGMA ignore_check_constraints=ON")
        db.execute(statement)
    _seal(s)


def test_real_backup_repeatable_and_read_only(unpacked):
    s = unpacked
    before = _files(s.root)
    _verify(s)
    _verify(s)
    assert _files(s.root) == before


def test_prior_author_can_have_private_work_after_membership_ends(unpacked):
    s = unpacked
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM memberships")
    _seal(s)
    _verify(s)


@pytest.mark.parametrize("statement", [
    "CREATE TABLE unexpected(id)",
    "PRAGMA application_id=0",
    "INSERT INTO devices VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','missing')",
    "UPDATE project_lifecycle SET version=0",
    "INSERT INTO sessions SELECT x'00',id,0 FROM accounts WHERE kind='full'",
    "INSERT INTO invitations SELECT x'00',id,'login',NULL,NULL,0 FROM accounts WHERE kind='full'",
    "INSERT INTO media_relays VALUES (x'00','GET','/v1/models',0,NULL,NULL)",
    "INSERT INTO generation_jobs (id,project_id,account_id,request_id,service,kind,provider,digest,status,created_at) "
    "SELECT 'future',project_id,account_id,lower(hex(randomblob(18))),service,kind,provider,digest,'queued',1 "
    "FROM generation_jobs",
    "INSERT INTO generation_jobs (id,project_id,account_id,request_id,service,kind,provider,digest,status,"
    "created_at,started_at) SELECT 'future',project_id,account_id,lower(hex(randomblob(18))),service,kind,"
    "provider,digest,'running',1,2 FROM generation_jobs",
    "INSERT INTO generation_interruptions SELECT id FROM generation_jobs",
    "UPDATE credentials SET admin=0",
    "UPDATE credentials SET admin=1 WHERE login='guest'",
    "UPDATE credentials SET salt=x'00'",
    "UPDATE credentials SET verifier=zeroblob(31)",
    "UPDATE credentials SET login='invalid name' WHERE admin=1",
    "UPDATE projects SET owner_id=(SELECT id FROM accounts WHERE kind='guest') WHERE id='archived'",
    "INSERT INTO memberships SELECT id,owner_id,'viewer' FROM projects WHERE id='archived'",
    "UPDATE memberships SET role='listener'",
    "UPDATE editor_grants SET grantor_id=account_id",
    "UPDATE editor_grants SET permission='copy'",
    "UPDATE voice_grants SET grantor_id=account_id",
    "INSERT INTO deleted_projects VALUES ('archived',5)",
    "UPDATE deleted_projects SET project_id=' '",
    "UPDATE project_lifecycle SET state='active' WHERE version=1",
    "DELETE FROM draft_requests",
    "UPDATE generation_jobs SET sample_rate=0",
    "UPDATE generation_jobs SET audio_id='personal'",
    "INSERT INTO take_placements SELECT media_id,'Wrong',NULL FROM retired_takes",
    "INSERT INTO past_placements SELECT media_id,1 FROM retired_takes",
    "UPDATE approved_mixes SET sha256=lower(hex(zeroblob(32)))",
    "DELETE FROM version_audio",
    "UPDATE version_names SET version='invalid'",
    "DELETE FROM project_audio",
    "DELETE FROM story_documents",
])
def test_reject_bad_catalog_with_correct_digest(unpacked, statement):
    _edit(unpacked, statement)
    before = _files(unpacked.root)
    with pytest.raises(_REJECTED):
        _verify(unpacked)
    assert _files(unpacked.root) == before


def test_parked_catalog(unpacked):
    catalog.migrate(unpacked.path, 19)
    _seal(unpacked)
    with pytest.raises(_REJECTED):
        _verify(unpacked)


@pytest.mark.parametrize("alter", ["wal", "extra-bytes", "truncated"])
def test_standalone_database(unpacked, alter):
    s = unpacked
    original = s.path.read_bytes()
    if alter == "wal":
        raw = original[:18] + b"\x02\x02" + original[20:]
    elif alter == "extra-bytes":
        raw = original + b"extra"
    else:
        raw = original[:-40]
    s.path.write_bytes(raw)
    _seal(s)
    before = _files(s.root)
    with pytest.raises(_REJECTED):
        _verify(s)
    assert _files(s.root) == before


@pytest.mark.parametrize("path", ["private", "private/catalog.sqlite3", "data", "data/audio", "data/voices/personal.wav"])
def test_refuse_links(unpacked, path, tmp_path):
    file = unpacked.root / path
    target = file.rename(tmp_path / "outside")
    file.symlink_to(target, target_is_directory=target.is_dir())
    with pytest.raises(_REJECTED):
        _verify(unpacked)


@pytest.mark.parametrize("file", ["private/catalog.sqlite3", "data/audio/current.json"])
def test_refuse_hardlinks(unpacked, file, tmp_path):
    (tmp_path / "outside").hardlink_to(unpacked.root / file)
    with pytest.raises(_REJECTED):
        _verify(unpacked)


@pytest.mark.parametrize("path", ["unknown", "private/catalog.sqlite3-wal", "data/spare", "data/audio/loose.wav"])
def test_undeclared_file(unpacked, path):
    (unpacked.root / path).write_bytes(b"loose")
    with pytest.raises(_REJECTED):
        _verify(unpacked)


@pytest.mark.parametrize("mode", ["declared-stray", "changed-pin", "missing-history", "no-voice", "metadata"])
def test_recollect_exact_files(unpacked, mode):
    s = unpacked
    if mode == "declared-stray":
        (s.data / "audio/loose.wav").write_bytes(b"unrelated")
    elif mode == "changed-pin":
        path = s.data / "audio/current.wav"
        path.write_bytes(path.read_bytes()[:-1] + b"\xff")
    elif mode == "missing-history":
        (s.data / "audio/old.wav").unlink()
    elif mode == "no-voice":
        (s.data / "voices/personal.wav").unlink()
    else:
        (s.data / "audio/draft.json").write_bytes(b"{}")
    _seal(s)
    before = _files(s.root)
    with pytest.raises(_REJECTED):
        _verify(s)
    assert _files(s.root) == before


@pytest.mark.parametrize("mode", ["duplicate", "missing", "database", "media", "format", "time"])
def test_inconsistent_manifest(unpacked, mode):
    rows = unpacked.manifest["files"]
    if mode == "duplicate":
        rows.append(rows[-1])
    elif mode == "missing":
        rows.pop()
    elif mode == "database":
        next(row for row in rows if row["path"] == "catalog.sqlite3")["sha256"] = "f"*64
    elif mode == "media":
        rows[0]["bytes"] += 1
    elif mode == "format":
        unpacked.manifest["format"] = True
    else:
        unpacked.manifest["snapshotAt"] = -1
    with pytest.raises(_REJECTED):
        _verify(unpacked)


def test_discard_scratch_on_interruption(unpacked, monkeypatch):
    s = unpacked
    visited = []

    def exhaust(_db, _data, output):
        (output / "partial").write_bytes(b"partial")
        visited.append(output)
        raise OSError

    monkeypatch.setattr(backup_media, "collect", exhaust)
    with pytest.raises(OSError):
        _verify(s)
    assert len(visited) == 1 and not visited[0].exists()


@pytest.mark.parametrize("statement", [
    "UPDATE accounts SET name=x'01' WHERE kind='guest'",
    "UPDATE projects SET title=x'01' WHERE id='archived'",
    "UPDATE approved_mixes SET project_id='archived'",
    "UPDATE approved_mixes SET version='\"3-'||lower(hex(zeroblob(32)))||'\"'",
    "INSERT INTO timeline_edits VALUES ('copy',(SELECT owner_id FROM projects LIMIT 1),'change',x'01','old',3)",
])
def test_reject_unusable_identity_or_impossible_revision(unpacked, statement):
    _edit(unpacked, statement)
    with pytest.raises(_REJECTED):
        _verify(unpacked)


@pytest.mark.parametrize("expired", [False, True])
def test_approval_survives_only_real_history_expiry(unpacked, expired):
    s = unpacked
    with catalog.connect(s.path) as db:
        for table in ("version_audio", "version_names", "story_versions"):
            db.execute(f"DELETE FROM {table}")
        if expired:
            db.execute("INSERT INTO retired_versions VALUES ('copy',1)")
    for name in ("old.json", "old.wav"):
        (s.data / "audio" / name).unlink()
    _seal(s)
    if expired:
        _verify(s)
    else:
        with pytest.raises(_REJECTED):
            _verify(s)
