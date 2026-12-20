"""Only the current Owner can confirm permanent removal of the exact Trash entry."""
from __future__ import annotations

import copy
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from helpers import FakeProvider
from test_drafts import edit
from test_generation_records import RESULT, claim
from test_mix_api import ACCOUNT, MATCH, PROJECT, permit
from test_mix_approval_api import request_mix as request_mix
from test_project_lifecycle import INVITE, LIBRARY, change, scope
from test_story_documents import BASE, ID, ORIGIN, URL
from test_story_documents import studio as studio

from app import catalog, gateway, main, media_access, storage
from app import generation_records as jobs
from app.media_access import Actor
from app.providers.base import Capability, GenerateRequest

PURGE = URL + "/purge"
CAPABILITY = "X-Story-Purge"
CONFIRM = "delete-project-and-named-versions"


def remove(s, *, version=1, actor="owner", status=204, omit=(), extra=(), fields=None, raw=None, suffix=""):
    headers = {**s.cookies[actor], "Origin": ORIGIN, **scope(s, actor), "Content-Type": "application/json"}
    if fields is None and raw is None:
        fields = {"stateVersion": str(version), "confirmation": CONFIRM}
    with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
        reply = client.post(PURGE + suffix, json=fields, content=raw,
                            headers=[*((k, v) for k, v in headers.items() if k not in omit), *extra])
    if status is not None:
        assert reply.status_code == status
    assert reply.headers["cache-control"] == "no-store"
    if reply.status_code == 204:
        assert reply.content == b"" and reply.headers[CAPABILITY] == "1" and reply.headers[PROJECT] == ID
    else:
        assert set(reply.json()) == {"detail"}
        assert not any(k.startswith("x-story-") for k in reply.headers)
        assert all(x not in reply.text for x in (ID, "Harbor", s.ids["owner"], CONFIRM))
    return reply.status_code


def test_purge_is_explicit_and_bound_to_one_trash_entry(studio, request_mix):
    s = studio
    assert s.send("owner", url=LIBRARY).headers[CAPABILITY] == "1"
    remove(s, version=0, status=409)
    change(s, "archive", 0)
    remove(s, status=409)
    change(s, "trash", 1)
    remove(s, version=1, status=409)
    change(s, "restore", 2)
    change(s, "trash", 3)
    remove(s, version=2, status=409)
    before = s.path.read_bytes()
    for fields in ({}, {"stateVersion": "4"}, {"confirmation": CONFIRM},
                   {"confirmation": "true", "stateVersion": "4"}, {"confirmation": CONFIRM + " ", "stateVersion": "4"},
                   {"confirmation": CONFIRM, "stateVersion": "4", "action": "restore"}):
        remove(s, fields=fields, status=400)
    for version in (4, "04", "-1", "4\n", "+4", "4.0", "４", str(2**53)):
        remove(s, fields={"confirmation": CONFIRM, "stateVersion": version}, status=400)
    remove(s, raw=b'{"stateVersion":"4","confirmation":"no","confirmation":"delete-project-and-named-versions"}',
           status=400)
    remove(s, version=4, suffix="?id=other", status=400)
    remove(s, version=4, extra=[("Range", "bytes=1-3")], status=400)
    assert s.path.read_bytes() == before
    remove(s, version=4)
    remove(s, version=4, status=403)
    change(s, "restore", 4, status=403)


@pytest.mark.parametrize("actor", ["editor", "viewer", "listener", "other"])
def test_site_admin_and_approved_editor_have_no_delete_right(studio, request_mix, actor):
    permit(studio)
    change(studio, "trash", 0)
    before = studio.path.read_bytes()
    remove(studio, actor=actor, status=403)
    assert studio.path.read_bytes() == before
    change(studio, "restore", 1)


def test_reject_missing_duplicate_or_crossed_scope(studio, request_mix):
    s = studio
    change(s, "trash", 0)
    before = s.path.read_bytes()
    for name, status in (("Origin", 403), ("Cookie", 401), (ACCOUNT, 401), (PROJECT, 403)):
        remove(s, omit=[name], status=status)
    for key, value, status in ((ACCOUNT, s.ids["owner"], 401), (PROJECT, ID, 403), ("Origin", ORIGIN, 403)):
        remove(s, extra=[(key, value)], status=status)
        remove(s, omit=[key], extra=[(key, "elsewhere")], status=status)
    assert s.path.read_bytes() == before


