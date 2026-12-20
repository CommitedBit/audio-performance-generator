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


@pytest.mark.parametrize("personal", [True, False])
def test_unregistered_recording_stays_private_on_catalog_failure(api, story, monkeypatch, personal):
    if personal:
        story.select("editor", None)
    stored = []

    def fail(db, owner_id, kind, source_id):
        stored.append(source_id)
        raise OSError(f"private failure for {source_id}")

    # Personal recordings and atomic project completion both register here.
    monkeypatch.setattr(records, "register_media", fail)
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


REQUEST = "3648a532-71bf-47e3-8ee1-51ad731dc33a"
KEY = {"X-Story-Request": REQUEST}


@pytest.mark.parametrize("kind", ["speech", "music", "sfx"])
def test_placement_keeps_the_original_prompt_separate_from_job_responses(api, story, kind):
    prompt = "Wave on the shore. " * 100
    response = api.post("/v1/audio/" + kind, headers=KEY, json={"prompt": prompt})
    job = wait_for_job(api, response.json()["id"])
    assert job["status"] == "done"
    with catalog.connect(story.path) as db:
        row, = db.execute("SELECT p.prompt, p.clip_id, j.id FROM take_placements p "
                          "JOIN generation_jobs j ON j.media_id=p.media_id")
        assert tuple(row) == (prompt, None, job["id"])
    assert "Wave on the shore" not in str(job)
    assert "Wave on the shore" not in api.get("/v1/jobs").text


@pytest.mark.parametrize("kind", ["speech", "music", "sfx"])
def test_durable_receipt_replays_after_eviction_without_changing_health(api, story, monkeypatch, kind):
    from app import main
    from app.jobs import JobQueue

    s = story
    provider = s.voice if kind == "speech" else getattr(s, kind)
    url = "/v1/audio/" + kind
    payload = {"prompt": "a private line", "params": {"scene": 2, "text": "hello"}}
    accepted = api.post(url, headers=KEY, json=payload)
    assert accepted.status_code == (200 if kind == "speech" else 202)
    job = accepted.json()
    assert job["request_id"] == REQUEST
    with catalog.connect(s.path) as db:
        row, = db.execute("SELECT * FROM generation_jobs")
        assert row["account_id"] == s.ids["editor"] and row["project_id"] == s.project
        assert row["id"] == job["id"] and row["kind"] == kind and row["request_id"] == REQUEST
        assert row["status"] in ({"done"} if kind == "speech" else {"queued", "running", "done"})
        assert "a private line" not in str(dict(row))
    complete = wait_for_job(api, job["id"])
    assert complete["status"] == "done"
    if kind == "speech":
        assert job == complete
    monkeypatch.setattr(main, "queue", JobQueue())
    assert api.get("/v1/jobs").json()["jobs"] == [complete]
    job_url = "/v1/jobs/" + job["id"]
    assert api.get(job_url).json() == complete
    assert api.delete(job_url).status_code == 409
    # JSON object ordering and the speech alias do not change the request.
    same = {"params": {"text": "hello", "scene": 2}, "input" if kind == "speech" else "prompt": payload["prompt"]}
    assert api.post(url, headers=KEY, json=same).json() == complete
    for change in ({"prompt": "different"}, {"params": {"scene": 3}}, {"seed": 0}):
        conflict = api.post(url, headers=KEY, json={**payload, **change})
        assert conflict.status_code == 409 and job["id"] not in conflict.text
    assert api.post("/v1/audio/" + ("music" if kind == "speech" else "speech"),
                    headers=KEY, json=payload).status_code == 409
    assert len(provider.generate_calls) == 1
    assert api.get("/health").json()["jobs"]["tracked"] == 0
    assert api.get(complete["audio_url"]).status_code == 200
    assert api.get("/v1/jobs?limit=1").json()["jobs"] == [complete]


