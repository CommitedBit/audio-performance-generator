"""Only an explicit, current approver can select the very bytes they previewed."""
from __future__ import annotations

import hashlib
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from test_mix_api import ACCOUNT, HASH, MATCH, PROJECT, VERSION, permit
from test_story_documents import ID, ORIGIN, URL
from test_story_documents import studio as studio

from app import catalog, gateway, mixdown, storage

PREVIEW = "X-Story-Mix-Preview"
BASELINE = "X-Story-Approved-Version"


@pytest.fixture
def request_mix(studio):
    s = studio
    s.tag = s.create()[MATCH]

    def send(action, who="owner", preview=None, *, status=200, replace=None, omit=(), extra=(), body=None, suffix=""):
        fields = {**s.cookies[who], "Origin": ORIGIN, ACCOUNT: s.ids[who], PROJECT: ID}
        if action == "preview":
            fields[MATCH] = s.tag
        if preview is not None:
            fields.update({MATCH: preview.headers[VERSION], HASH: preview.headers[HASH], PREVIEW: preview.headers[PREVIEW]})
        fields.update(replace or {})
        method = "GET" if action == "approval" else "POST"
        with TestClient(gateway.app, base_url=ORIGIN, root_path="/api") as client:
            response = client.request(method, URL + "/mix/" + action + suffix, content=body,
                                      headers=[*((k, v) for k, v in fields.items() if k not in omit), *extra])
        assert response.status_code == status
        assert response.headers["cache-control"] == "no-store"
        if action == "preview" and status == 200:
            assert response.headers["content-type"] == "audio/wav"
            assert response.content.startswith(b"RIFF")
            assert response.headers[VERSION] == fields[MATCH]
            assert response.headers[HASH] == hashlib.sha256(response.content).hexdigest()
            assert re.fullmatch("[0-9a-f]{32}", response.headers.get(PREVIEW, ""))
        else:
            assert response.headers["content-type"] == "application/json"
            assert all(key not in response.headers for key in (HASH, PREVIEW, VERSION, BASELINE))
            if status == 200:
                assert set(response.json()) == {"approved"}
            else:
                assert set(response.json()) <= {"detail", "audioId"}
            assert all(x not in response.text for x in ("Intro", "private renderer", str(s.path.parent)))
        return response
    return send


def expected(p):
    return {"approved": {"version": p.headers[VERSION], "sha256": p.headers[HASH]}}


@pytest.mark.parametrize("actor", ["owner", "editor"])
def test_approve_the_original_bytes_despite_an_edit(studio, request_mix, actor, monkeypatch):
    s = studio
    permit(s)
    empty = {"approved": None}
    assert request_mix("approval", actor, omit=["Origin"]).json() == empty
    preview = request_mix("preview", actor)
    assert BASELINE not in preview.headers
    assert request_mix("approval").json() == empty
    doc = {"schemaVersion": 1, "project": {**s.doc["project"], "clips": []}}
    edit = s.send("editor", "PUT", URL, doc, {MATCH: s.tag})
    assert edit.status_code == 200
    latest = edit.headers["etag"]
    assert latest != s.tag
    request_mix("preview", actor, status=412)
    request_mix("approve", actor, preview, replace={MATCH: latest}, status=409)
    request_mix("approve", actor, preview, replace={HASH: "0" * 64}, status=409)
    request_mix("approve", actor, preview, replace={PREVIEW: "0" * 32}, status=409)
    assert request_mix("approval").json() == empty

    # The response bytes are the approval target even after all live sources disappear.
    storage.audio_path(s.sources["owner"]).unlink()
    render = Mock(wraps=mixdown.render)
    monkeypatch.setattr(mixdown, "render", render)
    assert request_mix("approve", actor, preview).json() == expected(preview)
    render.assert_not_called()
    assert request_mix("approval", "editor").json() == expected(preview)
    request_mix("approve", actor, preview, status=409)
    with catalog.connect(s.path, read_only=True) as db:
        row = db.execute("SELECT project_id, actor_id, wav FROM approved_mixes").fetchone()
        assert tuple(row) == (ID, s.ids[actor], preview.content)
    assert s.send("owner").headers["etag"] == latest


def test_other_roles_and_unrelated_grants_do_not_enable_approval(studio, request_mix):
    permit(studio, permission="offline")
    p = request_mix("preview")
    for user in ("listener", "other", "editor", "viewer"):
        request_mix("approval", user, status=403)
        request_mix("preview", user, status=403)
        request_mix("approve", user, p, status=403)
    permit(studio)
    request_mix("approve", "editor", p, status=409)
    own = request_mix("preview", "editor")
    permit(studio, False)
    request_mix("approve", "editor", own, status=403)
    assert request_mix("approval").json() == {"approved": None}


@pytest.mark.parametrize("action", ["approval", "preview", "approve"])
def test_reject_unscoped_ambiguous_and_nonempty_requests(studio, request_mix, action):
    p = request_mix("preview") if action == "approve" else None

    def invalid(code, **kwargs):
        request_mix(action, preview=p, status=code, **kwargs)

    for key, code in (("Cookie", 401), (ACCOUNT, 401), (PROJECT, 403)):
        invalid(code, omit=[key])
    for key, value, code in (("Origin", ORIGIN, 403), (ACCOUNT, studio.ids["owner"], 401), (PROJECT, ID, 403)):
        invalid(code, extra=[(key, value)])
    invalid(403, replace={"Origin": "https://elsewhere.test"})
    invalid(400, suffix="?id=1")
    invalid(400, extra=[("Range", "bytes=1-3")])
    invalid(400, body=b"{}")
    invalid(400, body=iter([b"x", b"y"]))
    if action != "approval":
        invalid(403, omit=["Origin"])
        invalid(428, omit=[MATCH])
    if action == "approve":
        for key in (HASH, PREVIEW):
            invalid(400, omit=[key])
            invalid(400, replace={key: "unknown"})
            invalid(400, extra=[(key, p.headers[key])])
        invalid(400, extra=[(MATCH, studio.tag)])
    assert request_mix("approval").json() == {"approved": None}


