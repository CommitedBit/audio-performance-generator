"""Install a private Story Theater catalog once and lock it through shutdown."""
from __future__ import annotations

import fcntl
import getpass
import os
import re
import sqlite3
import stat
import sys
import tempfile
import warnings
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from pathlib import Path

_DB = Path("private/catalog.sqlite3")
_MARKER = ".native-catalog"
_FOLDERS = ("private", "media", "media/audio", "media/voices")


def _private(path: Path, *, folder: bool = False) -> os.stat_result:
    info = path.lstat()
    kind = stat.S_ISDIR if folder else stat.S_ISREG
    if (not kind(info.st_mode) or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != (0o700 if folder else 0o600)
            or not folder and info.st_nlink != 1):
        raise ValueError
    return info


def _identity(root: Path, origin: str) -> bytes:
    # Bind this browser origin to the original catalog and media directories.
    # Normal SQLite transactions change the contents but preserve the inode.
    files = [_private(root / name, folder=True).st_ino for name in _FOLDERS]
    files.append(_private(root / _DB).st_ino)
    return f"story-accounts/1\n{origin}\n{files}\n".encode()


def _create(stage: Path, origin: str) -> None:
    from app import catalog, sessions

    if sys.stdin is None or not sys.stdin.isatty():
        raise SystemExit("Run first-time account setup in an interactive terminal.")
    try:
        login = sessions.normalize_login(input("Administrator login: "))
    except ValueError:
        raise SystemExit("Choose a login of 1–64 ASCII letters, digits, dots, underscores or hyphens.") from None
    with warnings.catch_warnings():
        # getpass otherwise falls back to reading the password with echo on.
        warnings.simplefilter("error", getpass.GetPassWarning)
        password = getpass.getpass("Administrator password: ")
        if not 15 <= len(password) <= 128:
            raise SystemExit("Use an administrator password of 15–128 characters.")
        if password != getpass.getpass("Confirm password: "):
            raise SystemExit("Passwords did not match.")

    for name in _FOLDERS:
        (stage / name).mkdir(mode=0o700)
    path = stage / _DB
    path.touch(mode=0o600, exist_ok=False)
    catalog.migrate(path)
    account = sessions.bootstrap(path, login, password)
    marker = stage / _MARKER
    marker.touch(mode=0o600, exist_ok=False)
    marker.write_bytes(_identity(stage, origin) + account.encode())


def _lock(root: Path, stack: ExitStack) -> int:
    fd = os.open(root, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    stack.callback(os.close, fd)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit("Story Theater is already using this account directory.") from None
    if not os.path.samestat(os.fstat(fd), _private(root, folder=True)):
        raise ValueError
    return fd


def _verify(root: Path, origin: str) -> None:
    from app import catalog

    marker = root / _MARKER
    prefix = _identity(root, origin)
    if _private(marker).st_size != len(prefix) + 32:
        raise ValueError
    stamp = marker.read_bytes()
    if not stamp.startswith(prefix) or not re.fullmatch(b"[a-f0-9]{32}", stamp[-32:]):
        raise ValueError
    path = root / _DB
    for suffix in ("-journal", "-wal", "-shm"):
        sidecar = path.with_name(path.name + suffix)
        if os.path.lexists(sidecar):
            _private(sidecar)
    # An older, parked catalog can still be readable by the ordinary API.
    # Only start the full app against the current schema and original admin.
    with catalog.connect(path, read_only=True) as db:
        if db.execute("PRAGMA user_version").fetchone()[0] != len(catalog._GROUPS):
            raise ValueError
        if not db.execute(
            "SELECT 1 FROM credentials JOIN accounts ON accounts.id = credentials.account_id "
            "WHERE account_id = ? AND admin = 1 AND kind = 'full'", (stamp[-32:].decode(),),
        ).fetchone():
            raise ValueError


@contextmanager
def account_store(directory: Path, origin: str, initialize: bool = False) -> Iterator[Path]:
    """Yield the absolute catalog path. The launcher's DATA_DIR is directory/media."""
    root = directory.absolute()
    with ExitStack() as stack:
        try:
            port = re.fullmatch(r"https://127\.0\.0\.1:([1-9][0-9]{0,4})", origin)
            if not port or int(port[1]) > 65535 or int(port[1]) == 443:
                raise SystemExit("Choose a dedicated HTTPS loopback port other than 443.")
            parent = root.parent.stat()
            if (parent.st_uid != os.geteuid() or parent.st_mode & 0o022 or root.resolve() != root):
                raise SystemExit("Choose an owned directory without redirects or shared write access.")
            if type(initialize) is not bool:
                raise ValueError
            if initialize:
                if os.path.lexists(root):
                    raise SystemExit("Choose a new account directory or restart without initialization.")
                with tempfile.TemporaryDirectory(prefix=".story-install-", dir=root.parent) as temp:
                    stage = Path(temp)
                    _create(stage, origin)
                    # mkdir claims a new destination exclusively. Publish the marker
                    # last so an interrupted installation cannot be mistaken for live data.
                    root.mkdir(mode=0o700)
                    fd = _lock(root, stack)
                    for name in ("private", "media", _MARKER):
                        os.rename(stage / name, name, dst_dir_fd=fd)
                        os.fsync(fd)
            else:
                if not root.exists():
                    raise SystemExit("No native account directory found. Run initial setup first.")
                _lock(root, stack)
            _verify(root, origin)
        except (EOFError, getpass.GetPassWarning):
            raise SystemExit("Account setup cancelled. Use a terminal that can hide your password.") from None
        except (OSError, RuntimeError, ValueError, sqlite3.Error):
            raise SystemExit("Cannot open the native account store. Check the original directory, port and catalog.") from None
        yield root / _DB