def test_durable_key_is_scoped_and_hidden_after_removal(api, story):
    s = story
    results = {}
    for name, pid in (("editor", s.project), ("owner", s.project), ("editor", s.other)):
        s.select(name, pid)
        body = {"input": name}
        job = api.post("/v1/audio/speech", json=body, headers=KEY).json()
        assert job["request_id"] == REQUEST
        assert api.post("/v1/audio/speech", json=body, headers=KEY).json() == job
        assert api.get("/v1/jobs").json()["jobs"] == [job]
        for previous in results.values():
            assert api.get("/v1/jobs/" + previous["id"]).status_code == 404
        results[name, pid] = job
    assert len({j["id"] for j in results.values()}) == len(s.voice.generate_calls) == 3
    with catalog.connect(s.path) as db:
        roles.change(db, s.ids["owner"], s.project, account_id=s.ids["editor"],
                     previous_role="editor", role="remove")
    s.select("editor")
    denied = api.post("/v1/audio/speech", headers=KEY, json={"input": "editor"})
    assert denied.status_code == 403 and results["editor", s.project]["id"] not in denied.text


def test_durable_invalid_duplicate_and_absent_keys(api, story):
    body = {"input": "one"}
    url = "/v1/audio/speech"
    for value in ("", "regular", "1" * 32, "7" * 36, REQUEST + "x"):
        assert api.post(url, headers={"X-Story-Request": value}, json=body).status_code == 400
    assert api.post(url, headers=list(KEY.items()) * 2, json=body).status_code == 400
    assert not story.voice.generate_calls
    receipt = api.post(url, json=body).json()
    assert len(receipt["request_id"]) == 36
    again = api.post(url, json=body, headers={"X-Story-Request": receipt["request_id"].upper()})
    assert again.json() == receipt and len(story.voice.generate_calls) == 1
    story.select("editor", None)
    private = api.post(url, json=body, headers=KEY).json()
    assert private["status"] == "done" and "request_id" not in private
    personal = api.post(url, json=body, headers={"X-Story-Request": "ignored"})
    assert personal.json()["status"] == "done" and "request_id" not in personal.json()
    with catalog.connect(story.path) as db:
        assert db.execute("SELECT COUNT(*) FROM generation_jobs").fetchone()[0] == 1


def test_durable_running_retries_share_one_worker_and_cancelled_never_reruns(api, story, monkeypatch):
    s = story
    started = _pause_load(s.music, monkeypatch)
    payload = {"prompt": "test"}
    music, effect = "/v1/audio/music", "/v1/audio/sfx"
    second = {"X-Story-Request": "8e03c43a-c177-4aa0-9f69-919cca49236b"}
    first = api.post(music, headers=KEY, json=payload).json()
    try:
        assert started.wait(3)
        running = api.post(music, headers=KEY, json=payload).json()
        assert running["status"] == "running" and running["id"] == first["id"]
        assert api.delete("/v1/jobs/" + first["id"]).status_code == 409
        queued = api.post(effect, headers=second, json=payload).json()
        assert api.post(effect, headers=second, json=payload).json()["id"] == queued["id"]
        assert api.get("/v1/jobs?limit=1").json()["jobs"][0]["id"] == queued["id"]
        url = "/v1/jobs/" + queued["id"]
        assert api.delete(url).json()["status"] == "cancelled"
        with catalog.connect(s.path) as db:
            assert dict(db.execute("SELECT kind, status FROM generation_jobs")) == {
                "music": "running", "sfx": "cancelled",
            }
        cancelled = api.post(effect, headers=second, json=payload).json()
        assert cancelled["status"] == "cancelled" and cancelled["id"] == queued["id"]
        assert api.delete(url).status_code == 409
    finally:
        s.music.release_load.set()
    assert wait_for_job(api, first["id"])["status"] == "done"
    assert not s.sfx.generate_calls and len(s.music.generate_calls) == 1


def test_durable_failed_inline_replay_is_sanitized(api, story, monkeypatch):
    from app import main
    from app.jobs import JobQueue

    calls = []

    def broken(req):
        calls.append(req)
        raise RuntimeError("internal path must stay private")

    monkeypatch.setattr(story.voice, "generate", broken)
    for _ in range(2):
        result = api.post("/v1/audio/speech", headers=KEY, json={"input": "one"})
        assert result.status_code == 500 and "internal path" not in result.text
        monkeypatch.setattr(main, "queue", JobQueue())
        job, = api.get("/v1/jobs").json()["jobs"]
        assert job["status"] == "error" and job["audio_id"] is None
        assert "internal path" not in str(job)
    assert len(calls) == 1


