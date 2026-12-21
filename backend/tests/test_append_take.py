"""A placement can cross only an uninterrupted run of proven one-take appends."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi.testclient import TestClient
from test_place_take import BASE, ORIGIN, clip, generate, open_story, send
from test_takes import studio as studio

from app import catalog, gateway, records, story_documents


def append(s, base, source="voice", *, extra=(), **kwargs):
    reply = send(s, None, source, extra=[("X-Story-Base", base), *extra], **kwargs)
    if reply.status_code == 200:
        added, = (c for c in reply.json()["project"]["clips"] if c["audioId"] == source)
        assert reply.headers["X-Story-Base"] == base
        assert reply.headers["X-Story-Clip-Id"] == added["id"]
        assert reply.headers["X-Story-Role"] == ("owner" if kwargs.get("who") == "owner" else "editor")
    else:
        assert "X-Story-Clip-Id" not in reply.headers and "X-Story-Base" not in reply.headers
    return reply


def test_editors_append_in_commit_order_preserving_overlap_and_retry(studio):
    s = studio
    doc, tag = open_story(s)
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO memberships VALUES ('harbor',?,'editor')", (s.people["other"],))
        records.register_media(db, s.people["owner"], "audio", "bed")
    (s.folder / "bed.wav").write_bytes(s.audio)
    doc["project"]["tracks"].append({"id": "v2", "name": "Voice 2", "type": "voice"})
    prior = [clip("bed", start=11), clip("bed", start=10.5), clip("bed", "v2", 20)]
    doc["project"]["clips"] = prior
    tag = send(s, tag, who="owner", method="PUT", body=doc).headers["etag"]
    generate(s, "answer", who="other", prompt="Second writer")
    gate = Barrier(2)

    def place(who):
        gate.wait(timeout=10)
        return append(s, tag, "answer" if who == "other" else "voice", who=who)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = sorted(pool.map(place, ("editor", "other")), key=lambda reply: reply.headers["etag"])
    assert first.headers["etag"].startswith('"3-') and second.headers["etag"].startswith('"4-')
    clips = second.json()["project"]["clips"]
    assert first.json()["project"]["clips"] == clips[:-1] and clips[:-2] == prior
    assert [c["start"] for c in clips[-2:]] == [12, 13]
    assert {c["audioId"]: c["label"] for c in clips[-2:]} == {"voice": "Dialogue", "answer": "Second writer"}
    assert all(c["trackId"] == "v" for c in clips[-2:])
    before = s.path.read_bytes()
    for who, source in [("tablet", "voice"), ("other", "answer")]:
        retry = append(s, tag, source, who=who)
        assert retry.content == second.content and retry.headers["etag"] == second.headers["etag"]
        assert s.get(who=who).json()["takes"] == []
    assert s.path.read_bytes() == before


def test_v16_advertises_on_open_and_live_and_keeps_legacy_strict(studio):
    s = studio
    headers = {"Cookie": s.cookies["editor"], "X-Story-Account": s.people["editor"], "X-Story-Project": "harbor"}
    url = BASE + "/harbor"
    generate(s)
    with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
        opened = client.get(url, headers=headers)
        assert opened.headers["X-Story-Append"] == "1"
        tag = opened.headers["etag"]
        placed = append(s, tag)
        newer = client.get(url + "/live", headers={**headers, "X-Story-Since": tag})
        assert newer.headers["X-Story-Append"] == "1" and newer.content == placed.content
        send(s, tag, "line", status=412)
        catalog.migrate(s.path, 15)
        assert "X-Story-Append" not in client.get(url, headers=headers).headers
        append(s, tag, "line", status=503)
        legacy = send(s, placed.headers["etag"], "line")
        assert "X-Story-Clip-Id" not in legacy.headers and "X-Story-Base" not in legacy.headers


def test_title_only_requires_original_empty_digest_across_tracks(studio):
    s = studio
    with catalog.connect(s.path) as db:
        project = records.create_project(db, s.people["owner"], "New")
        _, old = story_documents.open_story(db, s.people["owner"], project)
        story_documents.rename_track(db, project, {"trackId": "track-music", "previousName": "Music", "name": "Bed"})
        _, tag = story_documents.open_story(db, s.people["owner"], project)
    for kind in ("music", "speech", "sfx"):
        generate(s, kind, kind=kind, who="owner", project=project)
    send(s, tag, "music", who="owner", project=project)
    append(s, old, "sfx", who="owner", project=project, status=412)
    append(s, tag, "speech", who="owner", project=project)
    result = append(s, tag, "sfx", who="owner", project=project)
    assert result.headers["etag"].startswith('"3-')
    assert [c["start"] for c in result.json()["project"]["clips"]] == [0, 0, 0]
    assert append(s, tag, "music", who="owner", project=project).content == result.content


def test_opt_in_requires_exact_single_base_and_live_author(studio):
    s = studio
    _, tag = open_story(s)
    send(s, None, status=428)
    append(s, tag, body={"start": "0"}, status=400)
    append(s, tag, account="", status=401)
    append(s, tag, scope="elsewhere", status=403)
    append(s, tag, who="owner", status=403)
    for done in (False, True):
        if done:
            current = append(s, tag).headers["etag"]
            append(s, current, status=412)
        append(s, tag, extra=[("If-Match", tag)], status=412)
        append(s, tag, extra=[("X-Story-Base", tag)], status=412)
        for bad in ("*", "W/" + tag, tag + "," + tag, tag.replace('"1-', '"3-'), '"1-' + "f" * 64 + '"'):
            append(s, bad, status=412)
    with catalog.connect(s.path) as db:
        db.execute("UPDATE memberships SET role='viewer' WHERE account_id=?", (s.people["editor"],))
    append(s, tag, status=403)


def test_same_endpoints_cannot_hide_non_placement_or_removal(studio):
    s = studio
    generate(s)
    empty, tag = open_story(s)
    first = send(s, tag)
    removed = send(s, first.headers["etag"], method="PUT", body=empty)
    append(s, tag, status=409)
    # Even the very same clip and marker can come back via a full document PUT.
    send(s, removed.headers["etag"], method="PUT", body=first.json())
    before = s.path.read_bytes()
    for base in (tag, removed.headers["etag"]):
        append(s, base, "line", status=412)
        append(s, base, status=412)
    assert s.path.read_bytes() == before


def test_replay_and_new_append_cannot_cross_an_edit(studio):
    s = studio
    generate(s)
    _, tag = open_story(s)
    first = send(s, tag)
    doc = first.json()
    doc["project"]["clips"][0]["start"] += 1
    latest = send(s, first.headers["etag"], method="PUT", body=doc)
    for source in ("voice", "line"):
        append(s, tag, source, status=412)
    assert send(s, tag).content == latest.content
    assert append(s, latest.headers["etag"], "line").json()["project"]["clips"][-1]["start"] == 2


@pytest.mark.parametrize("fault", [
    "DELETE FROM story_versions WHERE revision=1",
    "UPDATE story_versions SET body=x'00' WHERE revision=2",
    "DELETE FROM version_audio WHERE revision=2",
    "DELETE FROM take_placements WHERE prompt IS NULL",
    "UPDATE take_placements SET prompt='unrelated' WHERE prompt IS NULL",
    "UPDATE generation_jobs SET mime='audio/mpeg' WHERE audio_id='voice'",
    "DELETE FROM recording_hashes WHERE media_id=(SELECT id FROM media WHERE source_id='voice')",
    "UPDATE generation_jobs SET account_id=(SELECT id FROM accounts WHERE name='owner') WHERE audio_id='voice'",
    "INSERT INTO timeline_edits VALUES ('harbor',(SELECT id FROM accounts WHERE name='owner'),'e',x'00','bad',2)",
])
def test_damaged_intermediate_append_prevents_commit(studio, fault):
    s = studio
    generate(s)
    generate(s, "waiting")
    _, tag = open_story(s)
    first = send(s, tag)
    send(s, first.headers["etag"], "line")
    with catalog.connect(s.path) as db:
        db.execute(fault)
    before = s.path.read_bytes()
    append(s, tag, "waiting", status=412)
    assert s.path.read_bytes() == before


@pytest.mark.parametrize("start,duration", [(2**53 - 1, 1), (2**52, 0.5)])
def test_append_requires_advancing_track_and_take_ends(studio, start, duration):
    s = studio
    doc, tag = open_story(s)
    with catalog.connect(s.path) as db:
        records.register_media(db, s.people["owner"], "audio", "bed")
    (s.folder / "bed.wav").write_bytes(s.audio)
    doc["project"]["clips"] = [{**clip("bed", start=start), "duration": duration}]
    tag = send(s, tag, who="owner", method="PUT", body=doc).headers["etag"]
    before = s.path.read_bytes()
    append(s, tag, status=400)
    assert s.path.read_bytes() == before


@pytest.mark.parametrize("fault,status", [("bytes", 400), ("pin", 412)])
def test_append_retry_checks_even_recordings_that_predate_the_request(studio, fault, status):
    s = studio
    generate(s)
    generate(s, "waiting")
    _, tag = open_story(s)
    base = send(s, tag).headers["etag"]
    append(s, base, "line")
    if fault == "bytes":
        (s.folder / "voice.wav").write_bytes(s.audio[:-1] + bytes([s.audio[-1] ^ 1]))
    else:
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM recording_hashes WHERE media_id=(SELECT id FROM media WHERE source_id='voice')")
    before = s.path.read_bytes()
    for source in ("line", "waiting"):
        append(s, base, source, status=status)
    assert s.path.read_bytes() == before
