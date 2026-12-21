"""Model-service jobs and recordings belong to one requester and one project scope."""
from __future__ import annotations

import hashlib
import secrets
import threading
import time
from types import SimpleNamespace

import pytest
from helpers import FakeProvider, make_wav, wait_for_job

from app import catalog, grants, records, roles, storage
from app.providers.base import Capability, VoiceInfo

ORIGIN = "https://story.test"


@pytest.fixture
def story(api, use_providers, tmp_path, monkeypatch):
    voice = FakeProvider("chatterbox")
    music = FakeProvider("music", Capability.MUSIC)
    sfx = FakeProvider("sfx", Capability.SFX)
    use_providers(voice, music, sfx)
    path = tmp_path / "catalog.db"
    catalog.migrate(path)
    ids, tokens = {}, {}
    with catalog.connect(path) as db:
        for name in ("owner", "editor"):
            uid = ids[name] = records.create_account(db, name)
            db.execute("INSERT INTO credentials VALUES (?, ?, ?, ?, 0)", (uid, name, b"", b""))
            token = tokens[name] = secrets.token_urlsafe(32)
            db.execute("INSERT INTO sessions VALUES (?, ?, ?)",
                       (hashlib.sha256(token.encode()).digest(), uid, int(time.time()) + 300))
        project = records.create_project(db, ids["owner"], "First")
        other = records.create_project(db, ids["owner"], "Other")
        for pid in (project, other):
            db.execute("INSERT INTO memberships VALUES (?, ?, 'editor')", (pid, ids["editor"]))
        sample = storage.save_voice_reference(make_wav(), "Private sample")["id"]
        voice_id = records.register_media(db, ids["owner"], "voice", sample)

    def select(name, scope=project):
        api.headers.update({
            "Origin": ORIGIN, "Cookie": f"__Host-story={tokens[name]}", "X-Story-Account": ids[name],
        })
        api.headers.pop("X-Story-Project", None)
        if scope is not None:
            api.headers["X-Story-Project"] = scope

    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    select("editor")
    return SimpleNamespace(
        path=path, select=select, ids=ids, project=project, other=other,
        voice=voice, music=music, sfx=sfx, sample=sample, voice_id=voice_id,
    )


def _pause_load(provider, monkeypatch):
    started = threading.Event()
    load = provider._load
    provider.release_load.clear()

    def blocked():
        started.set()
        return load()

    monkeypatch.setattr(provider, "_load", blocked)
    return started


def test_private_jobs_filter_before_limit_and_isolate_personal_and_project_work(api, story):
    s = story
    jobs = []
    for name, scope, kind in (
        ("editor", s.project, "speech"), ("owner", s.project, "music"),
        ("editor", s.other, "sfx"), ("editor", None, "speech"),
    ):
        s.select(name, scope)
        response = api.post(f"/v1/audio/{kind}", json={"prompt": "private text"})
        assert response.status_code == (200 if kind == "speech" else 202)
        job = wait_for_job(api, response.json()["id"])
        assert job["status"] == "done"
        for private in (s.ids[name], s.project, s.other, str(s.path), "private text"):
            assert private not in response.text and private not in str(job)
        jobs.append((name, scope, job))

    for name, scope, own in jobs:
        s.select(name, scope)
        assert api.get("/v1/jobs?limit=1").json()["jobs"] == [own]
        assert api.get("/v1/jobs").json()["jobs"] == [own]
        assert api.get(own["audio_url"]).status_code == 200
        for _, _, job in jobs:
            if job != own:
                for request in (api.get, api.delete):
                    hidden = request(f"/v1/jobs/{job['id']}")
                    assert hidden.status_code == 404 and hidden.json() == request("/v1/jobs/unknown").json()
                assert api.get(job["audio_url"]).status_code in (403, 404)


def test_legacy_jobs_stay_separate_in_both_directions(api, story, monkeypatch):
    with monkeypatch.context() as legacy:
        legacy.delenv("STORY_CATALOG")
        legacy.delenv("STORY_ORIGIN")
        old = api.post("/v1/audio/speech", json={"input": "legacy"}).json()
        assert old["status"] == "done"
    assert api.get("/v1/jobs").json()["jobs"] == []
    assert api.get(f"/v1/jobs/{old['id']}").status_code == 404
    assert api.delete(f"/v1/jobs/{old['id']}").status_code == 404
    private = api.post("/v1/audio/speech", json={"input": "private"}).json()
    monkeypatch.delenv("STORY_CATALOG")
    monkeypatch.delenv("STORY_ORIGIN")
    assert api.get("/v1/jobs").json()["jobs"] == [old]
    assert api.get(f"/v1/jobs/{private['id']}").status_code == 404


def test_queue_position_and_cancellation_hide_other_requesters(api, story, monkeypatch):
    s = story
    started = _pause_load(s.music, monkeypatch)
    s.select("owner")
    running = api.post("/v1/audio/music", json={"prompt": "running"}).json()
    try:
        assert started.wait(3)
        waiting = api.post("/v1/audio/sfx", json={"prompt": "waiting"}).json()
        s.select("editor")
        mine = api.post("/v1/audio/speech?wait=false", json={"input": "mine"}).json()
        url = f"/v1/jobs/{mine['id']}"
        queued = api.get(url).json()
        assert queued["status"] == "queued"
        assert queued["queue_position"] == queued["meta"]["queue_position"] == 0
        assert api.delete(f"/v1/jobs/{waiting['id']}").status_code == 404
        assert api.delete(url).json()["status"] == "cancelled"
    finally:
        s.music.release_load.set()
    s.select("owner")
    assert wait_for_job(api, running["id"])["status"] == "done"
    assert wait_for_job(api, waiting["id"])["status"] == "done"
    assert not s.voice.generate_calls


