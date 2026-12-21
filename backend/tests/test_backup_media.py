"""A backup includes exactly the recordings belonging to its frozen catalog."""
from __future__ import annotations

import hashlib
import io
import json
import os
import wave
from types import SimpleNamespace

import pytest

from app import catalog, legacy_inventory, records, story_documents, story_format

_REJECTED = (ValueError, OSError, catalog.CatalogError)


def _collect(s):
    from app import backup_media

    backup_media.collect(s.db, s.data, s.stage)


def _wav(channels=1):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as out:
        out.setparams((channels, 2, 44100, 0, "NONE", ""))
        out.writeframes(b"\x02\x00" * 44100 * channels)
    return buf.getvalue()


def _files(root):
    return {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}


@pytest.fixture
def frozen(tmp_path):
    path = tmp_path / "catalog.db"
    data, stage = tmp_path / "source", tmp_path / "stage"
    stage.mkdir()
    for area in ("audio", "voices"):
        (data / area).mkdir(parents=True)
    catalog.migrate(path)
    with catalog.connect(path) as db:
        owner = records.create_account(db, "Owner")
        guest = records.create_account(db, "Editor", kind="guest")
        records.create_project(db, owner, "Copy", project_id="copy")
        db.execute("INSERT INTO project_lifecycle VALUES ('copy','trash',2)")
        wav = _wav()

        def add(source, kind="audio", who=owner, suffix=".wav"):
            folder = data / ("audio" if kind == "audio" else "voices")
            (folder / (source + suffix)).write_bytes(wav)
            meta = {"id": source, "bytes": len(wav), "suffix": suffix, "name": "Reference"}
            (folder / (source + ".json")).write_text(json.dumps(meta))
            return records.register_media(db, who, kind, source)

        current, old, gone = add("current"), add("old"), add("gone")
        for media in (current, old, gone):
            db.execute("INSERT INTO retired_takes VALUES (?)", (media,))
        db.execute("INSERT INTO recording_hashes VALUES (?,?,?)", (current, ".wav", hashlib.sha256(wav).hexdigest()))
        db.execute("INSERT INTO project_audio VALUES ('copy',?)", (current,))
        for revision, source in ((1, "old"), (2, "current")):
            clip = {"id": "line", "trackId": "track", "audioId": source, "label": "Line", "start": 0,
                    "offset": 0, "duration": 0.5, "sourceDuration": 1, "gain": 1, "fadeIn": 0, "fadeOut": 0}
            raw = story_format.encode({"schemaVersion": 1, "project": {
                "id": "copy", "name": "Copy", "clips": [clip],
                "tracks": [{"id": "track", "type": "voice", "name": "Lines"}],
            }})
            if revision == 1:
                db.execute("INSERT INTO story_versions VALUES ('copy',1,?,100)", (raw,))
                tag = story_documents._etag(raw, 1)
                db.execute("INSERT INTO version_names VALUES ('copy',1,'Opening',?)", (tag,))
                db.execute("INSERT INTO version_audio VALUES ('copy',1,?)", (old,))
            else:
                db.execute("INSERT INTO story_documents VALUES ('copy',2,?)", (raw,))
        mix = _wav(2)
        db.execute("INSERT INTO approved_mixes VALUES ('copy',?,?,?,?,?)",
                   (owner, "a"*32, tag, hashlib.sha256(mix).hexdigest(), mix))
        add("personal")
        add("personal", "voice")
        private = add("draft", who=guest)
        db.execute("INSERT INTO private_takes VALUES (?, 'copy')", (private,))
        db.execute("INSERT INTO generation_jobs VALUES ('job','copy',?,?,'voice','speech','stub',?,"
                   "'done',1,2,3,?,'draft',1,44100,'audio/wav')", (guest, "f"*36, bytes(32), private))
        yield SimpleNamespace(db=db, data=data, stage=stage, audio=data / "audio")


def test_private_personal_voice_and_both_surviving_copy_links(frozen):
    s = frozen
    files = _files(s.data)
    (s.audio / "orphan.wav").write_bytes(_wav())
    (s.audio / "unregistered.json").symlink_to("current.json")
    (s.data / "unrelated").write_bytes(b"loose")
    s.db.execute("PRAGMA query_only=ON")
    _collect(s)
    assert _files(s.stage) == {k: v for k, v in files.items() if k.stem != "gone"}
    assert len(_files(s.stage)) == 10
    assert all((s.stage / file).stat().st_mode & 0o077 == 0 for file in _files(s.stage))


def test_unlinked_retired_files_can_already_be_gone_and_expired_story_still_has_mix(frozen):
    s = frozen
    (s.audio / "gone.wav").unlink()
    for table in ("version_audio", "version_names", "story_versions"):
        s.db.execute(f"DELETE FROM {table}")
    s.db.execute("INSERT INTO retired_versions VALUES ('copy',1)")
    _collect(s)
    assert not any(p.stem in ("old", "gone") for p in s.stage.rglob("*"))


@pytest.mark.parametrize("statement", [
    "DELETE FROM project_audio",
    "DELETE FROM version_audio",
    "UPDATE version_audio SET media_id=(SELECT media_id FROM project_audio)",
    "UPDATE version_names SET version='changed'",
    "UPDATE recording_hashes SET suffix='.mp3'",
    "UPDATE recording_hashes SET sha256=lower(hex(zeroblob(32)))",
    "UPDATE generation_jobs SET audio_id='personal'",
    "UPDATE generation_jobs SET duration=0.8",
    "UPDATE generation_jobs SET mime='audio/mpeg'",
    "DELETE FROM private_takes",
    "UPDATE approved_mixes SET sha256=lower(hex(zeroblob(32)))",
    "UPDATE approved_mixes SET version='wrong'",
])
def test_catalog_mismatch(frozen, statement):
    frozen.db.execute(statement)
    with pytest.raises(_REJECTED):
        _collect(frozen)


