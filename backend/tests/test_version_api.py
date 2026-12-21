"""Only the Owner can preserve or hear an earlier saved performance."""
from __future__ import annotations

import hashlib
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from test_story_documents import ID, URL
from test_story_documents import studio as studio

from app import catalog, mixdown

ACCOUNT = "X-Story-Account"
PROJECT = "X-Story-Project"
MATCH = "If-Match"
AUTHORED = {"name": "Original narrator", "previousName": ""}
DAY = 86400


@pytest.fixture
def versions_api(studio):
    s = studio
    s.first = s.create()[MATCH]

    def request(path="", *, actor="owner", tag=None, body=None, headers=None, status=200):
        fields = {ACCOUNT: s.ids[actor], PROJECT: ID}
        if tag:
            fields[MATCH] = tag
        fields.update(headers or {})
        method = "POST" if path.startswith("/") else "GET"
        result = s.send(actor, method, URL + "/versions" + path, body, fields)
        assert result.status_code == status
        if status >= 400:
            assert "Original narrator" not in result.text and s.sources["owner"] not in result.text
            assert not any(k.startswith("x-story-") for k in result.headers)
        return result

    return request


def test_named_take_keeps_playing_without_sharing_its_source(studio, versions_api, monkeypatch):
    s, api = studio, versions_api
    assert api().json() == {"versions": [
        {"revision": 1, "version": s.first, "name": None, "supersededAt": None},
    ], "more": False}
    from app import versions

    now = 1_800_000_000
    monkeypatch.setattr(versions, "time", SimpleNamespace(time=lambda: now))
    scope = {ACCOUNT: s.ids["owner"], PROJECT: ID, MATCH: s.first}
    reference = s.send("owner", "POST", URL + "/mix", headers=scope)
    assert reference.status_code == 200
    assert api("/1/name", tag=s.first, body=AUTHORED, status=204).content == b""
    s.doc["project"]["clips"] = []
    second = s.send("editor", "PUT", URL, s.doc, {MATCH: s.first}).headers["etag"]
    s.doc["project"]["tracks"][0]["name"] = "Another ending"
    third = s.send("editor", "PUT", URL, s.doc, {MATCH: second}).headers["etag"]
    now += 30 * DAY - 1
    assert [row["revision"] for row in api().json()["versions"]] == [3, 2, 1]
    now += 1
    api("/2/play", tag=second, status=404)
    api("/2/name", tag=second, body=AUTHORED, status=404)
    assert [row["revision"] for row in api().json()["versions"]] == [3, 1]
    now += 160 * DAY
    assert api("?before=3").json() == {"versions": [
        {"revision": 1, "version": s.first, "name": "Original narrator", "supersededAt": now - 190 * DAY},
    ], "more": False}
    original = api("/1/play", tag=s.first)
    assert original.content == reference.content
    assert original.headers["content-type"] == "audio/wav" and original.headers["x-story-version"] == s.first
    assert original.headers["x-story-mix-sha256"] == hashlib.sha256(reference.content).hexdigest()
    assert "x-story-mix-preview" not in original.headers
    assert s.send("owner").headers["etag"] == third
    assert s.send("viewer", url="/api/v1/audio/" + s.sources["owner"], headers={PROJECT: ID}).status_code == 404
    with catalog.connect(s.path, read_only=True) as db:
        for table in ("mix_previews", "approved_mixes"):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()
        assert db.execute("SELECT revision FROM story_versions").fetchall()[0][0] == 1
    remove = {"name": "", "previousName": AUTHORED["name"]}
    api("/1/name", tag=s.first, body=remove, status=204)
    api("/1/play", tag=s.first, status=404)
    assert [row["revision"] for row in api().json()["versions"]] == [3]


def test_expiry_preserves_an_independent_copy_and_its_own_named_take(studio, versions_api, monkeypatch):
    s, api = studio, versions_api
    from app import versions

    now = 1_800_000_000
    monkeypatch.setattr(versions, "time", SimpleNamespace(time=lambda: now))
    scope = {ACCOUNT: s.ids["owner"], MATCH: s.first}
    made = s.send("owner", "POST", URL + "/copy", {"id": "second", "title": "Sequel"}, scope)
    assert made.status_code == 201
    target = "/api/v1/projects/second"
    other = {ACCOUNT: s.ids["owner"], PROJECT: "second", MATCH: made.headers["etag"]}
    assert s.send("owner", "POST", target + "/versions/1/name", AUTHORED, other).status_code == 204
    heard = api("/1/play", tag=s.first).content
    s.doc["project"]["clips"] = []
    assert s.send("owner", "PUT", URL, s.doc, scope).status_code == 200
    now += 31 * DAY
    assert [v["revision"] for v in api().json()["versions"]] == [2]
    assert s.send("owner", "POST", target + "/versions/1/play", headers=other).content == heard
    changed = made.json()
    changed["project"]["clips"] = []
    assert s.send("owner", "PUT", target, changed, other).status_code == 200
    now += 180 * DAY
    assert s.send("owner", "POST", target + "/versions/1/play", headers=other).content == heard
    with catalog.connect(s.path, read_only=True) as db:
        assert not db.execute("SELECT 1 FROM project_audio").fetchone()
        assert [tuple(r) for r in db.execute("SELECT project_id,revision FROM version_audio")] == [("second", 1)]


