"""A replacement or withdrawal acts on one exact approval and invalidates older previews."""
from __future__ import annotations

import re
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from test_mix_api import ACCOUNT, HASH, MATCH, PROJECT, VERSION, permit
from test_mix_approval_api import BASELINE, PREVIEW, expected
from test_mix_approval_api import request_mix as request_mix
from test_mix_listen_api import listen as listen
from test_story_documents import ID, ORIGIN, URL
from test_story_documents import studio as studio

from app import catalog, mix_approvals, mixdown, storage

TAG = "X-Story-Approval-Tag"


def publish(send):
    preview = send("preview")
    ack = send("approve", preview=preview)
    assert ack.json() == expected(preview)
    tag = ack.headers.get(TAG, "")
    assert re.fullmatch(r'"mix-[0-9a-f]{64}"', tag)
    assert preview.headers[PREVIEW] not in tag
    return preview, tag


def revise(studio):
    studio.doc["project"]["clips"][0]["gain"] = 0.5
    edit = studio.send("editor", "PUT", URL, studio.doc, {MATCH: studio.tag})
    assert edit.status_code == 200
    studio.tag = edit.headers["etag"]


def withdraw(send, tag, actor="owner", status=200):
    result = send("withdraw", actor, status=status, replace={MATCH: tag})
    assert TAG not in result.headers
    if status == 200:
        assert result.json() == {"approved": None}


@pytest.mark.parametrize("actor", ["owner", "editor"])
def test_withdraw_after_edit_without_rerendering(studio, request_mix, listen, actor):
    send = request_mix
    permit(studio)
    assert TAG not in send("approval", actor).headers
    preview = send("preview")
    assert TAG not in preview.headers
    ack = send("approve", preview=preview)
    tag = ack.headers[TAG]
    assert send("approval", actor).headers[TAG] == tag
    revise(studio)
    pending = send("preview", actor)
    assert pending.headers[TAG] == tag and pending.headers[BASELINE] == preview.headers[VERSION]
    assert pending.content != preview.content
    storage.audio_path(studio.sources["owner"]).unlink()
    send("preview", actor, status=422)
    assert listen() == preview.content
    withdraw(send, tag, actor)
    assert send("approval").json() == {"approved": None}
    assert TAG not in send("approval").headers
    assert listen(metadata=True) == {"mix": None}
    listen(code=404)
    send("approve", actor, pending, status=409)
    withdraw(send, tag, actor, 409)
    assert studio.send("owner").headers["etag"] == studio.tag


def test_identical_approval_replaces_the_tag_not_the_revision(request_mix, listen):
    first, tag = publish(request_mix)
    second, replacement = publish(request_mix)
    assert first.content == second.content and expected(first) == expected(second)
    assert tag != replacement and request_mix("approval").headers[TAG] == replacement
    withdraw(request_mix, tag, status=409)
    assert listen() == second.content
    withdraw(request_mix, replacement)
    listen(code=404)


def test_require_current_individual_grant(studio, request_mix, listen):
    send = request_mix
    first, tag = publish(send)
    permit(studio, permission="offline")
    for who in ("other", "editor", "viewer", "listener"):
        withdraw(send, tag, who, 403)
    permit(studio)
    assert send("approval", "editor").headers[TAG] == tag
    permit(studio, False)
    withdraw(send, tag, "editor", 403)
    assert listen() == first.content


def test_withdrawal_needs_one_approval_and_an_empty_scoped_write(studio, request_mix):
    send = request_mix
    p, tag = publish(send)

    def denied(code, **kwargs):
        result = send("withdraw", status=code, replace={MATCH: tag}, **kwargs)
        assert TAG not in result.headers

    for key, code in (("Origin", 403), ("Cookie", 401), (ACCOUNT, 401), (PROJECT, 403), (MATCH, 428)):
        denied(code, omit=[key])
    for key, value, code in (("Origin", ORIGIN, 403), (ACCOUNT, studio.ids["owner"], 401),
                             (PROJECT, ID, 403), (MATCH, tag, 400), (PREVIEW, "0" * 32, 400),
                             (HASH, p.headers[HASH], 400), ("Range", "bytes=0-1", 400)):
        denied(code, extra=[(key, value)])
    for bad in ("*", tag[1:-1], "W/" + tag, tag + ", " + tag, p.headers[VERSION]):
        withdraw(send, bad, status=400)
    denied(400, suffix="?version=1")
    denied(400, body=b"{}")
    denied(400, body=iter([b"a", b"b"]))
    assert send("approval").headers[TAG] == tag


