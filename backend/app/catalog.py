"""Explicit, reversible SQLite schema for server projects.

The catalog is a separate file. Migrations never inventory media or choose an
owner. Rollback preserves project data and revokes credentials or grants it can no longer enforce.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

_APPLICATION_ID = 0x53544331  # STC1 identifies this sidecar, independent of schema version.
_TABLES = {
    "accounts": """id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        kind TEXT NOT NULL CHECK (kind IN ('full', 'guest'))""",
    "devices": """id TEXT PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id)""",
    "projects": """id TEXT PRIMARY KEY NOT NULL,
        owner_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        title TEXT NOT NULL CHECK (length(trim(title)) > 0)""",
    "media": """id TEXT PRIMARY KEY NOT NULL,
        owner_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        kind TEXT NOT NULL CHECK (kind IN ('audio', 'voice')),
        source_id TEXT NOT NULL CHECK (instr(source_id, char(0)) = 0
            AND length(source_id) BETWEEN 1 AND 64
            AND source_id NOT GLOB '*[^A-Za-z0-9_-]*'),
        UNIQUE (kind, source_id)""",
}
_AUTH = {
    "credentials": """account_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}accounts"(id),
        login TEXT UNIQUE NOT NULL COLLATE NOCASE,
        salt BLOB NOT NULL,
        verifier BLOB NOT NULL,
        admin INTEGER NOT NULL DEFAULT 0 CHECK (admin IN (0, 1))""",
    "sessions": """digest BLOB PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL REFERENCES "{auth}credentials"(account_id),
        expires_at INTEGER NOT NULL""",
}
_SHARING = {
    "memberships": """project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id),
        account_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        role TEXT NOT NULL CHECK (role IN ('editor', 'viewer', 'listener')),
        PRIMARY KEY (project_id, account_id)""",
    "invitations": """digest BLOB PRIMARY KEY NOT NULL,
        issuer_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        login TEXT NOT NULL COLLATE NOCASE,
        project_id TEXT REFERENCES "{prefix}projects"(id),
        role TEXT,
        expires_at INTEGER NOT NULL,
        CHECK ((project_id IS NULL AND role IS NULL) OR
            (project_id IS NOT NULL AND role IS NOT NULL AND role IN ('editor', 'viewer', 'listener')))""",
}
_TRACKS = {
    "track_names": """project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id),
        track_id TEXT NOT NULL CHECK (track_id IN ('track-voice', 'track-sfx', 'track-music')),
        name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80 AND instr(name, char(0)) = 0),
        PRIMARY KEY (project_id, track_id)""",
}
_GRANTS = {
    "editor_grants": """project_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        permission TEXT NOT NULL CHECK (permission IN ('approveMix', 'offline', 'copy')),
        grantor_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        PRIMARY KEY (project_id, account_id, permission),
        FOREIGN KEY (project_id, account_id) REFERENCES "{sharing}memberships"(project_id, account_id)
            ON DELETE CASCADE""",
    "voice_grants": """project_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        voice_id TEXT NOT NULL REFERENCES "{prefix}media"(id) ON DELETE CASCADE,
        grantor_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        PRIMARY KEY (project_id, account_id, voice_id),
        FOREIGN KEY (project_id, account_id) REFERENCES "{sharing}memberships"(project_id, account_id)
            ON DELETE CASCADE""",
}
_MEDIA = {
    "private_takes": """media_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}media"(id),
        project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id)""",
    "project_audio": """project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id),
        media_id TEXT NOT NULL REFERENCES "{prefix}media"(id),
        PRIMARY KEY (project_id, media_id)""",
    "media_relays": """digest BLOB PRIMARY KEY NOT NULL,
        method TEXT NOT NULL, route TEXT NOT NULL, expires_at INTEGER NOT NULL,
        session_digest BLOB REFERENCES "{auth}sessions"(digest) ON DELETE CASCADE,
        project_id TEXT REFERENCES "{prefix}projects"(id),
        CHECK (session_digest IS NOT NULL OR
            (method = 'GET' AND route = '/v1/models' AND project_id IS NULL))""",
}
_IMPORT = {
    "legacy_import": """singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        owner_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        manifest TEXT NOT NULL CHECK (length(manifest) = 64),
        mapping TEXT NOT NULL CHECK (length(mapping) = 64)""",
}
_DOCUMENTS = {
    "story_documents": """project_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}projects"(id),
        revision INTEGER NOT NULL CHECK (revision > 0),
        body BLOB NOT NULL CHECK (typeof(body) = 'blob' AND length(body) BETWEEN 1 AND 1048576)""",
}
_HISTORY = {
    "story_versions": """project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id),
        revision INTEGER NOT NULL CHECK (revision > 0),
        body BLOB NOT NULL CHECK (typeof(body) = 'blob' AND length(body) BETWEEN 1 AND 1048576),
        superseded_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, revision)""",
    "version_audio": """project_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        media_id TEXT NOT NULL REFERENCES "{prefix}media"(id),
        PRIMARY KEY (project_id, revision, media_id),
        FOREIGN KEY (project_id, revision) REFERENCES "{history}story_versions"(project_id, revision)""",
}
# Existing projects have no trustworthy edit time. Leave them undated until their next change.
_ACTIVITY = {
    "project_activity": """project_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}projects"(id),
        updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at >= 0)""",
}
# Never infer a historical fingerprint from whatever happens to be on disk at upgrade.
_RECORDINGS = {
    "recording_hashes": """media_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}media"(id) ON DELETE CASCADE,
        suffix TEXT NOT NULL CHECK (suffix IN ('.wav', '.mp3')),
        sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^a-f0-9]*')""",
}
_DRAFTS = {
    "drafts": """author_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('voice', 'music', 'sfx')),
        id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0),
        text TEXT NOT NULL CHECK (instr(text, char(0)) = 0 AND length(text) <= 10000),
        model TEXT NOT NULL CHECK (instr(model, char(0)) = 0 AND length(model) <= 128),
        voice TEXT NOT NULL CHECK (instr(voice, char(0)) = 0 AND length(voice) <= 128),
        seconds INTEGER CHECK (seconds IS NULL OR (typeof(seconds) = 'integer' AND seconds BETWEEN 1 AND 600)),
        PRIMARY KEY (author_id, project_id, kind, id)""",
    "draft_requests": """sequence INTEGER PRIMARY KEY,
        author_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL,
        id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
        request_id TEXT NOT NULL,
        digest BLOB NOT NULL CHECK (typeof(digest) = 'blob' AND length(digest) = 32),
        UNIQUE (author_id, project_id, kind, request_id),
        UNIQUE (author_id, project_id, kind, id, revision),
        FOREIGN KEY (author_id, project_id, kind, id)
            REFERENCES "{drafts}drafts"(author_id, project_id, kind, id) ON DELETE CASCADE""",
}
# Membership may end while a job runs. Keep both the request and the private
# result tied to its original account and project across role changes.
_GENERATION = {
    "generation_jobs": """id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id),
        account_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        request_id TEXT NOT NULL CHECK (length(request_id) = 36 AND request_id = lower(request_id)),
        service TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('speech', 'music', 'sfx')),
        provider TEXT NOT NULL,
        digest BLOB NOT NULL CHECK (typeof(digest) = 'blob' AND length(digest) = 32),
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'error', 'cancelled')),
        created_at REAL NOT NULL, started_at REAL, finished_at REAL,
        media_id TEXT UNIQUE REFERENCES "{prefix}media"(id),
        audio_id TEXT UNIQUE, duration REAL, sample_rate INTEGER, mime TEXT,
        UNIQUE (project_id, account_id, request_id),
        CHECK ((status IN ('done', 'error', 'cancelled')) = (finished_at IS NOT NULL)),
        CHECK (status = 'error' OR (status IN ('running', 'done')) = (started_at IS NOT NULL)),
        CHECK ((status = 'done' AND media_id IS NOT NULL AND audio_id IS NOT NULL
                AND duration IS NOT NULL AND sample_rate IS NOT NULL AND mime IS NOT NULL)
            OR (status != 'done' AND media_id IS NULL AND audio_id IS NULL
                AND duration IS NULL AND sample_rate IS NULL AND mime IS NULL))""",
}
# Keep the submitted words separate from public job receipts. The stable
# marker survives timeline edits and eventual expiry of automatic history.
_PLACEMENTS = {
    "take_placements": """media_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}media"(id) ON DELETE CASCADE,
        prompt TEXT, clip_id TEXT""",
}
_INTERRUPTIONS = {
    # Keep the existing error status readable while this group is parked.
    "generation_interruptions": """job_id TEXT PRIMARY KEY NOT NULL
        REFERENCES "{generation}generation_jobs"(id) ON DELETE CASCADE""",
}
# Removing a member or expiring an old snapshot must not let a delayed
# retry apply an already committed edit a second time.
_TIMELINE_EDITS = {
    "timeline_edits": """project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id),
        actor_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        edit_id TEXT NOT NULL,
        intent BLOB NOT NULL CHECK (typeof(intent) = 'blob' AND length(intent) BETWEEN 1 AND 1048576),
        parent_etag TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0),
        PRIMARY KEY (project_id, actor_id, edit_id),
        UNIQUE (project_id, revision)""",
}
# Both stages store the actual two-channel PCM16 render. The 600-second
# limit includes one canonical WAV header. Neither depends on source history.
_MIX_AUDIO = """id TEXT UNIQUE NOT NULL CHECK (length(id) = 32 AND id NOT GLOB '*[^a-f0-9]*'),
        version TEXT NOT NULL,
        sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^a-f0-9]*'),
        wav BLOB NOT NULL CHECK (typeof(wav) = 'blob' AND length(wav) BETWEEN 48 AND 105840044
            AND length(wav) % 4 = 0)"""
