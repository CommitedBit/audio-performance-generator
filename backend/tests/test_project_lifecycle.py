"""Lifecycle controls suspend a story without deleting its shared or private work."""
from __future__ import annotations

import copy
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from test_activity import MOVE, PREVIEW
from test_activity import activity as activity
from test_drafts import edit
from test_generation_records import RESULT, claim
from test_mix_api import ACCOUNT, MATCH, PROJECT, permit
from test_mix_approval_api import request_mix as request_mix
from test_story_documents import BASE, ID, ORIGIN, URL
from test_story_documents import studio as studio

from app import catalog, gateway, grants, mix_approvals, records, story_audio, versions
from app import generation_records as jobs
from app.media_access import Actor

CAPABILITY = "X-Story-Lifecycle"
LIBRARY = BASE + "?view=library"
ACTION = URL + "/lifecycle"
INVITE = "/api/v1/invitations"
VOICE = "/api/v1/voice-permissions"
ACTIONS = {"trash": "trash", "restore": "active", "archive": "archived", "unarchive": "active"}


def scope(s, actor):
    return {ACCOUNT: s.ids[actor], PROJECT: ID}


def change(s, action, version, *, actor="owner", status=200, omit=(), extra=(), body=None, suffix=""):
    headers = {**s.cookies[actor], "Origin": ORIGIN, **scope(s, actor)}
    fields = {"action": action, "stateVersion": str(version)} if body is None else body
    with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
        reply = client.post(ACTION + suffix, json=fields,
                            headers=[*((k, v) for k, v in headers.items() if k not in omit), *extra])
    if status is not None:
        assert reply.status_code == status
    assert reply.headers["cache-control"] == "no-store"
    if reply.status_code == 200:
        assert reply.headers[CAPABILITY] == "1"
        assert reply.json() == {"id": ID, "state": ACTIONS[action], "stateVersion": version + 1}
    else:
        assert set(reply.json()) == {"detail"} and CAPABILITY not in reply.headers
        assert "Harbor" not in reply.text and s.ids["owner"] not in reply.text
    return reply.status_code


def library(s, actor, capability="1"):
    response = s.send(actor, url=LIBRARY, headers={ACCOUNT: s.ids[actor]})
    assert response.status_code == 200 and response.headers.get(CAPABILITY) == capability
    assert response.headers[ACCOUNT] == s.ids[actor]
    return response.json()["projects"]


def test_archive_unarchive_and_restore_preserve_grants_and_the_approved_voice(studio, request_mix, monkeypatch):
    s = studio
    tag = s.tag
    now = 1_800_000_000
    monkeypatch.setattr(versions, "time", SimpleNamespace(time=lambda: now))
    permit(s)
    permit(s, permission="offline")
    actors = ("editor", "viewer", "listener", "owner")
    chosen = {**scope(s, "owner"), MATCH: tag}
    name = {"name": "Before the change", "previousName": ""}
    assert s.send("owner", "POST", URL + "/versions/1/name", name, chosen).status_code == 204
    original = s.send("owner", "POST", URL + "/versions/1/play", headers=chosen).content
    current = copy.deepcopy(s.doc)
    current["project"]["clips"][0]["gain"] = 0.65
    s.tag = s.send("editor", "PUT", URL, current, {MATCH: tag}).headers["etag"]
    preview = request_mix("preview", "editor")
    approved = request_mix("approve", "editor", preview).json()
    assert preview.content != original
    pending = request_mix("preview", "owner")
    draft = URL + "/drafts/voice"
    personal = {a: s.send(a, "PUT", draft, edit(a), scope(s, a)).json()["drafts"] for a in ("owner", "editor")}
    before = {a: library(s, a)[0] for a in actors}
    assert before["editor"]["canDownload"]
    for n, action in enumerate(("archive", "unarchive", "archive", "trash", "restore")):
        change(s, action, n)
        assert not library(s, "other")
        trashed = action == "trash"
        for actor in actors:
            expected = [{**before[actor], "state": ACTIONS[action], "stateVersion": n + 1}]
            assert library(s, actor) == ([] if trashed and actor != "owner" else expected)
            assert bool(s.send(actor, url=BASE).json()["projects"]) == (not trashed)
            access = s.send(actor, url=URL + "/access")
            assert access.status_code == (403 if trashed else 200)
            if not trashed:
                assert access.json()["role"] == actor
        audio = s.send("listener", url=URL + "/mix/listen", headers=scope(s, "listener"))
        package = s.send("editor", url=URL + "/download", headers=scope(s, "editor"))
        if trashed:
            assert audio.status_code == package.status_code == 403
            now += 90 * 86400
        else:
            assert audio.content == preview.content and package.status_code == 200
            assert s.send("viewer").headers["etag"] == s.tag
            assert request_mix("approval", "editor").json() == approved

    request_mix("approve", "owner", pending, status=409)
    assert s.send("owner", "POST", URL + "/versions/1/play", headers=chosen).content == original
    for actor, private in personal.items():
        assert s.send(actor, url=draft, headers=scope(s, actor)).json() == {"drafts": private}


