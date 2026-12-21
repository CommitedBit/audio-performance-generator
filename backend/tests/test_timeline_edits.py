"""A committed gesture carries one intent, not a full clip or a private draft."""
from __future__ import annotations

import json
import math

import pytest

from app.timeline_edits import decode

EDIT = {
    "editId": "e22093b0-d715-42c0-aef3-09088b111f5d",
    "projectId": "Story-A",
    "clipId": "clip_2",
    "baseRevision": 7,
    "kind": "move",
    "before": 10,
    "after": 14,
}


def wire(**changes):
    return json.dumps({**EDIT, **changes}).encode()


def reject(raw, project="Story-A"):
    with pytest.raises(ValueError) as error:
        decode(raw, project)
    assert "private-sentinel" not in str(error.value)


@pytest.mark.parametrize(("kind", "before", "after"), [
    ("move", 10, 14), ("trimStart", 1.75, 0), ("trimEnd", 6, 5),
    ("gain", 1.25, 0), ("fadeIn", 0, 0.1), ("fadeOut", 0.125, 0),
])
def test_keeps_one_explicit_intent(kind, before, after):
    expected = dict(EDIT, kind=kind, before=before, after=after)
    raw = json.dumps(dict(reversed(expected.items()))).encode()
    result = decode(raw, "Story-A")
    assert result == expected == decode(raw, "Story-A")
    assert type(result["baseRevision"]) is int
    assert type(result["before"]) is float and type(result["after"]) is float


def test_identity_and_revision_boundaries():
    for revision in (0, 2**53 - 1):
        for variant in "89ab":
            edit_id = EDIT["editId"][:19] + variant + EDIT["editId"][20:]
            expected = dict(EDIT, editId=edit_id, projectId="a", clipId="Z_-" * 21 + "9", baseRevision=revision)
            assert decode(wire(**expected), "a") == expected
    reject(wire(), "story-a")
    reject(wire(), "Story-A ")


@pytest.mark.parametrize("field", ["projectId", "clipId"])
def test_only_story_identifiers(field):
    for bad in ("", "a" * 65, "a/b", "Å", "clip\n", " clip", "clip ", 42, False, [], None):
        reject(wire(**{field: bad}), bad if field == "projectId" else "Story-A")


def test_canonical_lowercase_uuid4_only():
    key = EDIT["editId"]
    for bad in (key.upper(), key.replace("-", ""), "{" + key + "}", key + "\n", key + " ",
                key.replace("-42", "-12"), key.replace("-ae", "-ce"), "g" + key[1:], None, []):
        reject(wire(editId=bad))


def test_no_missing_or_unsolicited_fields():
    for key in EDIT:
        reject(json.dumps({k: v for k, v in EDIT.items() if k != key}).encode())
    for extra in ("draft", "actorId", "label", "audioId", "start", "private-sentinel"):
        reject(wire(**{extra: "private-sentinel"}))
    for kind in ("trim", "trimend", "move ", "delete", "private-sentinel", [], None):
        reject(wire(kind=kind))


def test_requires_a_safe_json_integer_revision():
    for value in (False, True, -1, 2**53, 0.0, 0.5, "7", None, []):
        reject(wire(baseRevision=value))


@pytest.mark.parametrize("field", ["before", "after"])
def test_two_distinct_nonnegative_scalars(field):
    for value in (-0.01, True, False, "1", None, {}, [], math.inf, math.nan):
        reject(wire(**{field: value}))
    reject(wire(kind="trimEnd", **{field: 0}))
    reject(wire(before=1.0, after=1))
    reject(wire(before=0, after=-0.0))


def test_uses_browser_precision_before_comparing_or_returning_values():
    # A large integer token can denote a different integer in Python and JavaScript.
    reject(wire(before=2**53, after=2**53 + 1))
    result = decode(wire(before=-0.0, after=1000000000000000100), "Story-A")
    assert math.copysign(1, result["before"]) == 1
    assert result["after"] == 1000000000000000128
    close = decode(wire(before=1, after=1.0000000000000002), "Story-A")
    assert close["after"] == math.nextafter(1.0, 2.0)


def test_rejects_ambiguous_or_unreadable_documents():
    raw = wire()
    for bad in (
        b"[" + raw + b"]", raw + raw, b"\xff", b" " * 1_048_576 + raw,
        raw.replace(b'"kind":', b'"k\\u0069nd":"private-sentinel","kind":'),
        raw.replace(b'"after": 14', b'"after": 1e999'),
    ):
        reject(bad)
