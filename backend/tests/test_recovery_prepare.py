"""An independently pinned stop is mandatory before any private preparation."""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import shutil

import pyrage
import pytest
from test_backup_media import _wav
from test_reconcile import _files

from app import (
    backup,
    catalog,
    drafts,
    grants,
    invitations,
    lifecycle,
    mix_approvals,
    purge,
    reconcile,
    records,
    restore,
    roles,
    sessions,
    story_documents,
    story_format,
)
from app import recovery_prepare as prep


def _story(db, data, owner, editor):
    for kind, folder in (("audio", "audio"), ("voice", "voices")):
        audio = _wav()
        (data / folder / "tone.wav").write_bytes(audio)
        (data / folder / "tone.json").write_text(
            json.dumps({"id": "tone", "bytes": len(audio), "suffix": ".wav", "name": "Reference"})
        )
        media = records.register_media(db, owner, kind, "tone")
        if kind == "voice":
            db.execute("INSERT INTO voice_grants VALUES ('kept',?,?,?)", (editor, media, owner))
        else:
            db.execute("INSERT INTO project_audio VALUES ('kept',?)", (media,))
    # An unpublished take in a subsequently purged story must disappear from disk.
    (data / "audio" / "obsolete.wav").write_bytes(audio)
    (data / "audio" / "obsolete.json").write_text(
        json.dumps({"id": "obsolete", "bytes": len(audio), "suffix": ".wav", "name": "Old"})
    )
    old_take = records.register_media(db, owner, "audio", "obsolete")
    db.execute("INSERT INTO private_takes VALUES (?, 'deleted')", (old_take,))
    for revision in (1, 2):
        clip = {
            "id": "line",
            "trackId": "track",
            "audioId": "tone",
            "label": "Line",
            "start": 0,
            "offset": 0,
            "duration": 0.5,
            "sourceDuration": 1,
            "gain": revision / 2,
            "fadeIn": 0,
            "fadeOut": 0,
        }
        raw = story_format.encode(
            {
                "schemaVersion": 1,
                "project": {
                    "id": "kept",
                    "name": "Kept",
                    "clips": [clip],
                    "tracks": [{"id": "track", "type": "voice", "name": "Lines"}],
                },
            }
        )
        if revision == 1:
            tag = story_documents._etag(raw, 1)
            db.execute("INSERT INTO story_versions VALUES ('kept',1,?,100)", (raw,))
            db.execute("INSERT INTO version_names VALUES ('kept',1,'Opening',?)", (tag,))
            db.execute(
                "INSERT INTO version_audio SELECT 'kept',1,id FROM media WHERE kind='audio' AND source_id='tone'"
            )
        else:
            db.execute("INSERT INTO story_documents VALUES ('kept',2,?)", (raw,))
    wav = _wav(2)
    db.execute(
        "INSERT INTO approved_mixes VALUES ('kept',?,?,?,?,?)",
        (owner, "a" * 32, tag, hashlib.sha256(wav).hexdigest(), wav),
    )
    db.execute("INSERT INTO drafts VALUES (?,'kept','voice','d',1,'private words','','',NULL)", (editor,))
    db.execute(
        "INSERT INTO draft_requests VALUES (1,?,'kept','voice','d',1,'request',?)", (editor, bytes(32))
    )


