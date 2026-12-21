"""Expiring the last timeline link must not make a shared recording a new private job."""
from __future__ import annotations

import pytest
from test_place_take import clip
from test_takes import EMPTY
from test_takes import studio as studio

from app import catalog, story_documents, story_format, takes


def _edit(s, clips):
    with catalog.connect(s.path) as db:
        actor = s.people["editor"]
        raw, tag = story_documents.open_story(db, actor, "harbor")
        document = story_format.decode(raw)
        document["project"]["clips"] = clips
        story_documents.save(db, actor, document, "harbor", tag, from_editor=True)


def test_legacy_placement_survives_expiry_and_downgrade(studio):
    s = studio
    catalog.migrate(s.path, 13)
    line = clip("voice")
    _edit(s, [line])
    _edit(s, [])
    catalog.migrate(s.path)
    with catalog.connect(s.path) as db:
        db.execute("UPDATE story_versions SET superseded_at=1")
    _edit(s, [])
    with catalog.connect(s.path) as db:
        assert not db.execute("SELECT 1 FROM version_audio").fetchone()
    for schema in (18, 17, 13, 14, 18):
        catalog.migrate(s.path, schema)
        assert s.get().json() == EMPTY
        s.get("/voice", status=404)
        if schema >= 14:
            with catalog.connect(s.path) as db, pytest.raises(PermissionError):
                takes.placement(db, s.people["editor"], "harbor", "voice")
    # The same author could already reuse this formerly placed recording.
    _edit(s, [line])
    assert s.get().json() == EMPTY


def test_restored_placement_is_not_a_fresh_append(studio):
    s = studio
    with catalog.connect(s.path) as db:
        actor = s.people["editor"]
        _, tag = story_documents.open_story(db, actor, "harbor")
        raw, _, _ = story_documents.place_take(db, actor, "harbor", "voice", [tag])
        line, = story_format.decode(raw)["project"]["clips"]
    _edit(s, [])
    with catalog.connect(s.path) as db:
        db.execute("UPDATE story_versions SET superseded_at=1")
    _edit(s, [line])
    with catalog.connect(s.path) as db:
        assert not db.execute("SELECT 1 FROM version_audio").fetchone()
        assert takes.placed(db, "harbor", line, 1)
        assert not takes.placed(db, "harbor", line, 2)
