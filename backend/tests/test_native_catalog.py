"""Use disposable credentials and a real catalog, without launching a model."""
from __future__ import annotations

import getpass
import os
import runpy
import secrets
import shutil
import sys
import warnings
from pathlib import Path
from types import SimpleNamespace

import pytest

from app import catalog, records, sessions

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/native_catalog.py"
ORIGIN = "https://127.0.0.1:8443"


@pytest.fixture
def store(monkeypatch):
    monkeypatch.setattr(sys, "stdin", SimpleNamespace(isatty=lambda: True))
    monkeypatch.setattr("builtins.input", lambda _: "Director")
    return runpy.run_path(str(SCRIPT))["account_store"]


@pytest.fixture
def password(monkeypatch):
    secret = secrets.token_urlsafe(24)
    monkeypatch.setattr(getpass, "getpass", lambda _: secret)
    return lambda: secret


@pytest.fixture
def installed(tmp_path, store, password):
    root = tmp_path.resolve() / "My Library"
    with store(root, ORIGIN, initialize=True) as path:
        assert path == root / "private/catalog.sqlite3"
    return root


def test_restart_recovers_account_and_project_without_reinstalling(store, installed, password, monkeypatch, capsys):
    def forbidden(*args):
        pytest.fail("No setup on restart")

    monkeypatch.setattr(catalog, "migrate", forbidden)
    monkeypatch.setattr("builtins.input", forbidden)
    monkeypatch.setattr(getpass, "getpass", forbidden)
    for path in [installed, *installed.rglob("*")]:
        assert not path.stat().st_mode & 0o077
        if path.is_file():
            assert password().encode() not in path.read_bytes()
    with store(installed, ORIGIN) as path:
        token, user = sessions.sign_in(path, "DIRECTOR", password(), None)
        assert user["admin"] and user["kind"] == "full"
        with catalog.connect(path) as db:
            project = records.create_project(db, user["id"], "Storm")
            records.create_account(db, "Editor")
        with pytest.raises(SystemExit, match="already"), store(installed, ORIGIN):
            pytest.fail("Two native launchers admitted")
    with store(installed, ORIGIN) as path:
        assert sessions.current(path, token) == user
        with catalog.connect(path, read_only=True) as db:
            assert db.execute("SELECT id FROM projects").fetchone()[0] == project
    with pytest.raises(SystemExit), store(installed, ORIGIN, initialize=True):
        pytest.fail("Reinitialized an existing catalog")
    output = capsys.readouterr()
    assert password() not in output.out + output.err


@pytest.mark.parametrize("error", ["stdin", "echo", "login", "short", "long", "mismatch", "bootstrap", "race"])
def test_setup_fails_closed(tmp_path, store, password, monkeypatch, error):
    root = tmp_path.resolve() / "Library"

    def echo(_):
        warnings.warn("Unable to turn off echo", getpass.GetPassWarning, stacklevel=2)
        pytest.fail("Password would have been echoed")

    def fail_or_race(path, *args):
        if error == "bootstrap":
            raise OSError(password())
        root.mkdir()
        return bootstrap(path, *args)

    bootstrap = sessions.bootstrap
    if error == "stdin":
        monkeypatch.setattr(sys.stdin, "isatty", lambda: False)
        monkeypatch.setattr("builtins.input", lambda _: pytest.fail("Non-interactive setup"))
    elif error == "echo":
        monkeypatch.setattr(getpass, "getpass", echo)
    elif error == "login":
        monkeypatch.setattr("builtins.input", lambda _: "invalid login")
    elif error in ("short", "long"):
        monkeypatch.setattr(getpass, "getpass", lambda _: password()[:14] if error == "short" else password() * 5)
    elif error == "mismatch":
        replies = iter([password(), password() + "!"])
        monkeypatch.setattr(getpass, "getpass", lambda _: next(replies))
    else:
        monkeypatch.setattr(sessions, "bootstrap", fail_or_race)
    with pytest.raises(SystemExit) as exc, store(root, ORIGIN, initialize=True):
        pytest.fail("Unsafe initialization")
    assert password() not in str(exc.value)
    if error == "race":
        assert list(root.iterdir()) == []
    else:
        assert not root.exists()
    assert not [p for p in root.parent.iterdir() if p != root and p.name.startswith(".story-")]