@pytest.fixture
def site(tmp_path, monkeypatch):
    base = tmp_path.resolve()
    server, data, drive, dest = [base / name for name in ("server", "data", "drive", "staging")]
    for folder in (server, data, data / "audio", data / "voices", drive, dest):
        folder.mkdir(mode=0o700)
    path = server / "story.db"
    catalog.migrate(path)
    admin, old, current, other, fresh, reset = [secrets.token_urlsafe(28) for _ in range(6)]
    operator = sessions.bootstrap(path, "operator", admin)
    with catalog.connect(path) as db:
        owner = records.create_account(db, "Owner")
        editor = records.create_account(db, "Editor")
        records.create_device(db, editor)
        sessions.enroll(db, owner, "owner", old)
        sessions.enroll(db, editor, "editor", other)
        for key in ("deleted", "kept", "suspended"):
            records.create_project(db, owner, key.capitalize(), project_id=key)
        db.execute("INSERT INTO memberships VALUES ('kept',?,'editor')", (editor,))
        for permission in ("offline", "copy"):
            grants.change(db, owner, "kept", account_id=editor, permission=permission, enabled=True)
        _story(db, data, owner, editor)
        invitation = invitations.issue(db, owner, "listener", project_id="kept", role="listener")
    session, _ = sessions.sign_in(path, "operator", admin)
    key = pyrage.x25519.Identity.generate()
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("DATA_DIR", str(data))
    monkeypatch.setenv("STORY_BACKUP_DIR", str(drive))
    monkeypatch.setenv("STORY_BACKUP_RECIPIENT", str(key.to_public()))
    # Simulate the backup prerequisite only. This does not demonstrate separate storage.
    monkeypatch.setattr(backup, "_separate_storage", lambda *_: True)
    receipt = backup.run("operator", admin, create=True)["lastSuccess"]
    digest, archive = receipt["sha256"], drive / receipt["file"]
    held = dest / "held"
    start = restore.run(archive, held, digest, str(key))["snapshotAt"]
    with catalog.connect(path) as db:
        lifecycle.change(db, owner, "deleted", "trash", 0)
        purge.delete(db, owner, "deleted", 1)
        lifecycle.change(db, owner, "suspended", "trash", 0)
        records.create_project(db, owner, "Later", project_id="later")
        db.execute("INSERT INTO story_versions SELECT project_id,revision,body,200 FROM story_documents")
        db.execute("INSERT INTO version_audio SELECT project_id,2,media_id FROM project_audio")
        db.execute("UPDATE story_documents SET revision=3 WHERE project_id='kept'")
        _, salt, verifier = sessions._credentials("owner", current)
        db.execute("UPDATE credentials SET salt=?, verifier=? WHERE login='owner'", (salt, verifier))
    stale = server / "earlier.db"
    shutil.copyfile(path, stale)
    with catalog.connect(path) as db:
        grants.change(db, owner, "kept", account_id=editor, permission="offline", enabled=False)
        db.execute("DELETE FROM approved_mixes")
        db.execute("DELETE FROM voice_grants")
    monkeypatch.setattr(reconcile, "_now", lambda: start + 60000)
    stop = start + 50000
    options = dict(
        evidence=path,
        sha256=digest,
        snapshot_at=start,
        as_of=stop,
        loss_at=stop,
        login="operator",
        participants=["owner"],
        voices_verified=True,
    )
    target = dest / "new"

    def record(**changes):
        inputs = dict(archive=archive, target=target, identity=str(key), password=admin)
        return prep.record(**(options | inputs | changes))

    proof = record()

    def run(
        *,
        answers=(admin, fresh, fresh, current, reset, reset),
        pin=proof,
        to=target,
        identity=str(key),
        **changes,
    ):
        iterator = iter(answers)
        return prep.run(
            archive, to, identity=identity, approval=pin, read=lambda _: next(iterator), **(options | changes)
        )

    sources = (server, drive, held, data)
    before = [_files(folder) for folder in sources]

    # Pytest may print a fixture's repr on failure. Keep generated credentials out of it.
    class Site:
        pass

    fixture = Site()
    fixture.__dict__.update(
        path=path,
        archive=archive,
        key=key,
        admin=admin,
        current=current,
        old=old,
        fresh=fresh,
        reset=reset,
        other=other,
        operator=operator,
        owner=owner,
        editor=editor,
        session=session,
        invitation=invitation,
        held=held,
        start=start,
        stop=stop,
        proof=proof,
        digest=digest,
        target=target,
        dest=dest,
        run=run,
        record=record,
        stale=stale,
        options=options,
    )
    yield fixture
    assert before == [_files(folder) for folder in sources]
    assert not any(p.name.startswith(".story-") for p in dest.iterdir())