@pytest.mark.parametrize("actor", ["editor", "viewer", "listener", "other", "owner"])
def test_trash_closes_each_project_surface_until_a_fresh_restore(studio, request_mix, actor):
    s = studio
    permit(s)
    permit(s, permission="offline")
    change(s, "trash", 0)
    headers = scope(s, actor)
    for suffix in ("", "/permissions", "/access", "/tracks", "/members", "/drafts/voice", "/versions",
                   "/mix/approval", "/mix/listen", "/download", "/live"):
        reply = s.send(actor, url=URL + suffix, headers=headers)
        assert reply.status_code == 403, suffix
        assert set(reply.json()) == {"detail"} and "Harbor" not in reply.text
    audio = s.send(actor, url="/api/v1/audio/" + s.sources["owner"], headers=headers)
    assert audio.status_code == 403
    assert s.send(actor, "PUT", URL, s.doc, {**headers, MATCH: s.tag}).status_code == 403
    if actor != "owner":
        change(s, "restore", 1, actor=actor, status=403)
    change(s, "restore", 1)
    assert s.send("owner").headers["etag"] == s.tag


@pytest.mark.parametrize("actor", ["editor", "viewer", "listener", "other"])
def test_even_approvers_and_site_admin_cannot_move_a_story(studio, request_mix, actor):
    permit(studio)
    for action in ACTIONS:
        change(studio, action, 0, actor=actor, status=403)
    assert "state" not in library(studio, "owner")[0]


def test_strict_origin_scope_and_transition(studio, request_mix):
    s = studio
    for name, status in (("Origin", 403), ("Cookie", 401), (ACCOUNT, 401), (PROJECT, 403)):
        change(s, "trash", 0, omit=[name], status=status)
    for name, value, status in ((ACCOUNT, s.ids["owner"], 401), (PROJECT, ID, 403)):
        change(s, "trash", 0, extra=[(name, value)], status=status)
        change(s, "trash", 0, omit=[name], extra=[(name, "different")], status=status)
    for version in ("00", "+0", "-1", "0.0", "0\n", 0, str(2**53), "０"):
        change(s, "trash", version, body={"stateVersion": version, "action": "trash"}, status=400)
    for fields in ({"action": "trash"}, {"action": "purge", "stateVersion": "0"},
                   {"action": "archive", "stateVersion": "0", "role": "owner"}):
        change(s, "trash", 0, body=fields, status=400)
    change(s, "trash", 0, suffix="?purge=1", status=400)
    change(s, "trash", 0, extra=[("Range", "bytes=0-5")], status=400)
    change(s, "restore", 0, status=409)
    change(s, "archive", 0)
    change(s, "archive", 1, status=409)
    change(s, "unarchive", 1)
    change(s, "trash", 0, status=409)
    change(s, "trash", 2)
    change(s, "unarchive", 3, status=409)
    change(s, "restore", 3)
    change(s, "restore", 3, status=409)


def test_racing_owner_tabs_and_lost_acknowledgement(studio, request_mix):
    barrier = Barrier(2)

    def send(action):
        barrier.wait(timeout=10)
        return change(studio, action, 0, status=None)

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(send, ("archive", "trash"))) == [200, 409]
    row, = library(studio, "owner")
    assert row["stateVersion"] == 1
    change(studio, "trash", 0, status=409)
    assert library(studio, "owner") == [row]


def test_schema_parking_keeps_suspension_and_other_stories_visible(studio, request_mix):
    s = studio
    with catalog.connect(s.path) as db:
        other = records.create_project(db, s.ids["owner"], "Still here")
        db.execute("INSERT INTO memberships VALUES (?,?,'listener')", (other, s.ids["editor"]))
    change(s, "trash", 0)
    catalog.migrate(s.path, 18)
    assert [p["id"] for p in library(s, "editor", "0")] == [other]
    assert [p["id"] for p in s.send("owner", url=BASE).json()["projects"]] == [other]
    assert s.send("editor").status_code == 403
    change(s, "restore", 1, status=503)
    catalog.migrate(s.path)
    change(s, "restore", 1)
    assert len(library(s, "editor")) == 2


@pytest.mark.parametrize("studio", [{"target": 18}], indirect=True)
def test_old_install_without_lifecycle_remains_readable(studio, request_mix):
    assert library(studio, "editor", None)[0]["id"] == ID
    change(studio, "trash", 0, status=503)
    assert studio.send("editor").status_code == 200