_MIXES = {
    "mix_previews": """project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        session_digest BLOB NOT NULL REFERENCES "{auth}sessions"(digest) ON DELETE CASCADE,
        """ + _MIX_AUDIO + """,
        baseline_id TEXT,
        PRIMARY KEY (project_id, actor_id)""",
    "approved_mixes": """project_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}projects"(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        """ + _MIX_AUDIO,
}
# A name can be attached to the current document before it moves into history.
_VERSIONS = {
    "version_names": """project_id TEXT NOT NULL REFERENCES "{prefix}projects"(id),
        revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0),
        name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80 AND instr(name, char(0)) = 0),
        version TEXT NOT NULL,
        PRIMARY KEY (project_id, revision)""",
    "retired_versions": """project_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}projects"(id),
        revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0)""",
    "past_placements": """media_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}media"(id) ON DELETE CASCADE,
        first_revision INTEGER NOT NULL CHECK (typeof(first_revision) = 'integer' AND first_revision > 0)""",
}
# An active row after restore is intentional. Never reuse an old version
# when a project returns to the active list.
_LIFECYCLE = {
    "project_lifecycle": """project_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}projects"(id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK (state IN ('active', 'archived', 'trash')),
        version INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version BETWEEN 1 AND 9007199254740991)""",
}
# These markers outlive the deleted project, including during a rollback.
# Keep private recordings scoped without retaining their project or prompt.
_PURGE = {
    "deleted_projects": """project_id TEXT PRIMARY KEY NOT NULL,
        deleted_at INTEGER NOT NULL CHECK (typeof(deleted_at) = 'integer' AND deleted_at >= 0)""",
    "retired_takes": """media_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}media"(id)""",
}
_GROUPS = (
    _TABLES, _AUTH, _SHARING, _TRACKS, _GRANTS, _MEDIA, _IMPORT, _DOCUMENTS, _HISTORY, _ACTIVITY, _RECORDINGS,
    _DRAFTS, _GENERATION, _PLACEMENTS, _INTERRUPTIONS, _TIMELINE_EDITS, _MIXES, _VERSIONS, _LIFECYCLE, _PURGE,
)


