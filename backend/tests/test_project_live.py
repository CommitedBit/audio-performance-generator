"""Live readers follow committed timelines, including after authority changes during a wait."""
from __future__ import annotations

import asyncio
import sqlite3
from contextlib import closing

import pytest
from fastapi.testclient import TestClient
from test_story_documents import ID, ORIGIN, URL
from test_story_documents import studio as studio

from app import catalog, gateway, project_api, records, story_format

ACCOUNT, PROJECT, SINCE = "X-Story-Account", "X-Story-Project", "X-Story-Since"
OLDER = '"0-' + "0" * 64 + '"'


@pytest.fixture
def poll(studio, monkeypatch):
    s = studio
    s.tag = s.create()["If-Match"]
    monkeypatch.setattr(project_api, "LIVE_WAIT", 0, raising=False)
    with TestClient(gateway.app, base_url=ORIGIN, root_path="/api") as client:
        def get(actor="editor", *, since=s.tag, project=ID, omit=(), extra=(), query="", status=200):
            headers = {**s.cookies[actor], ACCOUNT: s.ids[actor], PROJECT: project, SINCE: since}
            reply = client.get(f"/api/v1/projects/{project}/live{query}", headers=[
                *((k, v) for k, v in headers.items() if k not in omit), *extra,
            ])
            assert reply.status_code == status
            assert reply.headers["cache-control"] == "no-store"
            assert "X-Story-Edit-Id" not in reply.headers and "X-Story-Edit-Revision" not in reply.headers
            if status < 300:
                assert reply.headers["X-Story-Live"] == "1"
                if status == 204:
                    assert not reply.content
                else:
                    assert reply.headers["X-Story-Edits"] == "1"
            else:
                assert "X-Story-Role" not in reply.headers and "ETag" not in reply.headers
                assert "Intro" not in reply.text
            return reply

        yield get


def test_current_snapshot_only_and_no_private_activity(studio, poll):
    s = studio
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO drafts VALUES (?,?,?,?,?,?,?,?,?)",
                   (s.ids["owner"], ID, "voice", "draft", 1, "unshared", "", "", None))
        db.execute("INSERT INTO private_takes SELECT id, ? FROM media WHERE source_id=?", (ID, s.sources["editor"]))
    for actor in ("owner", "editor", "viewer"):
        opened = s.send(actor)
        assert opened.headers["X-Story-Live"] == "1"
        assert poll(actor, status=204).headers["X-Story-Role"] == actor
        reply = poll(actor, since=OLDER)
        assert reply.headers["X-Story-Role"] == actor
        assert reply.content == opened.content and reply.headers["etag"] == s.tag
        assert "unshared" not in reply.text and s.sources["editor"] not in reply.text
    for start in (14, 18):
        s.doc["project"]["clips"][0]["start"] = start
        saved = s.send("owner", "PUT", URL, s.doc, {"If-Match": s.send("owner").headers["etag"]})
        assert saved.status_code == 200
    resumed = poll("viewer")
    assert resumed.json() == s.doc and resumed.headers["etag"] == saved.headers["etag"]


def test_header_and_access_guards(studio, poll):
    for actor in ("listener", "other"):
        poll(actor, since=OLDER, status=403)
    poll(omit=["Cookie"], extra=[("X-API-Key", "service-only")], status=401)
    poll(extra=[("Origin", "null")], status=403)
    poll(extra=[("Origin", ORIGIN)] * 2, status=403)
    poll(query="?since=0", status=400)
    for header, missing, repeated, value in [
        (ACCOUNT, 401, 401, studio.ids["editor"]), (PROJECT, 403, 403, ID), (SINCE, 428, 400, studio.tag),
    ]:
        poll(omit=[header], status=missing)
        poll(extra=[(header, value)], status=repeated)
        poll(omit=[header], extra=[(header, "wrong")], status=repeated)


def test_only_an_exact_strong_cursor(studio, poll):
    tag = studio.tag
    for bad in ("", "*", "W/" + tag, tag[1:-1], tag + ", " + tag, '"01-' + tag[3:], tag[:-2] + 'G"'):
        poll(since=bad, status=400)
    for revision in ("1", "2", "9" * 19):
        poll(since='"' + revision + "-" + "0" * 64 + '"', status=412)


