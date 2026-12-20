"""Only the exact private file layout written by the backup command is recoverable."""
from __future__ import annotations

import hashlib
import io
import json
import stat
import tarfile

import pytest

from app import backup, backup_snapshot, restore_archive

CATALOG = "catalog.sqlite3"
MANIFEST = "manifest.json"
CUTOFF = 1_800_000_000_000


def _encode(value):
    return json.dumps(value, separators=(",", ":")).encode()


def _inventory(entries):
    return {"format": 1, "snapshotAt": CUTOFF, "files": [
        {"path": name, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        for name, data in entries
    ]}


def _tar(entries, *, manifest=None, headers=None):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for i, (name, data) in enumerate([*entries, (MANIFEST, manifest or _encode(_inventory(entries)))]):
            item = tarfile.TarInfo(name)
            item.mode = 0o600
            item.size = len(data)
            if headers and i == 0:
                for key, value in headers.items():
                    setattr(item, key, value)
            archive.addfile(item, io.BytesIO(data))
    return raw.getvalue()


class _Bounded(io.BytesIO):
    def read(self, size=-1):
        assert 0 <= size <= 1024 * 1024
        return super().read(size)


@pytest.mark.parametrize("media", [False, True])
def test_unpack_production_format_and_only_mapped_private_files(tmp_path, media):
    source = tmp_path / "input"
    stage = tmp_path / "stage"
    source.mkdir()
    stage.mkdir(mode=0o700)
    payloads = {CATALOG: b"original catalog"}
    if media:
        payloads.update({"audio/sound.wav": b"s" * 2_100_003, "audio/sound.json": b"{}",
                         "voices/" + "x" * 64 + ".flac": b"v" * 512, "voices/name.json": b"{}"})
    for name, body in payloads.items():
        (source / name).parent.mkdir(exist_ok=True)
        (source / name).write_bytes(body)
    expected = {"format": 1, "snapshotAt": CUTOFF, "files": backup_snapshot._inventory(source)}
    (source / MANIFEST).write_bytes(_encode(expected))
    plain = _Bounded()
    backup._pack(source, plain)
    plain.seek(0, 2)
    assert restore_archive.unpack(plain, stage) == expected
    folders = {"private", "data", "data/voices", "data/audio"}
    assert {p.relative_to(stage).as_posix() for p in stage.rglob("*") if p.is_dir()} == folders
    files = {p.relative_to(stage).as_posix(): p.read_bytes() for p in stage.rglob("*") if p.is_file()}
    assert files == {("private/" if name == CATALOG else "data/") + name: value for name, value in payloads.items()}
    for item in stage.rglob("*"):
        assert not item.is_symlink()
        assert stat.S_IMODE(item.stat().st_mode) == (0o700 if item.is_dir() else 0o600)


def _reject(tmp_path, data):
    stage = tmp_path / "stage"
    stage.mkdir(mode=0o700)
    with pytest.raises((OSError, ValueError)):
        restore_archive.unpack(_Bounded(data), stage)
    assert not (stage / MANIFEST).exists()


@pytest.mark.parametrize("case", ["none", "duplicate", "unsorted", "extra", "missing", "changed", "empty"])
def test_actual_files_must_match_canonical_inventory(tmp_path, case):
    entries = [(CATALOG, b"catalog")]
    other = ("audio/sample.wav", b"new")
    manifest = None
    if case == "none":
        entries = [other]
    elif case == "duplicate":
        entries *= 2
    elif case == "unsorted":
        entries.append(other)
    elif case == "extra":
        manifest = _encode(_inventory(entries))
        entries.insert(0, other)
    elif case == "missing":
        manifest = _encode(_inventory([other, *entries]))
    elif case == "changed":
        manifest = _encode(_inventory([(CATALOG, b"changed")]))
    else:
        entries.insert(0, (other[0], b""))
    _reject(tmp_path, _tar(entries, manifest=manifest))


@pytest.mark.parametrize("name", [
    "../outside", "audio/../../outside", "audio/./take.wav", "audio//sample.wav", "./catalog.sqlite3",
    "data/audio/take.wav", "audio/name.WAV", "audio/bad.m4a", "audio/" + "x" * 65 + ".wav", "voices/é.wav",
    "voices/.json", "invitations", "manifest.json", "audio\\take.wav", "/catalog.sqlite3",
])
def test_reject_noncanonical_paths_even_with_matching_hashes(tmp_path, name):
    _reject(tmp_path, _tar(sorted([(name, b"hidden"), (CATALOG, b"db")])))
    assert not (tmp_path / "outside").exists()


@pytest.mark.parametrize("header", [
    {"type": tarfile.LNKTYPE, "linkname": "../other"},
    {"type": tarfile.SYMTYPE, "linkname": "other"},
    {"type": tarfile.DIRTYPE}, {"type": tarfile.FIFOTYPE}, {"type": tarfile.GNUTYPE_LONGNAME},
    {"type": tarfile.XHDTYPE}, {"type": tarfile.AREGTYPE}, {"mode": 0o644}, {"uid": 1},
    {"uname": "owner"}, {"mtime": 1}, {"linkname": "other"},
])
def test_only_canonical_ustar_regular_headers(tmp_path, header):
    _reject(tmp_path, _tar([(CATALOG, b"file")], headers=header))


@pytest.mark.parametrize(("old", "new"), [
    (b'"format":1', b'"format":true'), (b'"format":1', b'"format":2'),
    (b'"format":1', b'"format":1,"format":1'), (b'"format":1', b'"extra":1,"format":1'),
    (str(CUTOFF).encode(), b'-1'), (str(CUTOFF).encode(), b'1.0'), (str(CUTOFF).encode(), b'false'),
    (str(CUTOFF).encode(), b'01'), (str(CUTOFF).encode(), b'NaN'),
    (b'"bytes":1', b'"bytes":true'), (b'"bytes":1', b'"bytes":2'), (b'"bytes":1', b'"bytes":1,"bytes":1'),
    (b'"files":[', b'"files": ['), (b'"sha256"', b'"digest"'), (b'catalog.sqlite3', b'catalog.sqlite4'),
    (b'}]', b'}] '), (b'}]', b'}]\xff'),
])
def test_manifest_must_match_writer_encoding_and_each_record(tmp_path, old, new):
    entries = [(CATALOG, b"x")]
    original = _encode(_inventory(entries))
    assert old in original
    _reject(tmp_path, _tar(entries, manifest=original.replace(old, new)))


@pytest.mark.parametrize("damage", [
    "checksum", "file-pad", "missing-manifest", "manifest-pad", "manifest-data", "truncated", "trailing",
    "zero-trailer", "end-padding", "huge-manifest", "huge-file", "short-header",
])
def test_reject_damage_and_ignore_untrusted_size_for_allocation(tmp_path, damage):
    plain = bytearray(_tar([(CATALOG, b"x")]))
    if damage == "checksum":
        plain[148] ^= 1
    elif damage == "file-pad":
        plain[513] = 1
    elif damage == "missing-manifest":
        plain[1024:] = bytes(len(plain) - 1024)
    elif damage == "manifest-pad":
        plain[2047] = 1
    elif damage == "manifest-data":
        plain[1537] ^= 1
    elif damage == "truncated":
        plain.pop()
    elif damage == "trailing":
        plain.extend(plain)
    elif damage == "zero-trailer":
        plain.extend(bytes(10240))
    elif damage == "end-padding":
        plain[-1] = 1
    elif damage == "short-header":
        plain = plain[:180]
    else:
        offset, name = (0, CATALOG) if damage == "huge-file" else (1024, MANIFEST)
        huge = tarfile.TarInfo(name)
        huge.mode = 0o600
        huge.size = 2**33 - 1
        plain[offset:offset + 512] = huge.tobuf(tarfile.USTAR_FORMAT)
    _reject(tmp_path, plain)


@pytest.mark.parametrize("unsafe", ["occupied", "linked", "child-link"])
def test_never_overwrite_or_follow_a_staging_link(tmp_path, unsafe):
    stage = tmp_path / "stage"
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    if unsafe == "linked":
        stage.symlink_to(outside, target_is_directory=True)
    else:
        stage.mkdir()
        if unsafe == "child-link":
            (stage / "private").symlink_to(outside, target_is_directory=True)
        else:
            (stage / "keep").write_bytes(b"unchanged")
    with pytest.raises((ValueError, OSError)):
        restore_archive.unpack(io.BytesIO(_tar([(CATALOG, b"new")])), stage)
    assert not list(outside.iterdir())
    if unsafe == "occupied":
        assert (stage / "keep").read_bytes() == b"unchanged"