def test_lost_reply_and_delayed_clients_cannot_recreate_any_part(studio, request_mix):
    s = studio
    owner = scope(s, "owner")
    assert s.send("owner", "POST", URL + "/versions/1/name", {"name": "Debut", "previousName": ""},
                  {**owner, MATCH: s.tag}).status_code == 204
    permit(s)
    published = request_mix("preview", "editor")
    request_mix("approve", "editor", published)
    invite = s.send("owner", "POST", INVITE, {
        "role": "viewer", "kind": "project", "projectId": ID, "login": "other",
    }).json()
    draft = edit()
    assert s.send("editor", "PUT", URL + "/drafts/voice", draft, scope(s, "editor")).status_code == 200
    made = s.send("owner", "POST", URL + "/copy", {"id": "copy", "title": "Other"}, {MATCH: s.tag})
    assert made.status_code == 201
    change(s, "trash", 0)
    remove(s)
    for version in (20, 19, 8, 20):
        catalog.migrate(s.path, version)
        assert s.send("owner", "POST", BASE, s.doc).status_code == 409
        assert s.send("other", "POST", BASE, s.doc).status_code == 409
        assert s.send("editor", "PUT", URL, s.doc, {MATCH: s.tag}).status_code == 403
        assert s.send("owner", url=BASE + "/copy").headers["etag"] == made.headers["etag"]
    assert s.send("owner", "POST", BASE + "/copy/copy", {"id": ID, "title": "Reused"},
                  {MATCH: made.headers["etag"]}).status_code == 409
    assert s.send("other", "POST", INVITE + "/accept", invite).status_code == 403
    assert s.send("editor", "PUT", URL + "/drafts/voice", draft, scope(s, "editor")).status_code == 403
    for suffix in ("", "/versions", "/permissions", "/access", "/mix/listen", "/download", "/takes"):
        assert s.send("owner", url=URL + suffix, headers=owner).status_code == 403
    assert s.send("editor", url=LIBRARY).json() == {"projects": []}
    assert [p["id"] for p in s.send("owner", url=LIBRARY).json()["projects"]] == ["copy"]
    with catalog.connect(s.path, read_only=True) as db:
        assert [r[0] for r in db.execute("SELECT project_id FROM deleted_projects")] == [ID]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        for table in ("memberships", "invitations", "approved_mixes", "version_names", "drafts", "draft_requests"):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()


def test_retired_take_stays_private_but_its_independent_copy_still_plays(studio, request_mix):
    s = studio
    source = storage.save_audio(s.audio.getvalue())
    media_access.record_audio(Actor(s.path, s.ids["owner"], ID), source)
    performance = copy.deepcopy(s.doc)
    for clip in performance["project"]["clips"]:
        clip["audioId"] = source
    tag = s.send("owner", "PUT", URL, performance, {MATCH: s.tag}).headers["etag"]
    made = s.send("owner", "POST", URL + "/copy", {"id": "copy", "title": "Independent"}, {MATCH: tag})
    assert made.status_code == 201
    change(s, "trash", 0)
    remove(s)
    audio = "/api/v1/audio/" + source
    for version in (20, 19, 8, 20):
        catalog.migrate(s.path, version)
        assert s.send("owner", url=audio).status_code == 404
        assert s.send("owner", url=audio, headers={PROJECT: "copy"}).content == s.audio.getvalue()
        assert s.send("owner", url="/api/v1/audio/" + s.sources["owner"]).content == s.audio.getvalue()
        performance["project"]["id"] = "unrelated"
        assert s.send("owner", "POST", BASE, performance).status_code == 403
    assert s.send("owner", url=BASE + "/copy").content == made.content
    headers = {**scope(s, "owner"), PROJECT: "copy", MATCH: made.headers["etag"]}
    assert s.send("owner", "POST", BASE + "/copy/mix", headers=headers).content.startswith(b"RIFF")
    with pytest.raises(PermissionError):
        media_access.record_audio(Actor(s.path, s.ids["owner"], "copy"), source)