def test_bad_approved_header_even_when_checksum_matches(frozen):
    payload = bytes(48)
    frozen.db.execute("UPDATE approved_mixes SET wav=?, sha256=?", (payload, hashlib.sha256(payload).hexdigest()))
    with pytest.raises(_REJECTED):
        _collect(frozen)


@pytest.mark.parametrize("file", [
    "audio/draft.wav", "audio/draft.json", "audio/old.wav", "audio/current.wav",
    "audio/personal.json", "voices/personal.wav", "voices/personal.json",
])
def test_missing_registered(frozen, file):
    (frozen.data / file).unlink()
    with pytest.raises(_REJECTED):
        _collect(frozen)


@pytest.mark.parametrize("file", ["draft.wav", "draft.json"])
@pytest.mark.parametrize("hard", [False, True])
def test_reject_links(frozen, file, hard):
    path = frozen.audio / file
    original = path.rename(frozen.data / "outside")
    if hard:
        path.hardlink_to(original)
    else:
        path.symlink_to(original)
    with pytest.raises(_REJECTED):
        _collect(frozen)


@pytest.mark.parametrize("folder", ["source", "audio", "target", "target-audio"])
def test_reject_linked_directories(frozen, tmp_path, folder):
    path = {"source": frozen.data, "audio": frozen.audio, "target": frozen.stage,
            "target-audio": frozen.stage / "audio"}[folder]
    if not path.exists():
        path.mkdir()
    original = path.rename(tmp_path / "outside")
    path.symlink_to(original, target_is_directory=True)
    with pytest.raises(_REJECTED):
        _collect(frozen)


@pytest.mark.parametrize("file", ["personal.mp3", "personal.wav.part", "draft.json", "old.wav"])
def test_partial_ambiguous_or_truncated(frozen, file):
    path = frozen.audio / file
    if file == "old.wav":
        path.write_bytes(bytes(path.stat().st_size))  # unpinned but still needed in history
    else:
        path.write_bytes(b"invalid")
    with pytest.raises(_REJECTED):
        _collect(frozen)


@pytest.mark.parametrize("change", ["sidecar", "other", "new-suffix"])
def test_racing_writer(frozen, monkeypatch, change):
    original = legacy_inventory._item

    def after(*args, **kwargs):
        item = original(*args, **kwargs)
        if item.source_id == "current":
            if change == "sidecar":
                with (frozen.audio / "current.json").open("a") as stream:
                    stream.write("\n")
            elif change == "new-suffix":
                (frozen.audio / "current.mp3").write_bytes(b"second")
            else:
                (frozen.audio / "future.wav").write_bytes(b"new unrelated job")
        return item

    monkeypatch.setattr(legacy_inventory, "_item", after)
    if change == "other":
        _collect(frozen)
        assert not (frozen.stage / "audio" / "future.wav").exists()
    else:
        with pytest.raises(_REJECTED):
            _collect(frozen)


def test_payload_reads_are_bounded(frozen, monkeypatch):
    path = frozen.audio / "personal.wav"
    path.write_bytes(b"\0" * 3_000_000)
    (frozen.audio / "personal.json").write_text('{"id":"personal","bytes":3000000,"suffix":".wav"}')
    reads = []
    real_read = os.read

    def bounded(fd, size):
        if os.fstat(fd).st_size == 3_000_000:
            reads.append(size)
        return real_read(fd, size)

    monkeypatch.setattr(os, "read", bounded)
    _collect(frozen)
    assert len(reads) >= 3 and max(reads) <= 1024 * 1024


def test_approval_checks_retained_version(frozen):
    frozen.db.execute("UPDATE approved_mixes SET version=?", ('"1-' + "a"*64 + '"',))
    with pytest.raises(_REJECTED):
        _collect(frozen)


@pytest.mark.parametrize("fallback", [False, True])
def test_large_approval_checks_last_chunk(frozen, fallback):
    s = frozen
    buf = io.BytesIO()
    with wave.open(buf, "wb") as out:
        out.setparams((2, 2, 44100, 0, "NONE", ""))
        out.writeframes(bytes(2_097_152))
    payload = buf.getvalue()
    s.db.execute("UPDATE approved_mixes SET wav=?, sha256=?", (payload, hashlib.sha256(payload).hexdigest()))
    if fallback:
        s.db = SimpleNamespace(execute=s.db.execute)
    _collect(s)
    s.db.execute("UPDATE approved_mixes SET wav=?", (payload[:-1] + b"\x01",))
    s.stage = s.stage.parent / "fresh"
    s.stage.mkdir()
    with pytest.raises(_REJECTED):
        _collect(s)


def test_changed_staged_recording(frozen, monkeypatch):
    from app import story_audio

    original = story_audio._read

    def change(folder, source, snapshot):
        if source == "current":
            with (frozen.stage / "audio" / "current.wav").open("r+b") as stream:
                stream.seek(-1, 2)
                stream.write(b"\xff")
        return original(folder, source, snapshot)

    monkeypatch.setattr(story_audio, "_read", change)
    with pytest.raises(_REJECTED):
        _collect(frozen)