def test_title_only_project_can_change_without_a_new_revision(studio, poll):
    s = studio
    with catalog.connect(s.path) as db:
        project = records.create_project(db, s.ids["owner"], "Before")
    url = URL.removesuffix(ID) + project
    tag = s.send("owner", url=url).headers["etag"]
    poll("owner", project=project, since=tag, status=204)
    assert s.send("owner", "POST", url + "/title",
                  {"title": "After", "previousTitle": "Before", "revision": "0"}).status_code == 200
    latest = poll("owner", project=project, since=tag)
    assert latest.json()["project"]["name"] == "After"
    assert latest.headers["etag"].startswith('"0-') and latest.headers["etag"] != tag


@pytest.mark.parametrize("change,status", [
    ("title", 200), ("demote", 204), ("remove", 403), ("expire", 401), ("origin", 403), ("park", 503),
])
def test_rechecks_access_after_releasing_catalog(studio, poll, monkeypatch, change, status):
    s = studio
    pauses = []

    async def between_reads(request, delay):
        pauses.append(delay)
        assert len(pauses) == 1 and 0 < delay <= 0.5
        with closing(sqlite3.connect(s.path, timeout=0)) as db, db:
            db.execute("BEGIN EXCLUSIVE")
            if change == "title":
                # A different connection commits the document and its version together.
                body = db.execute("SELECT body FROM story_documents").fetchone()[0]
                updated = story_format.decode(body)
                updated["project"]["name"] = "New title"
                db.execute("UPDATE projects SET title = 'New title'")
                db.execute("UPDATE story_documents SET body=?, revision=2", (story_format.encode(updated),))
            if change == "demote":
                db.execute("UPDATE memberships SET role='viewer' WHERE role='editor'")
            if change == "remove":
                db.execute("DELETE FROM memberships WHERE role='editor'")
            if change == "expire":
                db.execute("UPDATE sessions SET expires_at=0")
        if change == "origin":
            monkeypatch.setenv("STORY_ORIGIN", "https://different.test")
        if change == "park":
            catalog.migrate(s.path, target=15)

    monkeypatch.setattr(project_api, "LIVE_WAIT", 8)
    monkeypatch.setattr(project_api, "_disconnected", between_reads)
    reply = poll(status=status, extra=[("Origin", ORIGIN)])
    assert len(pauses) == 1
    if change == "demote":
        assert reply.headers["X-Story-Role"] == "viewer"
    if change == "title":
        assert reply.json()["project"]["name"] == "New title"


def test_unchanged_reader_neither_reserves_writer_nor_parses_body(studio, poll, monkeypatch):
    def unexpected(*args):
        pytest.fail("an unchanged read decoded the timeline")

    monkeypatch.setattr(story_format, "decode", unexpected)
    with catalog.connect(studio.path) as writer:
        writer.execute("UPDATE story_documents SET revision=2")
        poll(status=204)  # Only the previous, committed revision is visible.


async def test_disconnect_stops_polling_through_gateway_middleware(studio, monkeypatch):
    s = studio
    headers = {**s.cookies["editor"], ACCOUNT: s.ids["editor"], PROJECT: ID, SINCE: s.create()["If-Match"]}
    scope = {
        "type": "http", "http_version": "1.1", "scheme": "https", "method": "GET",
        "path": URL + "/live", "root_path": "/api", "query_string": b"",
        "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()],
    }
    received = []

    async def receive():
        # Real middleware has a scheduling checkpoint before ASGI receive returns.
        await asyncio.sleep(0)
        received.append(True)
        if len(received) == 1:
            return {"type": "http.request", "body": b""}
        return {"type": "http.disconnect"}

    async def send(message):
        pass

    # A closed client should never tie up the poll for another catalog lookup.
    monkeypatch.setattr(project_api, "LIVE_INTERVAL", 5)
    await asyncio.wait_for(gateway.app(scope, receive, send), 1)
    assert len(received) >= 2


@pytest.mark.parametrize("studio", [{"target": 15}], indirect=True)
def test_older_catalog_does_not_advertise_live_reads(studio, poll):
    assert "X-Story-Live" not in studio.send("viewer").headers
    poll(status=503)
