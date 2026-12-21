"""A queued cloned line needs the same sample and current authority at use."""
from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager

import pytest
from helpers import FakeProvider, make_wav, wait_for_job
from test_private_jobs import KEY, _pause_load
from test_private_jobs import story as story

from app import catalog, grants, records, storage

SPEECH = "/v1/audio/speech"


def grant(s, enabled=True):
    with catalog.connect(s.path) as db:
        grants.change(db, s.speaker, s.project, account_id=s.ids["editor"],
                      permission="voice", voice_id=s.voice_id, enabled=enabled)


@pytest.fixture
def approved(story):
    s = story
    # The speaker is neither the story Owner nor a participant.
    with catalog.connect(s.path) as db:
        s.speaker = records.create_account(db, "Private narrator")
        db.execute("UPDATE media SET owner_id=? WHERE id=?", (s.speaker, s.voice_id))
        s.second = storage.save_voice_reference(make_wav(), "Other sample")["id"]
        s.other_voice = records.register_media(db, s.speaker, "voice", s.second)
    grant(s)
    s.clone = "clone:" + s.voice_id
    return s


def test_exact_source_original_request_and_playback_after_revocation(api, approved):
    s = approved
    body = {"input": "a line", "voice_id": s.clone}
    reply = api.post(SPEECH, headers=KEY, json=body)
    assert reply.status_code == 200
    assert api.post(SPEECH, headers=KEY, json=body).json() == reply.json()
    conflicting = api.post(SPEECH, headers=KEY, json={**body, "voice_id": s.sample})
    assert conflicting.status_code == 409
    with catalog.connect(s.path) as db:
        row, = db.execute("SELECT * FROM generation_jobs")
        original = json.dumps(["a line", s.clone, None, None, {}], separators=(",", ":")).encode()
        assert row["digest"] == hashlib.sha256(original).digest()
        assert s.sample not in str(dict(row))
    grant(s, False)
    assert api.post(SPEECH, json=body).status_code == 403
    assert api.get(reply.json()["audio_url"]).content == make_wav()
    assert [req.voice_id for req in s.voice.generate_calls] == [s.sample]
    assert not any(x in reply.text for x in (s.sample, s.clone, "Private narrator"))


def test_clone_requires_exact_person_project_and_granted_media(api, approved):
    s = approved
    for voice in ("clone:" + s.other_voice, "clone:" + s.sample, s.second, "clone:default",
                  "clone:" + "A" * 32, s.clone + "0", "clone:", "clone:" + "a" * 31):
        assert api.post(SPEECH, json={"input": "line", "voice_id": voice}).status_code == 403
    for name, scope in (("editor", s.other), ("owner", s.project), ("editor", None)):
        s.select(name, scope)
        denied = api.post(SPEECH, json={"input": "line", "voice": s.clone})
        assert denied.status_code == 403 and s.clone not in denied.text
    assert not s.voice.load_calls and not s.voice.generate_calls
    with catalog.connect(s.path) as db:
        assert not db.execute("SELECT * FROM generation_jobs").fetchone()


def test_cannot_substitute_the_builtin_or_conflicting_voice(api, approved):
    s = approved
    for alias, primary in (("default", s.clone), ("default", s.sample), (s.sample, s.clone),
                           (s.clone, s.second)):
        r = api.post(SPEECH, json={"input": "line", "voice": alias, "voice_id": primary})
        assert r.status_code == 403
    with catalog.connect(s.path) as db:
        db.execute("UPDATE media SET source_id='default' WHERE id=?", (s.voice_id,))
    assert api.post(SPEECH, json={"input": "line", "voice_id": s.clone}).status_code == 403
    assert not s.voice.load_calls and not s.voice.generate_calls


@pytest.mark.parametrize("provider,remote", [("stub-voice", False), ("chatterbox", True), ("cloud", True)])
def test_private_reference_never_reaches_other_providers(api, approved, use_providers, provider, remote):
    fake = FakeProvider(provider, remote=remote)
    use_providers(fake)
    for voice in (approved.sample, approved.clone):
        r = api.post(SPEECH, json={"input": "line", "provider": provider, "voice_id": voice})
        assert r.status_code == 403
    assert not fake.load_calls and not fake.generate_calls
    assert api.get("/v1/jobs").json()["jobs"] == []


def test_references_are_for_speech_only(api, approved):
    for path in ("/v1/audio/music", "/v1/audio/sfx"):
        for voice in (approved.clone, approved.sample):
            assert api.post(path, json={"prompt": "line", "voice_id": voice}).status_code == 403
    assert api.get("/v1/jobs").json()["jobs"] == []


def test_non_speech_voice_alias_cannot_hide_a_clone(api, approved, monkeypatch):
    s = approved
    for actor in ("project", "personal", "legacy"):
        if actor == "personal":
            s.select("owner", None)
        if actor == "legacy":
            monkeypatch.delenv("STORY_CATALOG")
            monkeypatch.delenv("STORY_ORIGIN")
        for voice in ([s.clone] if actor == "legacy" else [s.clone, s.sample]):
            for path in ("/v1/audio/music", "/v1/audio/sfx"):
                r = api.post(path, json={"prompt": "line", "voice_id": "default", "voice": voice})
                assert r.status_code == 403 and voice not in r.text
    assert not s.music.load_calls and not s.sfx.load_calls


