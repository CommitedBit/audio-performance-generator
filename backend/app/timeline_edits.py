"""Decode one timeline gesture without applying it to a saved story."""
from __future__ import annotations

import re

from . import records, story_format

_FIELDS = {"editId", "projectId", "clipId", "baseRevision", "kind", "before", "after"}
_UUID4 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_KINDS = ("move", "trimStart", "trimEnd", "gain", "fadeIn", "fadeOut")


def _require(ok: bool) -> None:
    if not ok:
        raise ValueError("invalid timeline edit")


def decode(raw: bytes, project_id: str) -> dict:
    """Move uses timeline start, trimStart uses source offset and trimEnd uses duration."""
    edit = story_format.loads(raw)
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
        _require(type(value) in (int, float) and value >= 0)
        _require(edit["kind"] != "trimEnd" or value > 0)
        edit[key] = float(value) if value else 0.0
    _require(edit["before"] != edit["after"])
    return edit