def test_superseded_preview_cannot_displace_another_approval(studio, request_mix):
    permit(studio)
    first = request_mix("preview")
    newer = request_mix("preview")
    assert newer.content == first.content and newer.headers[PREVIEW] != first.headers[PREVIEW]
    request_mix("approve", preview=first, status=409)
    competing = request_mix("preview", "editor")
    assert request_mix("approve", preview=newer).json() == expected(newer)
    request_mix("approve", "editor", competing, status=409)
    next_mix = request_mix("preview", "editor")
    assert next_mix.headers.get(BASELINE) == newer.headers[VERSION]
    assert request_mix("approval").json() == expected(newer)


def test_current_approval_survives_a_failed_preview_and_lost_session(studio, request_mix):
    p = request_mix("preview")
    request_mix("approve", preview=p)
    pending = request_mix("preview")
    storage.audio_path(studio.sources["owner"]).unlink()
    assert request_mix("preview", status=422).json()["audioId"] == studio.sources["owner"]
    with catalog.connect(studio.path) as db:
        db.execute("DELETE FROM sessions WHERE account_id=?", (studio.ids["owner"],))
    request_mix("approve", preview=pending, status=401)
    permit(studio)
    assert request_mix("approval", "editor").json() == expected(p)


def test_render_rechecks_before_storing_any_private_bytes(studio, request_mix, monkeypatch):
    permit(studio)
    render = mixdown.render

    def revoked(clips, sources):
        permit(studio, False)
        return render(clips, sources)

    monkeypatch.setattr(mixdown, "render", revoked)
    request_mix("preview", "editor", status=403)
    with catalog.connect(studio.path, read_only=True) as db:
        assert not db.execute("SELECT 1 FROM mix_previews").fetchall()


def test_save_during_render_never_relabels_the_preview(studio, request_mix, monkeypatch):
    render = mixdown.render
    changed = {"schemaVersion": 1, "project": {**studio.doc["project"], "clips": []}}

    def save(clips, sources):
        assert clips == studio.doc["project"]["clips"]
        result = studio.send("editor", "PUT", URL, changed, {MATCH: studio.tag})
        assert result.status_code == 200 and result.headers["etag"] != studio.tag
        return render(clips, sources)

    monkeypatch.setattr(mixdown, "render", save)
    p = request_mix("preview")
    assert request_mix("approve", preview=p).json() == expected(p)
    assert studio.send("editor").json() == changed


def test_competing_approvals_have_one_winner(studio, request_mix):
    permit(studio)
    owner = request_mix("preview")
    editor = request_mix("preview", "editor")
    barrier = threading.Barrier(2)

    def send(who, p):
        with TestClient(gateway.app, base_url=ORIGIN, root_path="/api") as client:
            barrier.wait(timeout=5)
            return client.post(URL + "/mix/approve", headers={
                **studio.cookies[who], "Origin": ORIGIN, ACCOUNT: studio.ids[who], PROJECT: ID,
                MATCH: studio.tag, PREVIEW: p.headers[PREVIEW], HASH: p.headers[HASH],
            }).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(send, ("owner", "editor"), (owner, editor)))
    assert sorted(responses) == [200, 409]
    with catalog.connect(studio.path, read_only=True) as db:
        winner, = db.execute("SELECT actor_id FROM approved_mixes").fetchall()
        assert winner[0] == studio.ids[("owner", "editor")[responses.index(200)]]


@pytest.mark.parametrize("studio", [{"target": 16}], indirect=True)
def test_older_catalog_fails_closed_without_rendering(studio, request_mix, monkeypatch):
    render = Mock(wraps=mixdown.render)
    monkeypatch.setattr(mixdown, "render", render)
    request_mix("approval", status=503)
    request_mix("preview", status=503)
    request_mix("approve", status=503)
    render.assert_not_called()


@pytest.mark.parametrize("action", ["preview", "approve"])
def test_login_expires_at_the_storage_boundary(studio, request_mix, action, monkeypatch):
    from app import mix_approvals

    p = request_mix("preview") if action == "approve" else None
    store = getattr(mix_approvals, action)

    def expired(db, *args):
        # The clock can cross the session's deadline while the writer is active.
        db.execute("UPDATE sessions SET expires_at=1")
        return store(db, *args)

    monkeypatch.setattr(mix_approvals, action, expired)
    request_mix(action, preview=p, status=401)
    with catalog.connect(studio.path, read_only=True) as db:
        assert not db.execute("SELECT 1 FROM approved_mixes").fetchall()


@pytest.mark.parametrize("action", ["preview", "approve"])
def test_catalog_failure_rolls_back_the_whole_request(studio, request_mix, action, monkeypatch):
    from app import mix_approvals

    p = request_mix("preview") if action == "approve" else None
    store = getattr(mix_approvals, action)

    def abort(*args):
        store(*args)
        raise catalog.CatalogError("private renderer detail")

    with monkeypatch.context() as patch:
        patch.setattr(mix_approvals, action, abort)
        request_mix(action, preview=p, status=503)
    assert request_mix("approval").json() == {"approved": None}
    if p is None:
        with catalog.connect(studio.path, read_only=True) as db:
            assert not db.execute("SELECT 1 FROM mix_previews").fetchall()
    else:
        assert request_mix("approve", preview=p).json() == expected(p)