@pytest.mark.parametrize("operation", ["start", "cancel", "fail", "finish"])
def test_late_worker_stops_and_releases_only_its_own_lease(studio, request_mix, operation):
    s = studio
    actor = Actor(s.path, s.ids["editor"], ID)
    job, _ = claim(actor)
    lease = Path(job._lease.name)
    at = job.created_at + 1
    if operation in ("fail", "finish"):
        assert jobs.start(job, at)
        assert not jobs.cancel(job, at) and lease.exists()
    change(s, "trash", 0)
    remove(s)
    assert lease.exists()
    if operation == "finish":
        assert not jobs.finish(job, "late", RESULT, at + 1, prompt="discard")
    else:
        assert not getattr(jobs, operation)(job, at + 1)
    assert job._lease is None and not lease.exists()
    with pytest.raises(PermissionError):
        claim(actor, str(uuid4()))
    with pytest.raises(PermissionError):
        media_access.record_audio(actor, "obsolete")
    with catalog.connect(s.path, read_only=True) as db:
        assert not db.execute("SELECT 1 FROM generation_jobs").fetchone()
        assert not db.execute("SELECT 1 FROM media WHERE source_id IN ('late', 'obsolete')").fetchone()


def test_model_finishing_after_deletion_does_not_write_a_new_file(studio, request_mix, monkeypatch):
    s = studio
    job, _ = claim(Actor(s.path, s.ids["editor"], ID))
    assert jobs.start(job, job.created_at + 1)
    provider = FakeProvider("stub-voice")
    generate = provider.generate

    def delayed(req):
        result = generate(req)
        change(s, "trash", 0)
        remove(s)
        return result

    monkeypatch.setattr(provider, "generate", delayed)
    monkeypatch.setattr(storage, "save_audio", lambda *a, **kw: pytest.fail("obsolete recording written"))
    req = GenerateRequest("test-only", Capability.VOICE)
    with pytest.raises(PermissionError):
        main._run_generation(provider, req, "speech", None, None)(job)
    assert not jobs.fail(job, job.created_at + 2) and job._lease is None


def test_delete_during_storage_write_cannot_register_the_output(studio, request_mix, monkeypatch):
    s = studio
    job, _ = claim(Actor(s.path, s.ids["editor"], ID))
    assert jobs.start(job, job.created_at + 1)
    written = []
    save = storage.save_audio

    def delayed(*args, **kwargs):
        written.append(save(*args, **kwargs))
        change(s, "trash", 0)
        remove(s)
        return written[0]

    monkeypatch.setattr(storage, "save_audio", delayed)
    req = GenerateRequest("test-only", Capability.VOICE)
    with pytest.raises(catalog.CatalogError, match="Generation record changed"):
        main._run_generation(FakeProvider("stub-voice"), req, "speech", None, None)(job)
    assert job._lease is None
    audio = "/api/v1/audio/" + written[0]
    assert s.send("editor", url=audio).status_code == 404
    assert s.send("editor", url=audio, headers={PROJECT: ID}).status_code == 403
    with catalog.connect(s.path, read_only=True) as db:
        assert not db.execute("SELECT 1 FROM media WHERE source_id=?", (written[0],)).fetchone()


def test_restore_and_purge_contend_for_the_same_trash_version(studio, request_mix):
    s = studio
    change(s, "trash", 0)
    gate = Barrier(2)

    def race(restore):
        gate.wait(timeout=10)
        return change(s, "restore", 1, status=None) if restore else remove(s, status=None)

    with ThreadPoolExecutor(max_workers=2) as pool:
        restored, deleted = pool.map(race, (True, False))
    assert (restored, deleted) in ((200, 409), (403, 204))
    with catalog.connect(s.path, read_only=True) as db:
        assert bool(db.execute("SELECT 1 FROM projects WHERE id=?", (ID,)).fetchone()) == (restored == 200)
        assert bool(db.execute("SELECT 1 FROM deleted_projects").fetchone()) == (deleted == 204)


def test_rollback_after_delete_keeps_trash_recoverable(studio, request_mix, monkeypatch):
    s = studio
    change(s, "trash", 0)
    original = sqlite3.connect

    def interrupt(*args, **kwargs):
        db = original(*args, **kwargs)
        db.set_authorizer(lambda op, table, *_: sqlite3.SQLITE_DENY
                          if op == sqlite3.SQLITE_DELETE and table == "projects" else sqlite3.SQLITE_OK)
        return db

    before = s.path.read_bytes()
    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupt)
        remove(s, status=503)
    assert s.path.read_bytes() == before
    change(s, "restore", 1)
    assert s.send("owner").headers["etag"] == s.tag


@pytest.mark.parametrize("studio", [{"target": 19}], indirect=True)
def test_pre_purge_catalog_does_not_offer_or_accept_deletion(studio, request_mix):
    change(studio, "trash", 0)
    assert CAPABILITY not in studio.send("owner", url=LIBRARY).headers
    remove(studio, status=503)
    change(studio, "restore", 1)