def test_unavailable_recording_and_competing_mix_leave_the_version_alone(studio, versions_api):
    from app import mix_api, storage

    s, api = studio, versions_api
    api("/1/name", tag=s.first, body=AUTHORED, status=204)
    s.doc["project"]["clips"] = []
    assert s.send("owner", "PUT", URL, s.doc, {MATCH: s.first}).status_code == 200
    with mix_api.render_slot:
        api("/1/play", tag=s.first, status=429)
    path = storage.audio_path(s.sources["owner"])
    original = path.read_bytes()
    path.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
    result = s.send("owner", "POST", URL + "/versions/1/play", headers={
        ACCOUNT: s.ids["owner"], PROJECT: ID, MATCH: s.first,
    })
    assert result.status_code == 422 and result.json()["audioId"] == s.sources["owner"]
    path.write_bytes(original)
    assert api("/1/play", tag=s.first).content.startswith(b"RIFF")
    assert api().json()["versions"][-1]["name"] == "Original narrator"


@pytest.mark.parametrize("actor", ["editor", "viewer", "listener", "other"])
def test_only_owner_can_use_history(studio, versions_api, actor):
    s, api = studio, versions_api
    if actor == "editor":
        for grant in ("approveMix", "offline"):
            assert s.send("owner", "POST", URL + "/permissions", {
                "accountId": s.ids[actor], "permission": grant, "enabled": "true",
            }).status_code == 200
    api(actor=actor, status=403)
    api("/1/name", actor=actor, tag=s.first, body=AUTHORED, status=403)
    api("/1/play", actor=actor, tag=s.first, status=403)


@pytest.mark.parametrize("path", ["", "/1/name", "/1/play"])
def test_scope_and_schema_required(studio, versions_api, path):
    s, api = studio, versions_api
    args = {"body": AUTHORED} if path == "/1/name" else {}
    for header, value, status in [
        (ACCOUNT, s.ids["editor"], 401), (PROJECT, "other", 403), ("Origin", "null", 403),
        ("Range", "bytes=0-10", 400),
    ]:
        api(path, headers={header: value}, tag=s.first, status=status, **args)
    if path:
        api(path, status=428, **args)
        api(path, tag='"1-' + "0" * 64 + '"', status=409, **args)
        api(path + "?name=old", tag=s.first, status=400, **args)
    catalog.migrate(s.path, 17)
    assert api(path, tag=s.first, status=503, **args).json() == {"detail": "Version history unavailable"}


def test_reject_ambiguous_or_invalid_fields(studio, versions_api):
    s, api = studio, versions_api
    for bad in ("?before=-1", "?before=2&before=3", "?other=4", "?before=99999999999999999999"):
        api(bad, status=400)
    for bad in ("0", "-1", "00", "2.0", "99999999999999999999"):
        api("/" + bad + "/play", tag=s.first, status=400)
    api("/1/play", tag=s.first, body=AUTHORED, status=400)
    for bad in ({"name": "x"}, {**AUTHORED, "extra": ""}, {**AUTHORED, "name": "  "}):
        api("/1/name", tag=s.first, body=bad, status=400)
    assert api().json()["versions"][0]["name"] is None


def test_concurrent_names_do_not_clobber_each_other(studio, versions_api):
    s, api = studio, versions_api

    def change(name):
        return s.send("owner", "POST", URL + "/versions/1/name", {**AUTHORED, "name": name},
                      {ACCOUNT: s.ids["owner"], PROJECT: ID, MATCH: s.first}).status_code

    names = ("Stage left", "Stage right")
    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(change, names))
    assert sorted(outcomes) == [204, 409]
    assert api().json()["versions"][0]["name"] == names[outcomes.index(204)]
    api("/1/name", tag=s.first, body={"name": "", "previousName": names[outcomes.index(409)]}, status=409)


@pytest.mark.parametrize("change,status", [("expire", 404), ("logout", 401), ("edit", 200)])
def test_recheck_after_render_without_holding_writer(studio, versions_api, monkeypatch, change, status):
    s, api = studio, versions_api
    assert api().status_code == 200
    from app import versions

    now = 1_800_000_000
    monkeypatch.setattr(versions, "time", SimpleNamespace(time=lambda: now))
    s.doc["project"]["clips"] = []
    second = s.send("editor", "PUT", URL, s.doc, {MATCH: s.first}).headers["etag"]
    render = mixdown.render

    def paused(*args):
        nonlocal now
        result = render(*args)
        if change == "expire":
            now += 30 * DAY
        elif change == "logout":
            with catalog.connect(s.path) as db:
                db.execute("DELETE FROM sessions WHERE account_id=?", (s.ids["owner"],))
        else:
            s.doc["project"]["tracks"][0]["name"] = "A later edit"
            assert s.send("editor", "PUT", URL, s.doc, {MATCH: second}).status_code == 200
        return result

    monkeypatch.setattr(mixdown, "render", paused)
    result = api("/1/play", tag=s.first, status=status)
    if status == 200:
        assert result.headers["x-story-version"] == s.first and result.content.startswith(b"RIFF")


def test_expired_during_missing_audio_response_returns_no_recording_details(studio, versions_api, monkeypatch):
    s, api = studio, versions_api
    assert api().status_code == 200
    from app import versions

    now = 1_800_000_000
    monkeypatch.setattr(versions, "time", SimpleNamespace(time=lambda: now))
    s.doc["project"]["clips"] = []
    assert s.send("owner", "PUT", URL, s.doc, {MATCH: s.first}).status_code == 200

    def missing(*args):
        nonlocal now
        now += 30 * DAY
        raise mixdown.RecordingError(s.sources["owner"])

    monkeypatch.setattr(mixdown, "render", missing)
    api("/1/play", tag=s.first, status=404)
