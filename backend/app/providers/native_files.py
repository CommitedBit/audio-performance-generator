"""Offline checks for a dedicated directory of pinned native model files."""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import sys
from contextlib import suppress
from pathlib import Path
from typing import BinaryIO

_CHUNK_BYTES = 1024 * 1024
_NAME = r"[A-Za-z0-9_][A-Za-z0-9_.-]*"


def read_manifest(path: Path) -> dict:
    """Validate the bundled public revision before using paths locally or in a URL."""
    try:
        if path.is_symlink() or not path.is_file():
            raise ValueError
        with path.open("rb") as stream:
            raw = stream.read(65537)
        if len(raw) > 65536:
            raise ValueError
        doc = json.loads(raw)
        if (doc["public"] is not True or doc["gated"] is not False
                or not re.fullmatch(f"{_NAME}/{_NAME}", doc["repository"])
                or not re.fullmatch("[0-9a-f]{40}", doc["revision"])
                or not isinstance(doc["files"], list) or not doc["files"]):
            raise ValueError
        names = set()
        total = 0
        for entry in doc["files"]:
            name, size = entry["path"], entry["bytes"]
            if (not re.fullmatch(f"{_NAME}(/{_NAME})*", name)
                    or Path(name).name.lower() == "adapter_config.json" or name.lower() in names
                    or type(size) is not int or size <= 0):
                raise ValueError
            names.add(name.lower())
            total += size
            if entry.get("sha256") is not None:
                if not re.fullmatch("[0-9a-f]{64}", entry["sha256"]):
                    raise ValueError
            elif not re.fullmatch("[0-9a-f]{40}", entry["git_blob_sha1"]):
                raise ValueError
        if type(doc["total_bytes"]) is not int or doc["total_bytes"] != total:
            raise ValueError
        return doc
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        raise RuntimeError("invalid native checkpoint manifest") from None


def check_stream(stream: BinaryIO, entry: dict, output: BinaryIO | None = None) -> None:
    """Read at most the pinned size plus one byte, optionally staging the same bytes."""
    remaining = entry["bytes"]
    expected = entry.get("sha256")
    if expected:
        digest = hashlib.sha256()
    else:
        expected = entry["git_blob_sha1"]
        digest = hashlib.sha1(f"blob {remaining}\0".encode())
    while remaining:
        chunk = stream.read(min(_CHUNK_BYTES, remaining))
        if not chunk:
            raise RuntimeError("native checkpoint size mismatch")
        remaining -= len(chunk)
        digest.update(chunk)
        if output is not None:
            output.write(chunk)
    if stream.read(1):
        raise RuntimeError("native checkpoint size mismatch")
    if digest.hexdigest() != expected:
        raise RuntimeError("native checkpoint hash mismatch")


def check_directory(root: Path) -> None:
    # Path.resolve() can expose the local path in a symlink-loop RuntimeError.
    root = root.absolute()
    if any(parent.is_symlink() for parent in reversed(root.parents)) or root.is_symlink() or not root.is_dir():
        raise RuntimeError("native checkpoint directory must be a real directory without links")


def _inventory(root: Path, files: dict) -> dict:
    check_directory(root)
    directories = {parent for name in files for parent in Path(name).parents}
    found = {}

    def inspect(directory: Path) -> None:
        for path in directory.iterdir():
            relative = path.relative_to(root)
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode) and relative in directories:
                inspect(path)
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and str(relative) in files:
                if info.st_size != files[str(relative)]["bytes"]:
                    raise RuntimeError("native checkpoint size mismatch")
                found[str(relative)] = info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns
            else:
                # Extra files can change model selection, including PEFT redirects.
                raise RuntimeError("unexpected native checkpoint file, directory or link")

    inspect(root)
    return found


def verified_subset(root: Path, manifest: dict, *, allow_missing: bool = False) -> set[str]:
    """A resume may reuse only whole files which pass the same checks as a load."""
    files = {entry["path"]: entry for entry in manifest["files"]}
    try:
        found = _inventory(root, files)
        if not allow_missing and found.keys() != files.keys():
            raise RuntimeError("missing native checkpoint file")
        for name in found:
            fd = os.open(root / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as stream:
                # Keep a one-pass weight scan from displacing useful pages on the Mac.
                # Only the cache hint is optional. A failed read still rejects the model.
                if sys.platform == "darwin" and files[name]["bytes"] > _CHUNK_BYTES:
                    with suppress(ImportError, AttributeError, OSError):
                        import fcntl

                        fcntl.fcntl(fd, fcntl.F_NOCACHE, 1)
                check_stream(stream, files[name])
        if found != _inventory(root, files):
            raise RuntimeError("native checkpoint directory changed during verification")
        return set(found)
    except OSError:
        raise RuntimeError("missing or unreadable native checkpoint files") from None


def verify_files(root: Path, manifest_path: Path) -> dict:
    manifest = read_manifest(manifest_path)
    verified = verified_subset(root, manifest)
    return {"repository": manifest["repository"], "revision": manifest["revision"],
            "verified_files": len(verified), "verified_bytes": manifest["total_bytes"]}
