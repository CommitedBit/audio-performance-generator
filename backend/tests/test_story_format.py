"""Saved stories preserve committed playback values and reject implicit defaults."""
from __future__ import annotations

import json
from copy import deepcopy

import pytest

from app import story_format as story


@pytest.fixture
def doc():
    tracks = [
        {"id": "effects", "type": "sfx", "name": "Bells"},
        {"id": "lead_2", "type": "voice", "name": "演奏"},
        {"id": "bed", "type": "music", "name": "Strings"},
    ]
    clip = {
        "id": "take-9", "trackId": "lead_2", "audioId": "x_" * 32, "label": "Scene\n🎙",
        "start": 0.25, "offset": 0.25, "duration": 1.75, "sourceDuration": 2,
        "gain": 0.875, "fadeIn": 0.05, "fadeOut": 0.125,
    }
    project = {"id": "story-1", "name": "Harbor · 1", "tracks": tracks, "clips": [clip]}
    return {"schemaVersion": 1, "project": project}


def rejected(doc):
    for check in (story.validate, story.encode, lambda value: story.decode(json.dumps(value).encode())):
        with pytest.raises(ValueError) as error:
            check(doc)
        assert "private-sentinel" not in str(error.value)


def test_stable_utf8_keeps_order_and_reused_audio(doc):
    p = doc["project"]
    p["name"] = "灯" * 160
    p["tracks"].append({"id": "lead_1", "type": "voice", "name": "B" * 80})
    p["clips"].append(dict(p["clips"][0], id="a", trackId="lead_1", start=0, gain=0, label=""))
    expected = deepcopy(doc)
    raw = json.dumps(doc, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    assert story.validate(doc) is None
    assert story.encode(doc) == raw == story.encode(dict(reversed(doc.items())))
    fresh = story.decode(raw)
    assert fresh == expected == doc
    assert fresh["project"]["clips"][0] is not p["clips"][0]


def test_empty_story_still_needs_a_track(doc):
    p = doc["project"]
    p["clips"].clear()
    p["tracks"] = p["tracks"][:1]
    assert story.decode(story.encode(doc)) == doc
    p["tracks"].clear()
    rejected(doc)


@pytest.mark.parametrize("patch", [
    {"offset": 1.1600000000000001, "duration": 0.8400000000000005},  # Seven consecutive trims.
    {"offset": .1, "duration": .2, "sourceDuration": .3},
    {"duration": .03, "fadeIn": 3, "fadeOut": 4, "gain": 1.5},
])
def test_preserves_committed_precision_and_fades(doc, patch):
    doc["project"]["clips"][0].update(patch)
    expected = deepcopy(doc)
    assert story.decode(story.encode(doc)) == expected


def test_exact_fields_at_every_level(doc):
    p = doc["project"]
    for obj in (doc, p, p["tracks"][0], p["clips"][0]):
        for key in list(obj):
            original = obj.pop(key)
            rejected(doc)
            obj[key] = original
        obj["private-sentinel"] = "private-sentinel"
        rejected(doc)
        del obj["private-sentinel"]


@pytest.mark.parametrize("version", [True, 1.0, "1", 0, 2])
def test_integer_version_only(doc, version):
    doc["schemaVersion"] = version
    rejected(doc)


@pytest.mark.parametrize(("scope", "field", "value"), [
    ("project", "tracks", {}), ("project", "clips", {}), ("track", "type", []),
    ("track", "type", "video"), ("track", "id", "a\n"), ("project", "id", "x" * 65),
    ("clip", "id", ""), ("clip", "trackId", "other"), ("clip", "audioId", "../x"),
    ("clip", "audioId", "λ"), ("project", "name", " "), ("project", "name", "a" * 161),
    ("track", "name", "a" * 81), ("track", "name", "\t"), ("clip", "label", None),
    ("clip", "label", "text\0"), ("track", "name", "\ud800"), ("project", "name", "\0name"),
])
def test_invalid_field(doc, scope, field, value):
    p = doc["project"]
    obj = {"project": p, "track": p["tracks"][0], "clip": p["clips"][0]}[scope]
    obj[field] = value
    rejected(doc)


@pytest.mark.parametrize("collection", ["tracks", "clips"])
def test_duplicate_ids_without_dangling_references(doc, collection):
    rows = doc["project"][collection]
    rows.append(rows[0].copy())
    rejected(doc)


def test_one_recording_cannot_have_two_source_lengths(doc):
    clips = doc["project"]["clips"]
    clips.append(dict(clips[0], id="another", sourceDuration=3))
    rejected(doc)


@pytest.mark.parametrize("field", ["start", "offset", "duration", "sourceDuration", "gain", "fadeIn", "fadeOut"])
def test_finite_nonnegative_numbers_only(doc, field):
    for value in (-.1, False, "0", None, float("nan"), float("inf"), 10**450):
        doc["project"]["clips"][0][field] = value
        rejected(doc)


@pytest.mark.parametrize("patch", [
    {"duration": 0}, {"offset": 2, "duration": 1e-12}, {"duration": 1.75 + 2e-9},
    {"duration": 1.75 + 1 / 48000}, {"fadeIn": 1e308, "fadeOut": 1e308},
    {"start": 1e308, "duration": 1e308, "sourceDuration": 1e308},
    {"start": 10**308, "duration": 10**308, "sourceDuration": 10**308},
])
def test_bounds_and_overflow(doc, patch):
    doc["project"]["clips"][0].update(patch)
    rejected(doc)


def test_loads_is_shape_independent_but_strict(doc):
    assert story.loads(b'{"title":"Scene"}') == {"title": "Scene"}
    raw = json.dumps(doc).encode()
    bad = [
        b"[]", b"null", b"\xff", b"{", b'{"title":"\\udc00"}',
        b'{"title":NaN}', b'{"x":-Infinity}', b'{"x":1e999}',
        b'{"x":' + b'9' * 450 + b'}', '{"title":"x"}'.encode("utf-16"),
        b'{"title":"private-sentinel","title":"other"}',
        raw.replace(b'"gain":', b'"g\\u0061in":1,"gain":'),
    ]
    for value in bad:
        for check in (story.loads, story.decode):
            with pytest.raises(ValueError) as error:
                check(value)
            assert "private-sentinel" not in str(error.value)
    with pytest.raises(ValueError):
        story.decode(b'{"title":"Scene"}')
    # Depending on the Python runtime, deeply nested JSON may fail during parsing or validation.
    with pytest.raises(ValueError):
        story.decode(b'{"x":' + b'[' * 10_000 + b']' * 10_000 + b'}')


def test_size_limit_counts_wire_and_canonical_utf8_bytes(doc):
    clip = doc["project"]["clips"][0]
    clip.update(label="", gain=1e9)
    limit = 1_048_576
    assert limit == story.MAX_BYTES
    clip["label"] = "!" * (limit - len(story.encode(doc)) - 3) + "灯"
    raw = story.encode(doc)
    assert len(raw) == limit
    assert story.decode(raw) == doc
    for check in (story.loads, story.decode):
        with pytest.raises(ValueError):
            check(raw + b" ")
    clip["label"] += "!"
    rejected(doc)
    # Compact exponent notation can fit on input but expand past the storage cap.
    smaller = raw.replace(b"1000000000.0", b"1e9").replace(b"!", b"!!", 1)
    assert len(smaller) < limit
    with pytest.raises(ValueError):
        story.decode(smaller)