def test_personal_and_legacy_support_source_but_never_clone_tokens(api, story, monkeypatch):
    s = story
    s.select("owner", None)
    for legacy in (False, True):
        if legacy:
            monkeypatch.delenv("STORY_CATALOG")
            monkeypatch.delenv("STORY_ORIGIN")
        for endpoint in (SPEECH, "/v1/audio/music", "/v1/audio/sfx"):
            r = api.post(endpoint, json={"prompt": "line", "voice_id": "clone:" + s.voice_id})
            assert r.status_code == 403
        hidden = {"prompt": "line", "voice": "default", "voice_id": "clone:" + s.voice_id}
        assert api.post(SPEECH, json=hidden).status_code == 403
        assert api.post(SPEECH, json={"input": "line", "voice": s.sample}).status_code == 200
    assert [req.voice_id for req in s.voice.generate_calls] == [s.sample, s.sample]


def test_owner_clone_and_builtins_still_work(api, story, use_providers):
    s = story
    s.select("owner")
    assert api.post(SPEECH, json={"input": "line", "voice": "clone:" + s.voice_id}).status_code == 200
    assert s.voice.generate_calls[0].voice_id == s.sample
    stub = FakeProvider("stub-voice")
    use_providers(stub)
    s.select("editor")
    for voice in (None, "default", "stub-a", "stub-b"):
        assert api.post(SPEECH, json={"input": "line", "voice_id": voice}).status_code == 200
        assert stub.generate_calls[-1].voice_id == voice


def test_missing_source_refused_before_reservation(api, approved):
    s = approved
    storage.voice_reference_path(s.sample).unlink()
    for voice in (s.sample, s.clone):
        r = api.post(SPEECH, json={"input": "line", "voice_id": voice})
        assert r.status_code == 403 and s.sample not in r.text
    assert not s.voice.load_calls and not s.voice.generate_calls
    assert api.get("/v1/jobs").json()["jobs"] == []


def failed(api, reply, s):
    job = wait_for_job(api, reply.json()["id"])
    assert job["status"] == "error" and job["error"] == "generation failed"
    assert job["audio_id"] is job["audio_url"] is None
    assert not any(x in str(job) for x in (s.clone, s.sample, str(s.path), "Private narrator"))
    assert not s.voice.generate_calls


def test_revoke_while_queued(api, approved, monkeypatch):
    s = approved
    started = _pause_load(s.music, monkeypatch)
    blocker = api.post("/v1/audio/music", json={"prompt": "held"}).json()
    try:
        assert started.wait(3)
        r = api.post(SPEECH + "?wait=false", json={"input": "line", "voice_id": s.clone})
        assert r.status_code == 202 and r.json()["status"] == "queued"
        grant(s, False)
    finally:
        s.music.release_load.set()
    assert wait_for_job(api, blocker["id"])["status"] == "done"
    failed(api, r, s)


@pytest.mark.parametrize("change", ["revoke", "owner", "source", "bytes", "missing", "remote"])
def test_revalidate_after_model_load(api, approved, monkeypatch, change):
    s = approved
    started = _pause_load(s.voice, monkeypatch)
    r = api.post(SPEECH + "?wait=false", json={"input": "line", "voice_id": s.clone})
    try:
        assert r.status_code == 202 and started.wait(3)
        path = storage.voice_reference_path(s.sample)
        if change == "revoke":
            grant(s, False)
        elif change == "owner":
            s.speaker = s.ids["owner"]
            with catalog.connect(s.path) as db:
                db.execute("UPDATE media SET owner_id=? WHERE id=?", (s.speaker, s.voice_id))
            grant(s)
        elif change == "source":
            replacement = storage.save_voice_reference(make_wav(), "Replacement")["id"]
            with catalog.connect(s.path) as db:
                db.execute("UPDATE media SET source_id=? WHERE id=?", (replacement, s.voice_id))
        elif change == "bytes":
            data = bytearray(path.read_bytes())
            data[-1] ^= 1
            path.write_bytes(data)
        elif change == "missing":
            path.unlink()
        else:
            s.voice.remote = True
    finally:
        s.voice.release_load.set()
    failed(api, r, s)


def test_last_grant_check_follows_reference_preparation(api, approved, monkeypatch):
    s = approved
    started = _pause_load(s.voice, monkeypatch)
    r = api.post(SPEECH + "?wait=false", json={"input": "line", "voice_id": s.clone})
    try:
        assert r.status_code == 202 and started.wait(3)
        prepare = storage.verified_voice_reference
        entered = []

        @contextmanager
        def revoke_after_copy(source, digest):
            with prepare(source, digest):
                entered.append(source)
                grant(s, False)
                yield

        monkeypatch.setattr(storage, "verified_voice_reference", revoke_after_copy)
    finally:
        s.voice.release_load.set()
    failed(api, r, s)
    assert entered == [s.sample]


def test_provider_failure_hides_private_reference(api, approved, monkeypatch, caplog):
    s = approved

    def broken(req):
        raise ValueError(f"Private narrator at {s.path.parent}/{req.voice_id}.wav")

    monkeypatch.setattr(s.voice, "generate", broken)
    r = api.post(SPEECH + "?wait=false", json={"input": "line", "voice_id": s.clone})
    assert r.status_code == 202
    failed(api, r, s)
    assert "Private narrator" not in caplog.text and s.sample not in caplog.text