def test_durable_no_dispatch_without_current_catalog(api, story):
    catalog.migrate(story.path, target=12)
    rejected = api.post("/v1/audio/speech", headers=KEY, json={"input": "test"})
    assert rejected.status_code == 503
    assert not story.voice.generate_calls
    catalog.migrate(story.path)
    assert api.post("/v1/audio/speech", headers=KEY, json={"input": "test"}).status_code == 200


def test_durable_gateway_binds_identity_to_the_selected_service(api, story, monkeypatch):
    import httpx
    from fastapi.testclient import TestClient

    from app import gateway, main

    urls = {"east": "https://east.test", "west": "https://west.test"}
    monkeypatch.setattr(gateway, "UPSTREAMS", urls)
    provider = {"id": story.voice.id, "available": True, "capability": "voice"}
    monkeypatch.setattr(gateway, "_CACHE", (time.monotonic(), ([provider], {story.voice.id: "east"}, [])))
    routes = []

    async def forward(request):
        routes.append((request.url, request.headers))
        return await httpx.ASGITransport(app=main.app).handle_async_request(request)

    def client():
        return httpx.AsyncClient(transport=httpx.MockTransport(forward))

    monkeypatch.setattr(gateway, "httpx", SimpleNamespace(AsyncClient=client))
    headers = {k: api.headers[k] for k in ("Cookie", "Origin", "X-Story-Account", "X-Story-Project")}
    with TestClient(gateway.app, base_url=ORIGIN, root_path="/api", headers=headers) as g:
        body = {"input": "one", "provider": story.voice.id}
        url = "/api/v1/audio/speech"
        for bad in ("bad key", ""):
            assert g.post(url, headers={"X-Story-Request": bad}, json=body).status_code == 400
        assert not routes
        result = g.post(url, headers={**KEY, "X-Story-Service": "west"}, json=body)
        assert result.status_code == 200
        job = result.json()
        assert job["request_id"] == REQUEST and job["id"].startswith("east:")
        assert "cookie" not in routes[0][1] and "x-story-account" not in routes[0][1]
        assert g.post(url, headers=KEY, json=body).json() == job
        assert g.get("/api/v1/jobs").json()["jobs"] == [job]
        assert g.get("/api/v1/jobs/" + job["id"]).json() == job
        assert g.get("/api/v1/jobs/west:" + job["id"].split(":")[1]).status_code == 404
        with catalog.connect(story.path) as db:
            assert db.execute("SELECT service FROM generation_jobs").fetchone()[0] == "east"
        monkeypatch.setattr(gateway, "_CACHE", (time.monotonic(), ([provider], {story.voice.id: "west"}, [])))
        assert g.post(url, headers=KEY, json=body).status_code == 409
        assert len(story.voice.generate_calls) == 1


def test_durable_relay_rejects_changed_service_or_request(api, story, monkeypatch):
    import httpx
    from fastapi.testclient import TestClient

    from app import gateway, main

    provider = {"id": story.voice.id, "capability": "voice", "available": True}
    monkeypatch.setattr(gateway, "UPSTREAMS", {"east": "https://east.test"})
    monkeypatch.setattr(gateway, "_CACHE", (time.monotonic(), ([provider], {story.voice.id: "east"}, [])))
    rejected = []

    async def forward(request):
        worker = httpx.ASGITransport(app=main.app)
        for header, value in (("x-story-service", "west"), ("x-story-request", "11111111-1111-4111-8111-111111111111")):
            modified = httpx.Request("POST", request.url, headers=request.headers, content=request.content)
            modified.headers[header] = value
            reply = await worker.handle_async_request(modified)
            await reply.aread()
            rejected.append(reply.status_code)
        return await worker.handle_async_request(request)

    def client():
        return httpx.AsyncClient(transport=httpx.MockTransport(forward))

    monkeypatch.setattr(gateway, "httpx", SimpleNamespace(AsyncClient=client))
    headers = {k: api.headers[k] for k in ("Cookie", "Origin", "X-Story-Account", "X-Story-Project")}
    with TestClient(gateway.app, base_url=ORIGIN, headers=headers) as g:
        reply = g.post("/v1/audio/speech", headers=KEY, json={"input": "one", "provider": story.voice.id})
        assert rejected == [401, 401]
        assert reply.status_code == 200 and reply.json()["request_id"] == REQUEST
        assert len(story.voice.generate_calls) == 1


