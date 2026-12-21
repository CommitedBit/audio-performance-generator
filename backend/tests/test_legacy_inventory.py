"""Inventory is read-only. Every test uses a disposable legacy data directory."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import pytest

from app import storage
from app.config import get_settings
from app.legacy_inventory import Issue, Item, scan


@pytest.fixture
def root(tmp_path):
    copy = tmp_path / "copy"
    (copy / "audio").mkdir(parents=True)
    (copy / "voices").mkdir()
    return copy


def _pair(folder, stem="take", suffix=".wav", data=b"data", **fields):
    payload = folder / (stem + suffix)
    payload.write_bytes(data)
    record = {"id": stem, "suffix": suffix, "bytes": len(data), **fields}
    (folder / (stem + ".json")).write_text(json.dumps(record))
    return payload


def test_both_writers_exact_hashes_with_no_writes(monkeypatch):
    root = get_settings().data_dir
    expected = []
    for kind, suffixes in (("voice", [".wav", ".flac", ".ogg", ".m4a", ".mp3"]), ("audio", [".mp3", ".wav"])):
        for suffix in suffixes:
            data = b"private bytes" if kind == "voice" else b"a" * 2_100_001
            if kind == "audio":
                source = storage.save_audio(data, suffix=suffix, meta={"prompt": "private text"})
                folder = root / "audio"
            else:
                source = storage.save_voice_reference(data, "private name", suffix=suffix)["id"]
                folder = root / "voices"
            metadata = (folder / (source + ".json")).read_bytes()
            expected.append(Item(kind, source, suffix, len(data), hashlib.sha256(data).hexdigest(),
                                 hashlib.sha256(metadata).hexdigest()))
    expected.sort(key=lambda item: (item.kind, item.source_id))
    before = {p: p.stat().st_mtime_ns for p in root.rglob("*")}
    read = os.read
    chunks = []

    def bounded(fd, size):
        assert 0 < size <= 1024 * 1024
        block = read(fd, size)
        chunks.append(len(block))
        return block

    monkeypatch.setattr(os, "read", bounded)
    assert scan(root) == (expected, [])
    assert sum(chunks) >= 4_200_002
    assert scan(root) == (expected, [])
    assert {p: p.stat().st_mtime_ns for p in root.rglob("*")} == before
    assert "private" not in repr(expected)


def test_distinct_namespaces_and_reserved_voice_id(root):
    for stem in ("same-ID_1", "default", "x" * 64):
        _pair(root / "audio", stem)
        _pair(root / "voices", stem, name="private")
    items, issues = scan(root)
    assert [(item.kind, item.source_id) for item in items] == [
        ("audio", "default"), ("audio", "same-ID_1"), ("audio", "x" * 64),
        ("voice", "same-ID_1"), ("voice", "x" * 64),
    ]
    assert issues == [Issue("voice", "default", "invalid_id")]


def test_reports_incomplete_conflicting_and_empty_pairs(root):
    folder = root / "audio"
    _pair(folder, "empty", data=b"")
    _pair(folder, "missing").unlink()
    (folder / "orphan.wav").write_bytes(b"data")
    _pair(folder, "multiple")
    (folder / "multiple.mp3").write_bytes(b"other")
    _pair(folder, "wrong", ".flac")
    _pair(folder, "valid")
    items, issues = scan(root)
    assert [i.source_id for i in items] == ["valid"]
    assert issues == [
        Issue("audio", "empty", "empty_payload"),
        Issue("audio", "missing", "missing_payload"),
        Issue("audio", "multiple", "multiple_payloads"),
        Issue("audio", "orphan", "missing_metadata"),
        Issue("audio", "wrong", "unsupported_suffix"),
    ]


@pytest.mark.parametrize("raw", [
    b"\xff", b"private text", b"[]", b"{}", b'{"id":"take","suffix":".wav","bytes":true}',
    b'{"id":"take","suffix":".wav","bytes":1.0}', b'{"id":"other","suffix":".wav","bytes":1}',
    b'{"id":"take","suffix":".mp3","bytes":1}', b'{"id":"take","suffix":".wav","bytes":99}',
    b'{"id":"other","id":"take","suffix":".wav","bytes":1}',
])
def test_invalid_sidecars_fail_closed(root, raw):
    _pair(root / "audio", data=b"x")
    (root / "audio/take.json").write_bytes(raw)
    assert scan(root) == ([], [Issue("audio", "take", "invalid_metadata")])


@pytest.mark.parametrize("fields", [{}, {"name": 2}, {"name": " "}, {"name": "\ud800"}])
def test_voice_needs_a_readable_name(root, fields):
    _pair(root / "voices", **fields)
    assert scan(root) == ([], [Issue("voice", "take", "invalid_metadata")])


def test_extra_files_and_invalid_names_are_not_disclosed(root):
    (root / "owner document").touch()
    (root / "audio/.hidden").touch()
    (root / "audio/secret.wav.bak").touch()
    (root / "voices/private file.wav").touch()
    (root / "voices/secret").mkdir()
    (root / "voices" / ("y" * 65 + ".wav")).touch()
    items, issues = scan(root)
    assert not items and len(issues) == 6
    assert {i.kind for i in issues} == {"root", "audio", "voice"}
    assert {i.reason for i in issues} == {"invalid_id", "unexpected_entry"}
    assert all(i.source_id == "" for i in issues)
    assert issues == sorted(issues, key=lambda i: (i.kind, i.source_id, i.reason))


def test_missing_and_wrong_directory_types_are_reported_without_creation(tmp_path):
    missing = tmp_path / "missing"
    assert scan(missing) == ([], [Issue("root", "", "missing_directory")])
    assert not missing.exists()
    (tmp_path / "audio").touch()
    assert scan(tmp_path) == ([], [
        Issue("audio", "", "not_directory"), Issue("voice", "", "missing_directory"),
    ])
    assert not (tmp_path / "voices").exists()


@pytest.mark.parametrize("target", [".", "audio", "voices", "audio/take.wav", "audio/take.json"])
def test_no_symlink_is_followed(root, tmp_path, target):
    _pair(root / "audio")
    entry = root / target
    outside = tmp_path / "outside"
    entry.rename(outside)
    entry.symlink_to(outside)
    kind = "root" if target == "." else "voice" if target == "voices" else "audio"
    stem = "take" if target.startswith("audio/") else ""
    items, issues = scan(root)
    assert issues == [Issue(kind, stem, "symlink")]
    assert [i.source_id for i in items] == (["take"] if target == "voices" else [])


@pytest.mark.parametrize("suffix", [".wav", ".json"])
def test_special_files_are_never_opened(root, monkeypatch, suffix):
    _pair(root / "audio")
    special = root / ("audio/take" + suffix)
    special.unlink()
    os.mkfifo(special)
    open_file = os.open

    def guard(name, flags, **kwargs):
        assert Path(name).name != special.name
        return open_file(name, flags, **kwargs)

    monkeypatch.setattr(os, "open", guard)
    assert scan(root) == ([], [Issue("audio", "take", "not_regular")])


def test_unreadable_files_report_only_the_safe_id(root, monkeypatch):
    _pair(root / "voices", name="do not disclose")
    open_file = os.open

    def denied(name, flags, **kwargs):
        if Path(name).name == "take.json":
            raise PermissionError("private local path")
        return open_file(name, flags, **kwargs)

    monkeypatch.setattr(os, "open", denied)
    assert scan(root) == ([], [Issue("voice", "take", "unreadable")])


def test_replaced_payload_during_hash_is_rejected(root, monkeypatch):
    payload = _pair(root / "audio", data=b"old content")
    read = os.read

    def replace(fd, size):
        data = read(fd, size)
        if data == b"old content":
            payload.write_bytes(b"replacement data")
        return data

    monkeypatch.setattr(os, "read", replace)
    assert scan(root) == ([], [Issue("audio", "take", "changed")])


def test_unpaired_links_still_report_symlinks(root):
    for name in ("payload.wav", "sidecar.json"):
        (root / "audio" / name).symlink_to(root / "outside")
    assert scan(root) == ([], [
        Issue("audio", "payload", "symlink"), Issue("audio", "sidecar", "symlink"),
    ])


def test_oversized_or_non_json_metadata_is_rejected(root):
    _pair(root / "audio", "large")
    path = root / "audio/large.json"
    # The first oversized byte is still valid JSON. Truncating in the middle
    # of a value would test malformed input even if the size guard was lost.
    path.write_text(path.read_text().ljust(1024 * 1024 + 1))
    _pair(root / "audio", "nonfinite", extra=float("nan"))
    assert scan(root) == ([], [
        Issue("audio", "large", "invalid_metadata"), Issue("audio", "nonfinite", "invalid_metadata"),
    ])


def test_directory_and_files_are_opened_relative_to_checked_descriptors(root, monkeypatch):
    _pair(root / "audio")
    opened = []
    open_file = os.open

    def guard(name, flags, *, dir_fd):
        assert flags & os.O_NOFOLLOW and flags & os.O_NONBLOCK
        assert (dir_fd is None) == (name == root)
        opened.append(name)
        return open_file(name, flags, dir_fd=dir_fd)

    monkeypatch.setattr(os, "open", guard)
    items, issues = scan(root)
    assert not issues and len(items) == 1
    assert set(opened) == {root, "audio", "voices", "take.wav", "take.json"}


def test_swap_for_link_between_stat_and_open_cannot_read_target(root, tmp_path, monkeypatch):
    payload = _pair(root / "audio")
    outside = tmp_path / "outside"
    outside.write_bytes(b"leak")
    open_file, read = os.open, os.read

    def replace(name, flags, **kwargs):
        if name == "take.wav":
            payload.unlink()
            payload.symlink_to(outside)
        return open_file(name, flags, **kwargs)

    def guard(fd, size):
        data = read(fd, size)
        assert data != b"leak"
        return data

    monkeypatch.setattr(os, "open", replace)
    monkeypatch.setattr(os, "read", guard)
    assert scan(root) == ([], [Issue("audio", "", "changed")])


def test_metadata_rewrite_while_payload_is_read_is_rejected(root, monkeypatch):
    _pair(root / "audio")
    read = os.read

    def rewrite(fd, size):
        block = read(fd, size)
        if block == b"data":
            (root / "audio/take.json").write_text("{}")
        return block

    monkeypatch.setattr(os, "read", rewrite)
    assert scan(root) == ([], [Issue("audio", "take", "changed")])


@pytest.mark.parametrize("directory,kind", [("audio", "audio"), ("voices", "voice")])
def test_optional_timestamps_must_be_finite_json_numbers(root, directory, kind):
    folder = root / directory
    for stem, value in (("integer", 1), ("number", 123.4)):
        _pair(folder, stem, name="valid", created_at=value)
    invalid = ("true", "null", '"bad"', '"\\ud800"', "1e999", "NaN", "9" * 500)
    for i, encoded in enumerate(invalid):
        stem = f"bad{i}"
        _pair(folder, stem, name="valid", created_at="timestamp")
        path = folder / f"{stem}.json"
        path.write_text(path.read_text().replace('"timestamp"', encoded))
    items, issues = scan(root)
    assert [item.source_id for item in items] == ["integer", "number"]
    assert issues == [Issue(kind, f"bad{i}", "invalid_metadata") for i in range(len(invalid))]


@pytest.mark.parametrize("suffix", [".wav", ".json"])
def test_rejects_hard_links_to_preserve_independent_bytes(root, tmp_path, suffix):
    _pair(root / "audio")
    source = root / ("audio/take" + suffix)
    os.link(source, tmp_path / "original")
    assert scan(root) == ([], [Issue("audio", "take", "hardlink")])