def test_generation_checks_resolved_voice_before_enqueue(api, story):
    s = story
    for kind in ("speech", "music", "sfx"):
        body = {"prompt": "private", "voice_id": s.sample}
        if kind == "speech":
            body.update(voice=s.sample, voice_id="default")
        denied = api.post(f"/v1/audio/{kind}", json=body)
        assert denied.status_code == 403 and s.sample not in denied.text
    assert api.get("/v1/jobs").json()["jobs"] == []
    assert not any(p.load_calls for p in (s.voice, s.music, s.sfx))


def test_revocation_during_model_load_blocks_synthesis(api, story, monkeypatch):
    s = story

    def authorize(enabled):
        with catalog.connect(s.path) as db:
            grants.change(db, s.ids["owner"], s.project, account_id=s.ids["editor"],
                          permission="voice", voice_id=s.voice_id, enabled=enabled)

    authorize(True)
    started = _pause_load(s.voice, monkeypatch)
    body = {"input": "a line", "voice": s.sample, "voice_id": "default"}
    response = api.post("/v1/audio/speech?wait=false", json=body)
    try:
        assert response.status_code == 202 and started.wait(3)
        authorize(False)
    finally:
        s.voice.release_load.set()
    job = wait_for_job(api, response.json()["id"])
    assert job["status"] == "error" and job["audio_url"] is job["audio_id"] is None
    assert not s.voice.generate_calls
    authorize(True)
    assert api.post("/v1/audio/speech", json=body).status_code == 200
    assert s.voice.generate_calls[0].voice_id == s.sample


def test_removal_hides_existing_job_and_recording(api, story):
    s = story
    job = api.post("/v1/audio/speech", json={"input": "private"}).json()
    assert api.get(job["audio_url"]).status_code == 200
    with catalog.connect(s.path) as db:
        roles.change(db, s.ids["owner"], s.project, account_id=s.ids["editor"],
                     previous_role="editor", role="remove")
    for url in ("/v1/jobs", f"/v1/jobs/{job['id']}", job["audio_url"]):
        denied = api.get(url)
        assert denied.status_code in (403, 404) and job["audio_id"] not in denied.text


def test_removal_during_inline_speech_keeps_audio_private(api, story, monkeypatch):
    s = story
    generate = s.voice.generate

    def finish_after_removal(req):
        result = generate(req)
        with catalog.connect(s.path) as db:
            roles.change(db, s.ids["owner"], s.project, account_id=s.ids["editor"],
                         previous_role="editor", role="remove")
        return result

    monkeypatch.setattr(s.voice, "generate", finish_after_removal)
    response = api.post("/v1/audio/speech", json={"input": "private"})
    assert response.status_code == 403 and "audio_id" not in response.text
    with catalog.connect(s.path) as db:
        row = db.execute(
            "SELECT m.owner_id, t.project_id, m.source_id FROM private_takes t JOIN media m ON m.id=t.media_id"
        ).fetchone()
    assert tuple(row[:2]) == (s.ids["editor"], s.project)
    assert row["source_id"] not in response.text and storage.audio_path(row["source_id"]) is not None


def test_unregistered_recording_stays_private_on_catalog_failure(api, story, monkeypatch):
    from app import media_access

    stored = []

    def fail(actor, source_id):
        stored.append(source_id)
        raise OSError(f"private failure for {source_id}")

    monkeypatch.setattr(media_access, "record_audio", fail)
    response = api.post("/v1/audio/speech", json={"input": "private"})
    assert response.status_code == 500
    assert len(stored) == 1 and storage.audio_path(stored[0]) is not None
    job, = api.get("/v1/jobs").json()["jobs"]
    assert job["status"] == "error" and job["audio_url"] is job["audio_id"] is None
    for private in ("private failure", stored[0]):
        assert private not in str(job) and private not in response.text
    assert api.get(f"/v1/audio/{stored[0]}").status_code in (403, 404)


def test_voice_upload_is_registered_and_discovery_omits_samples(api, story, use_providers):
    s = story
    s.select("owner", None)
    response = api.post("/v1/voices", files={"file": ("line.wav", make_wav(), "audio/wav")})
    assert response.status_code == 200
    source = response.json()["id"]
    with catalog.connect(s.path) as db:
        row = db.execute("SELECT owner_id FROM media WHERE kind='voice' AND source_id=?", (source,)).fetchone()
        assert row and row[0] == s.ids["owner"]
    use_providers(FakeProvider("chatterbox", voices=[
        VoiceInfo("default", "Built in"), VoiceInfo(source, "Private sample", cloned=True),
    ]))
    s.select("editor")
    models = api.get("/v1/models")
    assert models.status_code == 200 and "Built in" in models.text
    assert source not in models.text and "Private sample" not in models.text