def test_pending_invitations_pause_until_restore(studio, request_mix):
    s = studio
    invite = {"role": "viewer", "kind": "project", "projectId": ID, "login": "other"}
    code = s.send("owner", "POST", INVITE, invite).json()
    change(s, "trash", 0)
    assert s.send("owner", "POST", INVITE, invite).status_code == 403
    assert s.send("other", "POST", INVITE + "/accept", code).status_code == 403
    change(s, "restore", 1)
    assert s.send("other", "POST", INVITE + "/accept", code).status_code == 200
    assert s.send("other").headers["x-story-role"] == "viewer"


def test_sample_owner_can_still_withdraw_consent_in_trash(studio, request_mix):
    s = studio
    with catalog.connect(s.path) as db:
        voice = records.register_media(db, s.ids["other"], "voice", "private")
        grants.change(db, s.ids["other"], ID, account_id=s.ids["editor"], permission="voice",
                      voice_id=voice, enabled=True)
    change(s, "trash", 0)
    fields = {"accountId": s.ids["editor"], "projectId": ID, "voiceId": voice, "enabled": "false"}
    assert s.send("viewer", "POST", VOICE, fields).status_code == 403
    assert s.send("other", "POST", VOICE, fields).status_code == 200
    assert s.send("other", "POST", VOICE, {**fields, "enabled": "true"}).status_code == 403
    change(s, "restore", 1)
    assert s.send("editor", url=URL + "/permissions").json()["effective"]["voices"] == []


def test_trash_clears_prior_visits_after_commit_only(studio, activity):
    assert activity("editor", PREVIEW) == []
    change(studio, "trash", 1, status=409)
    assert activity() == [MOVE]
    change(studio, "trash", 0)
    activity(status=403)
    change(studio, "restore", 1)
    assert activity() == []


def test_inflight_listener_rechecked_on_trash(studio, request_mix, monkeypatch):
    s = studio
    preview = request_mix("preview")
    request_mix("approve", preview=preview)
    verify = mix_approvals.verify_audio

    def interleave(wav, digest):
        verify(wav, digest)
        change(s, "trash", 0)

    monkeypatch.setattr(mix_approvals, "verify_audio", interleave)
    reply = s.send("listener", url=URL + "/mix/listen", headers=scope(s, "listener"))
    assert reply.status_code == 403 and "x-story-mix-sha256" not in reply.headers
    assert set(reply.json()) == {"detail"}


def test_late_job_waits_privately_for_its_author_after_restore(studio, request_mix):
    s = studio
    editor = Actor(s.path, s.ids["editor"], ID)
    owner = Actor(s.path, s.ids["owner"], ID)
    job, new = claim(editor)
    assert new
    assert jobs.start(job, job.created_at + 1)
    change(s, "trash", 0)
    assert jobs.finish(job, "late-take", RESULT, job.created_at + 2)
    with pytest.raises(PermissionError):
        jobs.get(editor, "", job.id)
    with pytest.raises(PermissionError):
        claim(editor)
    change(s, "restore", 1)
    assert jobs.get(owner, "", job.id) is None
    assert jobs.get(editor, "", job.id).public()["audio_id"] == "late-take"
    assert s.send("editor").headers["etag"] == s.tag


def test_trash_during_download_does_not_renew_editor(studio, request_mix, monkeypatch):
    s = studio
    permit(s, permission="offline")
    measure = story_audio.Attachment.measure

    def interrupted(source):
        result = measure(source)
        change(s, "trash", 0)
        return result

    monkeypatch.setattr(story_audio.Attachment, "measure", interrupted)
    reply = s.send("editor", url=URL + "/download", headers=scope(s, "editor"))
    assert reply.status_code == 403 and set(reply.json()) == {"detail"}
    assert "x-story-checked-at" not in reply.headers and "etag" not in reply.headers
    assert library(s, "editor") == []


def test_independent_story_survives_original_in_trash(studio, request_mix):
    s = studio
    target = {"id": "second-cast", "title": "Second cast"}
    match = {**scope(s, "owner"), MATCH: s.tag}
    change(s, "archive", 0)
    made = s.send("owner", "POST", URL + "/copy", target, match)
    assert made.status_code == 201
    change(s, "trash", 1)
    assert s.send("owner", "POST", URL + "/copy", {**target, "id": "third"}, match).status_code == 403
    assert s.send("owner", url=BASE + "/second-cast").content == made.content
    audio = "/api/v1/audio/" + s.sources["owner"]
    assert s.send("owner", url=audio, headers={PROJECT: "second-cast"}).content == s.audio.getvalue()
    change(s, "restore", 2)
    assert s.send("owner", url=BASE + "/second-cast").headers["etag"] == made.headers["etag"]
