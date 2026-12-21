"""Run the installer on synthetic copies only. Never assume the service's DATA_DIR."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from app import catalog, records, storage


@pytest.fixture
def library(tmp_path, monkeypatch):
    path = tmp_path / "catalog.db"
    monkeypatch.setenv("STORY_CATALOG", str(path))
    catalog.migrate(path)
    with catalog.connect(path) as db:
        for name in ("target", "other", "guest"):
            account = records.create_account(db, name, kind="guest" if name == "guest" else "full")
            db.execute("INSERT INTO credentials VALUES (?,?,?,?,0)", (account, name, b"salt", b"hash"))
        records.create_account(db, "unenrolled")
    storage.save_audio(b"recording", meta={"prompt": "private prompt"})
    storage.save_voice_reference(b"sample", "private name")
    return path


def cli(*args, code=0):
    result = subprocess.run(
        [sys.executable, "-B", "-m", "app.import_media", *args],
        cwd=Path(__file__).resolve().parents[1], text=True, capture_output=True,
    )
    assert result.returncode == code, result.stderr
    assert not result.stderr
    assert all(value not in result.stdout for value in ("private prompt", "private name", os.environ["DATA_DIR"]))
    return json.loads(result.stdout)


def snapshot(root):
    return {f: hashlib.sha256(f.read_bytes()).hexdigest() for f in root.rglob("*") if f.is_file()}


def empty(path):
    with catalog.connect(path) as db:
        for table in ("media", "legacy_import"):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchall()


def test_preview_apply_and_exact_replay(library):
    root = Path(os.environ["DATA_DIR"])
    before = snapshot(root)
    preview = cli("--owner", "Target")
    assert preview["status"] == "ready" and preview["counts"] == {"audio": 1, "voice": 1}
    assert all(item["media_id"] is None for item in preview["items"])
    empty(library)
    args = ("--owner", "target", "--apply", preview["manifest"])
    result = cli(*args)
    assert result["status"] == "imported" and not result["issues"]
    with catalog.connect(library) as db:
        owner = db.execute("SELECT account_id FROM credentials WHERE login = 'target'").fetchone()[0]
        assert owner == result["owner_id"]
        assert db.execute("SELECT count(*) FROM media").fetchone()[0] == len(result["items"]) == 2
        for item in result["items"]:
            directory = root / ("audio" if item["kind"] == "audio" else "voices")
            assert before[directory / (item["source_id"] + item["suffix"])] == item["sha256"]
            assert before[directory / (item["source_id"] + ".json")] == item["metadata_sha256"]
            row = db.execute("SELECT owner_id, kind, source_id FROM media WHERE id=?", (item["media_id"],))
            assert tuple(row.fetchone()) == (owner, item["kind"], item["source_id"])
        for table in ("voice_grants", "project_audio", "private_takes"):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchall()
    assert cli(*args) == {**result, "status": "unchanged"}
    assert snapshot(root) == before


@pytest.mark.parametrize("login", ["guest", "unknown", "unenrolled"])
def test_requires_enrolled_full_owner(library, login):
    assert cli("--owner", login, code=1)["status"] == "blocked"
    empty(library)


def test_preview_bound_to_owner_bytes_and_sidecars(library):
    from app.import_media import run

    root = Path(os.environ["DATA_DIR"])
    manifest = run("target")["manifest"]
    for login, digest in (("other", manifest), ("target", ""), ("target", "1" * 64)):
        assert run(login, digest)["status"] == "blocked"
    for file in root.rglob("*.*"):
        original = file.read_bytes()
        file.write_bytes(original + b" " if file.suffix == ".json" else original.upper())
        assert run("target", manifest)["status"] == "blocked"
        file.write_bytes(original)
    next(root.glob("voices/*.json")).unlink()
    issue = run("target", manifest)
    assert issue["status"] == "blocked" and issue["issues"][0]["kind"] == "voice"
    empty(library)


def test_wrong_paths_never_create_store_or_catalog(library, monkeypatch):
    from app.import_media import run

    missing = library.parent / "missing"
    link = library.parent / "link"
    link.symlink_to(library)
    for var in ("STORY_CATALOG", "DATA_DIR"):
        for value in ("", "relative", str(missing), str(link), str(library.parent)):
            with monkeypatch.context() as patch:
                patch.setenv(var, value)
                assert run("target")["status"] == "blocked"
    assert not missing.exists()
    empty(library)


@pytest.mark.parametrize("name", ["target", "other"])
def test_never_adopt_an_existing_library(library, name):
    from app.import_media import run

    manifest = run("target")["manifest"]
    with catalog.connect(library) as db:
        owner = db.execute("SELECT account_id FROM credentials WHERE login=?", (name,)).fetchone()[0]
        records.register_media(db, owner, "voice", "unrelated")
    assert run("target", manifest)["status"] == "blocked"
    with catalog.connect(library) as db:
        assert db.execute("SELECT count(*) FROM media").fetchone()[0] == 1


@pytest.mark.parametrize("interrupt", [False, True])
def test_abort_after_first_registration(library, monkeypatch, interrupt):
    from app.import_media import run

    register = records.register_media
    manifest = run("target")["manifest"]
    wrote = []

    def change(*args):
        wrote.append(register(*args))
        if interrupt:
            raise OSError("unavailable")
        next(Path(os.environ["DATA_DIR"]).glob("audio/*.wav")).write_bytes(b"RECORDING")
        return wrote[-1]

    monkeypatch.setattr(records, "register_media", change)
    assert run("target", manifest)["status"] == "blocked"
    assert wrote
    empty(library)


@pytest.mark.parametrize("change", ["id", "owner", "attachment", "voice_grant", "missing"])
def test_retry_refuses_changed_library(library, change):
    from app.import_media import run

    manifest = run("target")["manifest"]
    result = run("target", manifest)
    assert result["status"] == "imported"
    assert run("other")["status"] == "blocked"
    with catalog.connect(library) as db:
        other = db.execute("SELECT account_id FROM credentials WHERE login='other'").fetchone()[0]
        project = records.create_project(db, result["owner_id"], "Harbor")
        if change == "id":
            db.execute("UPDATE media SET id='replaced' WHERE kind='voice'")
        elif change == "owner":
            db.execute("UPDATE media SET owner_id=? WHERE kind='voice'", (other,))
        elif change == "attachment":
            db.execute("INSERT INTO project_audio SELECT ?, id FROM media WHERE kind='audio'", (project,))
        elif change == "voice_grant":
            db.execute("INSERT INTO memberships VALUES (?,?,'editor')", (project, other))
            db.execute("INSERT INTO voice_grants SELECT ?,?,id,owner_id FROM media WHERE kind='voice'",
                       (project, other))
        else:
            db.execute("DELETE FROM media")
    assert run("target")["status"] == "blocked"
    assert run("target", manifest)["status"] == "blocked"
    with catalog.connect(library) as db:
        assert db.execute("SELECT count(*) FROM media").fetchone()[0] == (0 if change == "missing" else 2)


def test_retry_refuses_import_attached_only_to_history(library):
    from app.import_media import run

    preview = run("target")
    original = run("target", preview["manifest"])
    assert original["status"] == "imported"
    with catalog.connect(library) as db:
        project = records.create_project(db, original["owner_id"], "Harbor")
        db.execute("INSERT INTO story_versions VALUES (?,1,?,100)", (project, b"{}"))
        db.execute("INSERT INTO version_audio SELECT ?,1,id FROM media WHERE kind='audio'", (project,))
    for version in (9, 8, 7, 9):
        catalog.migrate(library, version)
        for manifest in (None, preview["manifest"]):
            result = run("target", manifest)
            assert result["status"] == "blocked" and result["issues"][0]["reason"] == "changed_library"


def test_version_six_requires_upgrade_and_parks_receipt(library):
    from app.import_media import run

    catalog.migrate(library, 6)
    result = run("target")
    assert result["status"] == "blocked" and result["issues"][0]["reason"] == "upgrade_required"
    catalog.migrate(library)
    manifest = run("target")["manifest"]
    result = run("target", manifest)
    catalog.migrate(library, 6)
    with catalog.connect(library) as db:
        assert db.execute("SELECT manifest FROM _saved_v7_legacy_import").fetchone()[0] == manifest
    catalog.migrate(library)
    assert run("target", manifest) == {**result, "status": "unchanged"}