@pytest.mark.parametrize("action", ["approve", "withdraw"])
def test_failed_write_preserves_shared_audio_and_pending_replacement(studio, request_mix, listen, monkeypatch, action):
    first, tag = publish(request_mix)
    revise(studio)
    pending = request_mix("preview")
    assert pending.content != first.content
    original = getattr(mix_approvals, action)

    def fail_after_change(*args):
        original(*args)
        raise catalog.CatalogError("private renderer")

    with monkeypatch.context() as patch:
        patch.setattr(mix_approvals, action, fail_after_change)
        if action == "approve":
            request_mix("approve", preview=pending, status=503)
        else:
            withdraw(request_mix, tag, status=503)
    assert listen() == first.content and request_mix("approval").headers[TAG] == tag
    assert request_mix("approve", preview=pending).json() == expected(pending)
    assert listen() == pending.content
    withdraw(request_mix, tag, status=409)


@pytest.mark.parametrize("change", ["withdraw", "replace"])
def test_a_preview_rendering_across_a_change_cannot_be_published(studio, request_mix, monkeypatch, change):
    send = request_mix
    permit(studio)
    first, tag = publish(send)
    competing = send("preview", "editor")
    render = mixdown.render

    def concurrent(clips, sources):
        if change == "withdraw":
            withdraw(send, tag)
        else:
            send("approve", "editor", competing)
        return render(clips, sources)

    monkeypatch.setattr(mixdown, "render", concurrent)
    assert TAG not in send("preview", status=409).headers
    with catalog.connect(studio.path, read_only=True) as db:
        assert not db.execute("SELECT 1 FROM mix_previews").fetchall()
    assert send("approval").json() == (expected(first) if change == "replace" else {"approved": None})


def test_pending_replacement_and_withdrawal_have_one_winner(studio, request_mix, listen):
    first, tag = publish(request_mix)
    permit(studio)
    revise(studio)
    pending = request_mix("preview", "editor")
    assert pending.content != first.content
    start = threading.Barrier(2, timeout=10)

    def race(action):
        start.wait()
        if action == "approve":
            headers = {MATCH: studio.tag, HASH: pending.headers[HASH], PREVIEW: pending.headers[PREVIEW]}
            who = "editor"
        else:
            headers = {MATCH: tag}
            who = "owner"
        headers.update({ACCOUNT: studio.ids[who], PROJECT: ID})
        return studio.send(who, "POST", URL + "/mix/" + action, headers=headers).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        codes = list(pool.map(race, ["approve", "withdraw"]))
    assert sorted(codes) == [200, 409]
    if codes[0] == 200:
        assert listen() == pending.content
    else:
        listen(code=404)
    request_mix("approve", "editor", pending, status=409)


def test_withdrawal_while_listener_bytes_are_being_verified(request_mix, listen, monkeypatch):
    _, tag = publish(request_mix)
    check = mix_approvals.verify_audio

    def in_flight(wav, digest):
        check(wav, digest)
        withdraw(request_mix, tag)

    monkeypatch.setattr(mix_approvals, "verify_audio", in_flight)
    listen(code=409)
    listen(code=404)


def test_withdrawal_rechecks_session_at_storage_boundary(studio, request_mix, listen, monkeypatch):
    p, tag = publish(request_mix)
    original = mix_approvals.withdraw

    def expired(db, *args):
        db.execute("UPDATE sessions SET expires_at=1")
        original(db, *args)

    monkeypatch.setattr(mix_approvals, "withdraw", expired)
    withdraw(request_mix, tag, status=401)
    assert listen() == p.content


@pytest.mark.parametrize("studio", [{"target": 16}], indirect=True)
def test_catalog_without_approvals_does_not_allow_withdrawal(request_mix):
    withdraw(request_mix, '"mix-' + "e" * 64 + '"', status=503)
