"""Validate one timeline gesture and apply only its intended change."""
from __future__ import annotations

import math
import re

from . import records, story_format

_FIELDS = {"editId", "projectId", "clipId", "baseRevision", "kind", "before", "after"}
_UUID4 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
TIMING = ("move", "trimStart", "trimEnd", "timing")
SETTINGS = ("gain", "fadeIn", "fadeOut")
_KINDS = (*TIMING, *SETTINGS)
_PLACEMENT = ("start", "offset", "duration")


def _require(ok: bool) -> None:
    if not ok:
        raise ValueError("invalid timeline edit")


def _number(value: object) -> float:
    _require(type(value) in (int, float) and value >= 0 and math.isfinite(value))
    return float(value) if value else 0.0


def placement(clip: dict) -> dict[str, float]:
    return {field: _number(clip[field]) for field in _PLACEMENT}


def decode(raw: bytes, project_id: str) -> dict:
    """Move uses timeline start, trimStart uses source offset and trimEnd uses duration."""
    return validate(story_format.loads(raw), project_id)


def validate(edit: dict, project_id: str) -> dict:
    """The gateway already parsed the bounded body with story_format.loads."""
    _require(edit.keys() == _FIELDS)
    _require(isinstance(edit["editId"], str) and _UUID4.fullmatch(edit["editId"]) is not None)
    _require(records.valid_project_id(edit["projectId"]) and edit["projectId"] == project_id)
    _require(records.valid_project_id(edit["clipId"]))
    revision = edit["baseRevision"]
    _require(type(revision) is int and 0 <= revision < 2**53)
    _require(edit["kind"] in _KINDS)

    # loads rejects nonfinite values. Match the browser's binary64 precision
    # before comparing, so distinct integer tokens cannot disguise a no-op.
    for key in ("before", "after"):
        value = edit[key]
        if edit["kind"] == "timing":
            _require(type(value) is dict and value.keys() == set(_PLACEMENT))
            point = placement(value)
            _require(point["duration"] > 0 and math.isfinite(max(point["start"], point["offset"]) + point["duration"]))
            edit[key] = point
        else:
            edit[key] = _number(value)
            _require(edit["kind"] != "trimEnd" or edit[key] > 0)
    _require(edit["before"] != edit["after"])
    return edit


def apply(clip: dict, edit: dict) -> bool:
    """Return False if the gesture no longer starts at the recorded value."""
    kind = edit["kind"]
    after = edit["after"]
    duration = float(clip["duration"])
    minimum = min(0.1, duration)
    if kind == "timing":
        if placement(clip) != edit["before"]:
            return False
        # Stale comparisons are never saved, so check source bounds here
        # as well, with the story format's tolerance at the right edge.
        source = float(clip["sourceDuration"])
        _require(after["duration"] >= minimum and after["offset"] < source)
        _require(after["offset"] + after["duration"] - source <= 1e-9)
        clip.update(after)
        return True
    field = {"move": "start", "trimStart": "offset", "trimEnd": "duration"}.get(kind, kind)
    if float(clip[field]) != edit["before"]:
        return False
    if kind == "trimStart":
        # The offset is the single source of truth for a left handle.
        # Reconstruct both coupled values from it, including at the floor.
        offset, start = float(clip["offset"]), float(clip["start"])
        _require(offset - min(start, offset) <= after <= offset + (duration - minimum))
        delta = after - offset
        clip["start"] = max(0.0, start + delta)
        clip["duration"] = max(minimum, duration - delta)
    elif kind == "trimEnd":
        # Match the handle even when the remaining source length rounds
        # below the minimum. The story validator still checks the end.
        remaining = float(clip["sourceDuration"]) - float(clip["offset"])
        _require(minimum <= after <= max(minimum, remaining))
    clip[field] = after
    return True


def independent(left: dict, right: dict) -> bool:
    """The level and fades do not change the placement of either handle."""
    if left["clipId"] != right["clipId"]:
        return True
    a, b = left["kind"], right["kind"]
    if a not in TIMING or b not in TIMING:
        return a != b
    return {a, b} == {"move", "trimEnd"}