class CatalogError(RuntimeError):
    """The selected database cannot safely be opened as a project catalog."""


def _prefix(group: int, version: int) -> str:
    return "" if group <= version else f"_saved_v{group}_"


def installed_table(db: sqlite3.Connection, group: int, table: str) -> str | None:
    """Read parked integrity constraints even during a schema rollback."""
    if table not in _GROUPS[group - 1]:
        raise CatalogError("Unknown catalog table")
    name = _prefix(group, db.execute("PRAGMA user_version").fetchone()[0]) + table
    return name if db.execute("SELECT 1 FROM sqlite_master WHERE name=?", (name,)).fetchone() else None


def history_prefix(db: sqlite3.Connection) -> str | None:
    """Parked versions still protect their recordings. Older installations may have none."""
    prefix = _prefix(9, db.execute("PRAGMA user_version").fetchone()[0])
    if db.execute("SELECT 1 FROM sqlite_master WHERE name=?", (prefix + "story_versions",)).fetchone():
        return prefix
    return None


def _schema(version: int, installed: int) -> dict[str, str]:
    # SQLite rewrites quoted foreign keys on rename. Include parked groups
    # and their references in the same exact schema check as live tables.
    tables = {}
    for i, group in enumerate(_GROUPS[:installed], 1):
        for name, definition in group.items():
            table = _prefix(i, version) + name
            columns = definition.format(
                prefix=_prefix(1, version), auth=_prefix(2, version), sharing=_prefix(3, version),
                history=_prefix(9, version), drafts=_prefix(12, version),
                generation=_prefix(13, version),
            )
            tables[table] = f'CREATE TABLE "{table}" ({columns})'
    if version >= 18:
        # superseded_at follows the BLOB. Scan the deadline without reading large overflow pages.
        tables["story_expiry"] = "CREATE INDEX story_expiry ON story_versions(project_id, superseded_at, revision)"
    return tables