def test_private_preparation_preserves_cutoff_and_removes_prior_access(site, capsys):
    s = site
    result = s.run()
    assert result["snapshotAt"] == s.start and result["lossAt"] == s.stop
    assert result["status"] == "prepared-private" and result["enrolled"] == 2
    assert result["blockedLogins"] == 1
    path = s.target / restore._DB
    assert sessions.current(path, s.session) is None
    with pytest.raises(PermissionError), catalog.connect(path) as db:
        invitations.redeem(db, s.invitation, login="listener", password=secrets.token_urlsafe(28))
    for login, password in (
        ("operator", s.admin),
        ("owner", s.old),
        ("owner", s.current),
        ("editor", s.other),
    ):
        with pytest.raises(PermissionError):
            sessions.sign_in(path, login, password)
    with catalog.connect(path, read_only=True) as db:
        assert dict(db.execute("SELECT id,owner_id FROM projects")) == {"kept": s.owner, "suspended": s.owner}
        assert records.deleted(db, "deleted") and lifecycle.state(db, "suspended")[0] == "trash"
        assert db.execute("SELECT revision FROM story_documents").fetchone()[0] == 2
        assert db.execute("SELECT name FROM version_names").fetchone()[0] == "Opening"
        assert tuple(db.execute("SELECT author_id,text FROM drafts").fetchone()) == (
            s.editor,
            "private words",
        )
        for table in (
            "memberships",
            "voice_grants",
            "editor_grants",
            "approved_mixes",
            "invitations",
            "sessions",
            "devices",
            "media_relays",
            "mix_previews",
        ):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0
    assert (s.target / "data/audio/tone.wav").read_bytes() == _wav()
    assert not (s.target / "data/audio/obsolete.wav").exists()
    assert not (s.target / "data/audio/obsolete.json").exists()
    _, admin = sessions.sign_in(path, "operator", s.fresh)
    _, owner = sessions.sign_in(path, "owner", s.reset)
    assert admin["admin"] and admin["id"] == s.operator and not owner["admin"] and owner["id"] == s.owner
    with pytest.raises(catalog.CatalogError), catalog.connect(s.held / restore._DB):
        pytest.fail("Held review cannot be opened")
    output = (s.target / "preparation.json").read_text() + json.dumps(result) + str(capsys.readouterr())
    for secret in (
        s.admin,
        s.old,
        s.current,
        s.fresh,
        s.reset,
        s.other,
        str(s.key),
        s.session,
        s.owner,
        "private words",
    ):
        assert secret not in output


def test_requires_independent_pin_and_exact_boundary(site):
    s = site
    for args in (
        dict(as_of=s.stop - 1),
        dict(loss_at=s.stop + 68),
        dict(loss_at=float(s.stop)),
        dict(as_of=True),
        dict(as_of=s.stop + 1, loss_at=s.stop + 1),
        dict(as_of=s.start, loss_at=s.start),
        dict(as_of=s.stop + 20000, loss_at=s.stop + 20000),
        dict(snapshot_at=s.start - 1),
        dict(evidence=s.stale),
        dict(pin=""),
        dict(pin="f" * 64),
        dict(login="owner"),
        dict(sha256="a" * 64),
        dict(participants=[]),
        dict(participants=["owner", "Owner"]),
        dict(identity=str(pyrage.x25519.Identity.generate())),
    ):
        with pytest.raises(prep.PrepareError):
            s.run(**args)
        assert not s.target.exists()
    for args in (
        dict(as_of=s.stop - 1),
        dict(loss_at=s.stop + 68),
        dict(loss_at=float(s.stop)),
        dict(as_of=True),
        dict(as_of=s.start, loss_at=s.start),
        dict(as_of=s.stop + 20000, loss_at=s.stop + 20000),
        dict(password=s.other),
        dict(participants=["owner", "unknown"]),
        dict(participants=["owner", "Owner"]),
        dict(participants=["operator"]),
    ):
        with pytest.raises(prep.PrepareError):
            s.record(**args)


def test_record_requires_the_verified_archive_and_private_workspace(site, monkeypatch):
    for changes in (
        dict(sha256="0" * 64),
        dict(snapshot_at=site.start - 1),
        dict(identity=str(pyrage.x25519.Identity.generate())),
        dict(target=site.held / "private" / "nested"),
        dict(target=site.held),
        dict(target=site.archive.parent / "nested"),
    ):
        with pytest.raises(prep.PrepareError):
            site.record(**changes)
    unpack = restore._unpack

    def damaged(archive, sha256, identity, work):
        manifest = unpack(archive, sha256, identity, work)
        (work / "data/audio/tone.wav").write_bytes(b"damaged")
        return manifest

    monkeypatch.setattr(restore, "_unpack", damaged)
    with pytest.raises(prep.PrepareError):
        site.record()
    assert not site.target.exists()