def test_durable_dispatch_failure_records_no_worker_and_replay_does_not_restart(api, story, monkeypatch):
    from app import main

    def unavailable(*args, **kwargs):
        raise RuntimeError("private submit error")

    with monkeypatch.context() as patch:
        patch.setattr(main.queue, "submit", unavailable)
        rejected = api.post("/v1/audio/sfx", headers=KEY, json={"prompt": "door"})
        assert rejected.status_code == 503 and "private submit error" not in rejected.text
    job, = api.get("/v1/jobs").json()["jobs"]
    assert job["request_id"] == REQUEST and job["status"] == "error"
    assert api.post("/v1/audio/sfx", headers=KEY, json={"prompt": "door"}).json() == job
    assert not story.sfx.generate_calls and api.get("/health").json()["jobs"]["tracked"] == 0


def test_durable_unconfirmed_inline_never_returns_a_success(api, story, monkeypatch):
    from app import generation_records

    with monkeypatch.context() as patch:
        patch.setattr(generation_records, "finish", lambda *args, **kwargs: False)
        patch.setattr(generation_records, "fail", lambda *args: False)
        rejected = api.post("/v1/audio/speech", headers=KEY, json={"prompt": "test"})
    assert rejected.status_code == 503 and "audio_id" not in rejected.text
    assert api.get("/health").json()["jobs"]["tracked"] == 0
    job, = api.get("/v1/jobs").json()["jobs"]
    assert job["status"] == "running" and job["audio_id"] is None
    assert api.post("/v1/audio/speech", headers=KEY, json={"prompt": "test"}).json() == job
    assert len(story.voice.generate_calls) == 1


async def test_durable_losing_the_waiter_during_admission_still_dispatches_once(story, monkeypatch):
    import asyncio

    from app import generation_records, main, media_access
    from app.jobs import JobQueue
    from app.providers.base import GenerateRequest

    actor = media_access.Actor(story.path, story.ids["editor"], story.project)
    req = GenerateRequest(prompt="door", capability=Capability.SFX)
    monkeypatch.setattr(media_access, "current", lambda: actor)
    monkeypatch.setattr(media_access, "job_scope", lambda: ("", REQUEST))
    monkeypatch.setattr(main, "queue", JobQueue())
    claimed, release, submitted = threading.Event(), threading.Event(), asyncio.Event()
    claim, submit = generation_records.claim, main.queue.submit

    def hold(*args):
        result = claim(*args)
        if result[1]:
            claimed.set()
            assert release.wait(5)
        return result

    def dispatch(*args, **kwargs):
        job = submit(*args, **kwargs)
        submitted.set()
        return job

    monkeypatch.setattr(generation_records, "claim", hold)
    monkeypatch.setattr(main.queue, "submit", dispatch)
    caller = asyncio.create_task(main._submit(story.sfx, req, "sfx"))
    try:
        assert await asyncio.to_thread(claimed.wait, 3)
        caller.cancel()
        with pytest.raises(asyncio.CancelledError):
            await caller
        duplicate = await main._submit(story.sfx, req, "sfx")
        assert duplicate.public()["status"] == "queued" and not submitted.is_set()
    finally:
        release.set()
    await asyncio.wait_for(submitted.wait(), 3)
    running = main.queue.get(duplicate.id)
    await main.queue.wait_for(running, timeout=3)
    assert running.public()["status"] == "done"
    assert generation_records.get(actor, "", duplicate.id).public() == running.public()
    assert len(story.sfx.generate_calls) == 1
