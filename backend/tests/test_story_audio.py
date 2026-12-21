"""Recording permissions and measured durations for a complete story write."""
from __future__ import annotations

from types import SimpleNamespace

import pytest
from helpers import make_wav

from app import catalog, records, storage
from app.config import get_settings
from app.providers.base import mp3_duration

_FRAME = b"\xff\xfb\x90\x00" + bytes(413)  # 1152 samples at 44.1 kHz


def test_strict_mp3_requires_complete_frames_without_changing_generation():
    data = _FRAME + _FRAME[:-1]
    assert mp3_duration(data) == 2 * 1152 / 44100
    for damaged in (data, _FRAME + b"\xff", _FRAME + b"junk" + _FRAME):
        with pytest.raises(ValueError):
            mp3_duration(damaged, strict=True)
    tagged = b"ID3\x04" + bytes(6) + _FRAME + b"TAG" + bytes(125)
    assert mp3_duration(tagged, strict=True) == 1152 / 44100


@pytest.fixture
def library(tmp_path):
    from app import story_audio

    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        owner = records.create_account(db, "owner")
        writer = records.create_account(db, "writer")
        guest = records.create_account(db, "guest", kind="guest")
        project = records.create_project(db, owner, "This story")
        other = records.create_project(db, owner, "Other story")
        for actor in (writer, guest):
            db.execute("INSERT INTO memberships VALUES (?, ?, 'editor')", (project, actor))

        def add(actor, *, take=None, attached=None, data=None, suffix=".wav"):
            source = storage.save_audio(make_wav() if data is None else data, suffix=suffix, meta={"duration": 1})
            media = records.register_media(db, actor, "audio", source)
            if take:
                db.execute("INSERT INTO private_takes VALUES (?, ?)", (media, take))
            if attached:
                db.execute("INSERT INTO project_audio VALUES (?, ?)", (attached, media))
            return {"audioId": source, "sourceDuration": 1}, media

        yield SimpleNamespace(
            db=db, writer=writer, owner=owner, guest=guest, project=project, other=other, add=add,
            resolve=lambda actor, *clips: story_audio.resolve(db, actor, project, list(clips)),
            linked=lambda *clips: story_audio.linked(db, project, list(clips)),
        )


def test_exact_sources_and_read_only_link_check(library):
    s = library
    own, own_id = s.add(s.writer)
    take, take_id = s.add(s.guest, take=s.project)
    shared, shared_id = s.add(s.owner, take=s.project, attached=s.project)
    elsewhere, _ = s.add(s.owner, attached=s.other)
    before = s.db.total_changes
    assert s.resolve(s.writer) == set()
    assert s.resolve(s.writer, own, shared, own) == {own_id, shared_id}
    assert s.resolve(s.guest, take, shared) == {take_id, shared_id}
    assert s.db.total_changes == before

    # Reopening must still present the timeline for repair when a file is missing.
    storage.audio_path(shared["audioId"]).unlink()
    assert s.linked(shared, shared)
    assert not s.linked()
    assert not s.linked(elsewhere)
    assert not s.linked(shared, own)
    assert s.db.total_changes == before
    # A non-audio row with the same source name must not disappear from the comparison.
    voice = records.register_media(s.db, s.owner, "voice", shared["audioId"])
    s.db.execute("INSERT INTO project_audio VALUES (?, ?)", (s.project, voice))
    assert not s.linked(shared)
    s.db.execute("DELETE FROM project_audio WHERE project_id=?", (s.project,))
    assert s.linked()


def test_forbidden_sources_are_rejected_before_inspecting_any_files(library):
    s = library
    own, _ = s.add(s.writer)
    storage.audio_path(own["audioId"]).unlink()
    voice = storage.save_voice_reference(make_wav(), "sample")["id"]
    records.register_media(s.db, s.writer, "voice", voice)
    for denied in (
        {"audioId": "unknown", "sourceDuration": 1},
        {"audioId": voice, "sourceDuration": 1},
        s.add(s.owner)[0],
        s.add(s.owner, attached=s.other)[0],
        s.add(s.owner, take=s.project)[0],
        s.add(s.writer, take=s.other)[0],
    ):
        with pytest.raises(PermissionError):
            s.resolve(s.writer, own, denied)
    with pytest.raises(PermissionError):
        s.resolve(s.guest, s.add(s.guest)[0])


def test_use_payload_duration_and_check_every_clip(library):
    s = library
    wav, wid = s.add(s.writer, data=make_wav(2, channels=2))
    mp3, mid = s.add(s.writer, data=_FRAME * 12, suffix=".mp3")
    for source, media, actual in [(wav, wid, 2), (mp3, mid, mp3_duration(_FRAME * 12))]:
        valid = {**source, "sourceDuration": actual}
        assert s.resolve(s.writer, valid) == {media}
        assert s.resolve(s.writer, {**valid, "sourceDuration": actual + 0.5e-9}) == {media}
        for claimed in [1, actual - 2e-9, actual + 2e-9, float("nan")]:
            with pytest.raises(ValueError):
                s.resolve(s.writer, valid, {**source, "sourceDuration": claimed})


@pytest.mark.parametrize("fault", ["missing", "empty", "junk", "truncated", "zero_rate", "partial", "ambiguous",
                                  "link", "folder_link", "hardlink", "directory", "truncated_mp3"])
def test_missing_damaged_or_ambiguous_media_is_not_saved(library, tmp_path, fault):
    s = library
    if fault == "truncated_mp3":
        clip, _ = s.add(s.writer, data=_FRAME * 2 + _FRAME[:-1], suffix=".mp3")
        clip["sourceDuration"] = mp3_duration(_FRAME * 3)
    else:
        clip, _ = s.add(s.writer)
    path = storage.audio_path(clip["audioId"])
    data = path.read_bytes()
    if fault == "missing":
        path.unlink()
    elif fault == "empty":
        path.write_bytes(b"")
    elif fault == "junk":
        path.write_bytes(b"not a WAV")
    elif fault == "truncated":
        path.write_bytes(data[:-1])
    elif fault == "zero_rate":
        path.write_bytes(data[:24] + bytes(4) + data[28:])
    elif fault == "partial":
        path.write_bytes(data[:40] + (len(data) - 45).to_bytes(4, "little") + data[44:])
        clip["sourceDuration"] = 23999 / 24000
    elif fault == "ambiguous":
        path.with_suffix(".mp3").write_bytes(_FRAME)
    elif fault == "link":
        path.symlink_to(path.rename(tmp_path / "elsewhere"))
    elif fault == "folder_link":
        folder = get_settings().audio_dir
        folder.symlink_to(folder.rename(tmp_path / "elsewhere"), target_is_directory=True)
    elif fault == "hardlink":
        (tmp_path / "elsewhere").hardlink_to(path)
    elif fault == "directory":
        path.unlink()
        path.mkdir()
    with pytest.raises(ValueError):
        s.resolve(s.writer, clip)


def test_mp3_size_limit_is_per_recording(library, monkeypatch):
    from app import story_audio

    s = library
    first, mid = s.add(s.writer, data=_FRAME, suffix=".mp3")
    second, sid = s.add(s.writer, data=_FRAME, suffix=".mp3")
    first["sourceDuration"] = second["sourceDuration"] = 1152 / 44100
    monkeypatch.setattr(story_audio, "_MAX_MP3", len(_FRAME))
    assert s.resolve(s.writer, first, first, second) == {mid, sid}
    large, _ = s.add(s.writer, data=_FRAME * 2, suffix=".mp3")
    large["sourceDuration"] = 2 * 1152 / 44100
    with pytest.raises(ValueError):
        s.resolve(s.writer, large)