def test_record_rejects_a_participant_enrolled_after_the_backup(site):
    folder = site.dest / "stopped"
    folder.mkdir(mode=0o700)
    later = folder / "final.db"
    shutil.copyfile(site.path, later)
    with catalog.connect(later) as db:
        recent = records.create_account(db, "Recent")
        sessions.enroll(db, recent, "recent", secrets.token_urlsafe(28))

    with pytest.raises(prep.PrepareError):
        site.record(evidence=later, participants=["owner", "recent"])
    assert not site.target.exists()
    # The new account does not invalidate existing participants at this stop.
    proof = site.record(evidence=later)
    assert not site.target.exists()
    assert site.run(evidence=later, pin=proof)["enrolled"] == 2
    with catalog.connect(site.target / restore._DB, read_only=True) as db:
        assert sessions._lookup(db, "recent") is None


def test_record_rejects_a_participant_promoted_after_the_backup(site):
    folder = site.dest / "stopped"
    folder.mkdir(mode=0o700)
    later = folder / "final.db"
    shutil.copyfile(site.path, later)
    with catalog.connect(later) as db:
        db.execute("UPDATE credentials SET admin=1 WHERE login='owner'")
    with pytest.raises(prep.PrepareError):
        site.record(evidence=later)
    assert not site.target.exists()


def test_every_enrollee_must_prove_current_identity_and_rotate(site):
    s = site
    for idx, wrong in ((0, s.other), (3, s.old), (4, s.old), (4, s.current), (1, s.admin), (5, s.other)):
        answers = [s.admin, s.fresh, s.fresh, s.current, s.reset, s.reset]
        answers[idx] = wrong
        if idx in (1, 4):
            answers[idx + 1] = wrong
        with pytest.raises(prep.PrepareError):
            s.run(answers=answers)
        assert not s.target.exists()


def test_refuses_ambiguous_evidence_even_with_new_pin(site):
    s = site
    suspects = s.dest / "suspects"
    suspects.mkdir(mode=0o700)
    for i, sql in enumerate(
        (
            "UPDATE deleted_projects SET deleted_at=9999999999",
            "UPDATE projects SET owner_id=(SELECT id FROM accounts WHERE name='Editor') WHERE id='kept'",
            "UPDATE media SET owner_id=(SELECT id FROM accounts WHERE name='Editor') WHERE kind='voice'",
            "UPDATE credentials SET admin=1 WHERE login='owner'",
        )
    ):
        bad = suspects / f"bad-{i}.db"
        shutil.copyfile(s.path, bad)
        with catalog.connect(bad) as db:
            db.execute(sql)
        with pytest.raises(prep.PrepareError):
            pin = s.record(evidence=bad)
            s.run(pin=pin, evidence=bad)
        assert not s.target.exists()
    bad = suspects / "pending.db"
    shutil.copyfile(s.path, bad)
    (suspects / "pending.db-wal").touch()
    with pytest.raises(prep.PrepareError):
        s.run(evidence=bad)


def test_interruption_before_publication_cannot_expose_catalog(site, monkeypatch):
    s = site

    def fail(*args, **kwargs):
        assert (s.target / "data/audio/tone.wav").is_file()
        assert (s.target / "preparation.json").is_file()
        raise OSError

    with monkeypatch.context() as patch:
        patch.setattr(prep, "_publish", fail)
        with pytest.raises(prep.PrepareError):
            s.run()
    assert s.target.is_dir() and not (s.target / restore._DB).exists()
    with pytest.raises(prep.PrepareError):
        s.run()
    other = s.dest / "second"
    s.run(to=other)
    assert os.stat(other / restore._DB).st_nlink == 1


def test_record_and_private_console_require_no_echo(site, monkeypatch, capsys):
    s = site
    args = [
        "--admin",
        "operator",
        "--participant",
        "owner",
        "--voices-verified",
        "--evidence",
        str(s.path),
        "--sha256",
        s.digest,
        "--snapshot-at",
        str(s.start),
        "--as-of",
        str(s.stop),
        "--loss-at",
        str(s.stop),
        "--archive",
        str(s.archive),
        "--target",
        str(s.target),
    ]
    answers = iter([str(s.key), s.admin])
    monkeypatch.setattr(prep, "getpass", lambda _: next(answers))
    assert prep.main(["record", *args]) == 0
    assert json.loads(capsys.readouterr().out) == {"recordSha256": s.proof}
    assert not s.target.exists()

    def refused(_):
        raise prep.GetPassWarning

    monkeypatch.setattr(prep, "getpass", refused)
    for action in ("record", "prepare"):
        assert prep.main([action, *args]) == 1
        assert not s.target.exists()
        captured = capsys.readouterr()
        assert not captured.out and captured.err.strip() == prep._ERROR
    answers = iter([s.proof, str(s.key), s.admin, s.fresh, s.fresh, s.current, s.reset, s.reset])
    monkeypatch.setattr(prep, "getpass", lambda _: next(answers))
    assert prep.main(["prepare", *args]) == 0
    captured = capsys.readouterr()
    assert json.loads(captured.out)["status"] == "prepared-private" and not captured.err
    assert all(
        value not in captured.out for value in (s.proof, str(s.key), s.admin, s.fresh, s.current, s.reset)
    )


