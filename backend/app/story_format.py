"""Strict version-one story documents. Access to each recording is checked separately."""
from __future__ import annotations

import json
import math
import re

MAX_BYTES = 1_048_576
_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
_NUMBERS = ("start", "offset", "duration", "sourceDuration", "gain", "fadeIn", "fadeOut")
_CLIP = {"id", "trackId", "audioId", "label", *_NUMBERS}


def _require(ok: bool) -> None:
    # Unrecognized fields can contain private data, including in the key itself.
    if not ok:
        raise ValueError("invalid story document")


def _object(pairs: list[tuple[str, object]]) -> dict:
    obj = dict(pairs)
    _require(len(obj) == len(pairs))
    return obj


def _integer(raw: str) -> int:
    # Bound conversion even on Python versions without an integer digit limit.
    _require(math.isfinite(float(raw)))
    return int(raw)


def _canonical(document: dict) -> bytes:
    try:
        text = json.dumps(document, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
        raw = text.encode("utf-8")
    except (ValueError, RecursionError):
        raise ValueError("invalid story document") from None
    _require(len(raw) <= MAX_BYTES)
    return raw


def loads(raw: bytes) -> dict:
    """Parse a bounded JSON object, including the gateway's separate title-only request."""
    _require(type(raw) is bytes and len(raw) <= MAX_BYTES)
    try:
        obj = json.loads(raw.decode("utf-8"), object_pairs_hook=_object, parse_int=_integer)
    except (ValueError, RecursionError):
        raise ValueError("invalid story document") from None
    _require(type(obj) is dict)
    # Also reject nonfinite numbers, unpaired surrogates and numeric spellings
    # that expand beyond the byte limit when written back to storage.
    _canonical(obj)
    return obj


def _shape(obj: object, fields: set[str]) -> None:
    _require(type(obj) is dict and obj.keys() == fields)


def _identifier(value: str) -> None:
    _require(type(value) is str and _ID.fullmatch(value) is not None)


def _text(value: str, limit: int | None = None) -> None:
    _require(type(value) is str and "\0" not in value)
    if limit is not None:
        _require(bool(value.strip()) and len(value) <= limit)


def _finite(value: object) -> bool:
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


def _check(document: dict) -> None:
    _shape(document, {"schemaVersion", "project"})
    _require(type(document["schemaVersion"]) is int and document["schemaVersion"] == 1)
    project = document["project"]
    _shape(project, {"id", "name", "tracks", "clips"})
    _identifier(project["id"])
    _text(project["name"], 160)
    _require(type(project["tracks"]) is list and bool(project["tracks"]))
    _require(type(project["clips"]) is list)

    tracks: set[str] = set()
    for track in project["tracks"]:
        _shape(track, {"id", "name", "type"})
        _identifier(track["id"])
        _require(track["id"] not in tracks)
        tracks.add(track["id"])
        _require(track["type"] in ("voice", "music", "sfx"))
        _text(track["name"], 80)

    clips: set[str] = set()
    lengths: dict[str, float] = {}
    for clip in project["clips"]:
        _shape(clip, _CLIP)
        for field in ("id", "trackId", "audioId"):
            _identifier(clip[field])
        _require(clip["id"] not in clips and clip["trackId"] in tracks)
        clips.add(clip["id"])
        _text(clip["label"])
        for field in _NUMBERS:
            _require(_finite(clip[field]) and clip[field] >= 0)
        duration, offset, length = clip["duration"], clip["offset"], clip["sourceDuration"]
        _require(duration > 0 and offset < length)
        # Successive trims accumulate rounding error. Preserve the exact stored
        # values while allowing one nanosecond at the right edge of the source.
        end = offset + duration
        _require(_finite(end) and end - length <= 1e-9)
        _require(_finite(clip["start"] + duration))
        _require(_finite(clip["fadeIn"] + clip["fadeOut"]))
        _require(lengths.setdefault(clip["audioId"], length) == length)


def decode(raw: bytes) -> dict:
    document = loads(raw)
    _check(document)
    return document


def encode(document: dict) -> bytes:
    _check(document)
    return _canonical(document)


def validate(document: dict) -> None:
    # The UTF-8 representation must also fit, including escaping and punctuation.
    encode(document)