@pytest.mark.parametrize("origin", [
    "http://127.0.0.1:8443", "https://example.com:8443", "https://127.0.0.1:443",
    "https://127.0.0.1:65536", "https://127.0.0.1:0", ORIGIN + "/",
])
def test_requires_exact_https_loopback_origin(tmp_path, store, password, origin):
    root = tmp_path.resolve() / "Library"
    with pytest.raises(SystemExit), store(root, origin, initialize=True):
        pytest.fail("Unexpected origin admitted")
    assert not root.exists()


def test_cannot_adopt_existing_data_or_initialize_implicitly(tmp_path, store, password):
    root = tmp_path.resolve() / "Studio"
    for flag in (False, "false"):
        with pytest.raises(SystemExit), store(root, ORIGIN, initialize=flag):
            pytest.fail("Implicit setup")
    assert not root.exists()
    root.mkdir(mode=0o700)
    sample = root / "original"
    sample.write_bytes(b"untouched")
    for initialize in (False, True):
        with pytest.raises(SystemExit), store(root, ORIGIN, initialize):
            pytest.fail("Reused a different installation")
    assert list(root.iterdir()) == [sample] and sample.read_bytes() == b"untouched"


@pytest.mark.parametrize("damage", [
    "origin", "root", "private", "media", "audio", "voices", "database", "marker", "missing",
    "old", "copied", "replaced", "hardlink", "sidecar", "unprotected", "unprotected-db", "redirected-parent",
    "unmarked", "future-format", "media-replaced", "shared-parent",
])
def test_restart_refuses_changed_stores(installed, store, damage, tmp_path, password):
    root = installed
    db = root / "private/catalog.sqlite3"
    origin = ORIGIN
    target = tmp_path.resolve() / "other"
    links = {"root": root, "private": db.parent, "media": root / "media", "audio": root / "media/audio",
             "voices": root / "media/voices", "database": db, "marker": root / ".native-catalog"}
    if damage in links:
        links[damage].rename(target)
        links[damage].symlink_to(target)
    elif damage == "origin":
        origin = "https://127.0.0.1:8444"
    elif damage == "missing":
        db.unlink()
    elif damage == "unmarked":
        links["marker"].unlink()
    elif damage == "future-format":
        marker = links["marker"]
        marker.write_bytes(marker.read_bytes().replace(b"story-accounts/1", b"story-accounts/2"))
    elif damage == "media-replaced":
        links["audio"].rename(target)
        links["audio"].mkdir(mode=0o700)
    elif damage == "shared-parent":
        root.parent.chmod(0o770)
    elif damage == "old":
        catalog.migrate(db, 19)
    elif damage == "copied":
        shutil.copy2(db, target)
        target.replace(db)
    elif damage == "replaced":
        catalog.migrate(target)
        sessions.bootstrap(target, "other", password())
        shutil.copyfile(target, db)
    elif damage == "hardlink":
        os.link(db, target)
    elif damage == "sidecar":
        db.with_name(db.name + "-journal").symlink_to(target)
    elif damage == "unprotected":
        root.chmod(0o755)
    elif damage == "unprotected-db":
        db.chmod(0o640)
    elif damage == "redirected-parent":
        target.symlink_to(root.parent)
        root = target / root.name
    before = db.read_bytes() if db.exists() else None
    with pytest.raises(SystemExit), store(root, origin):
        pytest.fail("Reopened a damaged installation")
    assert (db.read_bytes() if db.exists() else None) == before