def test_changed_input_or_unconfirmed_voice_stops_preparation(site, monkeypatch):
    s = site
    missing = s.record(voices_verified=False)
    with pytest.raises(prep.PrepareError):
        s.run(pin=missing, voices_verified=False)
    copy = s.dest / "copy"
    copy.mkdir(mode=0o700)
    path = copy / "copy.db"
    shutil.copyfile(s.path, path)
    original = prep._replacement

    def interrupted(*args):
        result = original(*args)
        shutil.copyfile(s.stale, path)
        return result

    monkeypatch.setattr(prep, "_replacement", interrupted)
    with pytest.raises(prep.PrepareError):
        s.run(evidence=path)
    assert not s.target.exists()


def test_interrupted_media_sync_and_late_failure(site, monkeypatch):
    s = site

    def stop(*args):
        raise OSError

    with monkeypatch.context() as patch:
        patch.setattr(backup, "_sync", stop)
        with pytest.raises(prep.PrepareError):
            s.run()
    assert not s.target.exists()
    publish = prep._publish

    def late(*args):
        publish(*args)
        raise OSError

    monkeypatch.setattr(prep, "_publish", late)
    with pytest.raises(prep.PrepareError):
        s.run()
    # The final link is the commit point. A late error can leave only a complete
    # derivative. It must stay offline and a repeat must never overwrite it.
    path = s.target / restore._DB
    assert (s.target / "data/audio/tone.wav").read_bytes() == _wav()
    with pytest.raises(PermissionError):
        sessions.sign_in(path, "operator", s.admin)
    assert sessions.sign_in(path, "operator", s.fresh)[1]["id"] == s.operator
    with pytest.raises(prep.PrepareError):
        s.run()


def test_rejects_substitution_of_the_actual_bytes_read(site, monkeypatch):
    s = site
    copy = restore._copy

    def swap(path, stream):
        digest = copy(path, stream)
        if path == s.path:
            stream.seek(0)
            stream.write(s.stale.read_bytes())
            stream.truncate()
        return digest

    monkeypatch.setattr(restore, "_copy", swap)
    with pytest.raises(prep.PrepareError):
        s.run()
    assert not s.target.exists()


def test_rejects_destination_inside_a_held_copy(site):
    s = site
    target = s.held / "private" / "nested"
    with pytest.raises(prep.PrepareError):
        s.run(to=target)
    assert not target.exists()


def test_reenrollment_alone_grants_no_project_or_private_draft_access(site):
    s = site
    selected = ["owner", "editor"]
    proof = s.record(participants=selected)
    fresh_editor = secrets.token_urlsafe(28)
    s.run(
        pin=proof,
        participants=selected,
        answers=(s.admin, s.fresh, s.fresh, s.current, s.reset, s.reset, s.other, fresh_editor, fresh_editor),
    )
    path = s.target / restore._DB
    assert sessions.sign_in(path, "editor", fresh_editor)[1]["id"] == s.editor
    token, _ = sessions.sign_in(path, "owner", s.reset)
    with catalog.connect(path) as db:
        for actor in (s.operator, s.editor):
            with pytest.raises(PermissionError):
                roles.require(db, actor, "kept", "readTimeline")
        with pytest.raises(PermissionError):
            drafts.command(db, s.editor, "kept", "voice", None)
        assert not drafts.command(db, s.owner, "kept", "voice", None)["drafts"]
        invite = invitations.issue(db, s.owner, "editor", project_id="kept", role="editor")
        invitations.redeem(db, invite, actor_id=s.editor)
        assert drafts.command(db, s.editor, "kept", "voice", None)["drafts"][0]["text"] == "private words"
        assert grants.effective(db, s.editor, "kept") == {
            "approveMix": False,
            "offline": False,
            "copy": False,
            "voices": [],
        }
        grants.change(db, s.owner, "kept", account_id=s.editor, permission="offline", enabled=True)
        assert mix_approvals.published(db, "kept") is None
        tag = db.execute("SELECT version FROM version_names").fetchone()[0]
        wav = _wav(2)
        preview = mix_approvals.preview(db, s.owner, "kept", token, tag, wav)
        mix_approvals.approve(db, s.owner, "kept", token, preview, tag, hashlib.sha256(wav).hexdigest())
    with catalog.connect(path) as db:
        grants.require(db, s.editor, "kept", "offline")
        assert mix_approvals.fetch_audio(db, "kept")[2] == wav
        grants.change(db, s.owner, "kept", account_id=s.editor, permission="offline", enabled=False)
        mix_approvals.withdraw(db, s.owner, "kept", token, mix_approvals.approval_tag(db, "kept"))
    with catalog.connect(path, read_only=True) as db:
        with pytest.raises(PermissionError):
            grants.require(db, s.editor, "kept", "offline")
        assert mix_approvals.published(db, "kept") is None