def _state(db: sqlite3.Connection) -> tuple[int, int]:
    """Return the active version and the highest installed (possibly parked) group."""
    app = db.execute("PRAGMA application_id").fetchone()[0]
    version = db.execute("PRAGMA user_version").fetchone()[0]
    objects = dict(db.execute("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL"))
    if not app and not version and not objects:
        return 0, 0
    if app != _APPLICATION_ID or not 0 <= version <= len(_GROUPS):
        raise CatalogError("Unrecognized catalog or unsupported version")
    installed = version
    for i, group in enumerate(_GROUPS, 1):
        if i > version and _prefix(i, version) + next(iter(group)) in objects:
            installed = i
    if not installed or objects != _schema(version, installed):
        raise CatalogError("Catalog schema mismatch")
    return version, installed


def _rename(db: sqlite3.Connection, tables: dict[str, str], old: str, new: str) -> None:
    for name in tables:
        db.execute(f'ALTER TABLE "{old}{name}" RENAME TO "{new}{name}"')


def migrate(path: Path, target: int = len(_GROUPS)) -> None:
    """Install or park the catalog, including saved stories and their recording references."""
    if type(target) is not int or not 0 <= target <= len(_GROUPS):
        raise ValueError("Unsupported catalog version")
    if target == 0 and not Path(path).exists():
        return
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys = ON")
        # DDL does not start a transaction implicitly. Take the write lock
        # before checking the version so two installers cannot race.
        db.execute("BEGIN IMMEDIATE")
        current, installed = _state(db)
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise CatalogError("Catalog contains an unknown owner")
        if current == target:
            return
        if not installed:
            db.execute(f"PRAGMA application_id = {_APPLICATION_ID}")
        for i in range(current, target, -1):
            if i == 18:
                db.execute("DROP INDEX story_expiry")
            # An older server cannot preserve the authority behind a pending
            # choice. Keep the already approved performance through rollback.
            if i == 17:
                db.execute("DELETE FROM mix_previews")
            if i == 6:
                db.execute("DELETE FROM media_relays")
            # Older versions can change a role without invalidating its grants.
            # Reapplying the schema must never revive that earlier consent.
            if i == 5:
                db.execute("DELETE FROM editor_grants")
                db.execute("DELETE FROM voice_grants")
            # Bearer credentials must never spring back to life on upgrade.
            if i == 3:
                db.execute("DELETE FROM invitations")
            if i == 2:
                db.execute("DELETE FROM sessions")
            _rename(db, _GROUPS[i - 1], "", _prefix(i, target))
        for i in range(current + 1, target + 1):
            group = _GROUPS[i - 1]
            if i <= installed:
                _rename(db, group, _prefix(i, current), "")
            else:
                schema = _schema(i, i)
                for name in group:
                    db.execute(schema[name])
            if i == 18:
                db.execute(_schema(i, i)["story_expiry"])
        db.execute(f"PRAGMA user_version = {target}")
        if _state(db) != (target, max(installed, target)) or db.execute("PRAGMA foreign_key_check").fetchone():
            raise CatalogError("Incomplete catalog migration")


@contextmanager
def connect(path: Path, *, read_only: bool = False) -> Iterator[sqlite3.Connection]:
    """Open only an active catalog. Commit together or roll back on error."""
    uri = Path(path).resolve().as_uri() + ("?mode=ro" if read_only else "?mode=rw")
    with closing(sqlite3.connect(uri, uri=True)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        # Reserve the writer before reading the schema. Two deferred readers
        # cannot both upgrade their locks when the same import is retried.
        # A live reader needs a consistent snapshot, never a writer reservation.
        db.execute("BEGIN" if read_only else "BEGIN IMMEDIATE")
        if not _state(db)[0]:
            raise CatalogError("Project catalog is inactive")
        yield db