def test_contradictory_final_timestamps_refuse_a_new_record(site):
    s = site
    folder = s.dest / "stopped"
    folder.mkdir(mode=0o700)
    bad = folder / "future.db"
    for operation in (
        f"UPDATE project_activity SET updated_at={s.stop + 1}",
        f"UPDATE story_versions SET superseded_at={s.stop // 1000 + 1}",
        f"UPDATE generation_jobs SET created_at={(s.stop + 1) / 1000}",
        f"UPDATE generation_jobs SET started_at={(s.stop + 1) / 1000}",
        f"UPDATE generation_jobs SET finished_at={(s.stop + 1) / 1000}",
    ):
        shutil.copyfile(s.path, bad)
        with catalog.connect(bad) as db:
            db.execute(
                "INSERT INTO generation_jobs VALUES ('job','kept',?,?,'voice','speech','stub',?,"
                "'error',1,2,3,NULL,NULL,NULL,NULL,NULL)",
                (s.owner, "e" * 36, bytes(32)),
            )
            assert db.execute(operation).rowcount
        with pytest.raises(prep.PrepareError):
            s.record(evidence=bad)


def test_final_head_cannot_disappear_regress_or_change_at_same_revision(site):
    s = site
    folder = s.dest / "regress"
    folder.mkdir(mode=0o700)
    for i, operation in enumerate(
        (
            "DELETE FROM story_documents",
            "UPDATE story_documents SET revision=1,body=(SELECT body FROM story_versions WHERE revision=1)",
            "UPDATE story_versions SET body=(SELECT body FROM story_versions WHERE revision=1) WHERE revision=2",
            "DELETE FROM story_versions WHERE revision=2",
        )
    ):
        bad = folder / f"regress-{i}.db"
        shutil.copyfile(s.path, bad)
        with catalog.connect(bad) as db:
            if i in (1, 3):
                db.execute("DELETE FROM version_audio WHERE revision=2")
            if i == 1:
                db.execute("DELETE FROM version_audio")
                db.execute("DELETE FROM story_versions WHERE revision=2")
            db.execute(operation)
            if i == 1:
                db.execute("DELETE FROM story_versions WHERE revision=1")
        pin = s.record(evidence=bad)
        with pytest.raises(prep.PrepareError):
            s.run(pin=pin, evidence=bad)
        assert not s.target.exists()


def test_damage_after_rebuild_blocks_publication(site, monkeypatch):
    s = site
    rebuild = reconcile._rebuild

    def damaged(work, stage, cutoff):
        manifest = rebuild(work, stage, cutoff)
        audio = stage / "data/audio/tone.wav"
        audio.write_bytes(audio.read_bytes()[:-1])
        return manifest

    monkeypatch.setattr(reconcile, "_rebuild", damaged)
    with pytest.raises(prep.PrepareError):
        s.run()
    assert not (s.target / restore._DB).exists()


def test_record_and_preparation_use_the_same_normalized_logins(site):
    options = {"login": "Operator", "participants": ["Owner"]}
    proof = site.record(**options)
    assert proof == site.proof
    assert site.run(pin=proof, **options)["enrolled"] == 2


def test_damage_to_the_synced_report_blocks_publication(site, monkeypatch):
    sync = backup._sync

    def damage(folder):
        sync(folder)
        if folder == site.target.parent:
            (site.target / "preparation.json").write_bytes(b"{}")

    monkeypatch.setattr(backup, "_sync", damage)
    with pytest.raises(prep.PrepareError):
        site.run()
    assert not (site.target / restore._DB).exists()
