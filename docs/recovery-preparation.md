# Preparing a separate private recovery

**Offline, planned stops only.** This is a separate owner procedure for a
v20 catalog. It never starts services or changes a held restore. A
successful output contains an application-readable database. Keep it
disconnected, with no automatic service discovery, shared folders or
clients. Keep the original system, archive and review copies unchanged. The
command never starts a backup or enables client access.

If the final state is unknown, stop here. Use only the isolated review
procedures in `app.restore` and `app.reconcile`. A restricted report, a
recent backup, a checksum computed after loss or a matching pair of
timestamps cannot demonstrate continuity through the final write.

## Before recording the stop

1. Obtain installation-owner approval. Identify the exact encrypted backup,
   separately retained SHA-256, recovery identity in independent custody and
   actual manifest `snapshotAt` in UTC milliseconds. If necessary verify the
   cutoff using a disconnected held restore. Inspect the specific archived
   voice samples and independently confirm that each may still be retained
   and used. With unresolved consent, do not proceed.
2. Disconnect clients and stop **all** writers, including workers. Preserve
   the source with all journals. Have the owner independently establish the
   last accepted write boundary and the loss boundary. Both must be the same
   verified instant, strictly later than the snapshot. Never round away an
   uncovered interval. Preserve evidence of the stop. If another write
   occurs, the record is invalid.
3. Obtain a consistent standalone copy of that final catalog from the
   stopped installation. The evidence must be a direct absolute file, single
   link, rollback-journal format with no WAL, shared memory or journal
   sidecars. Never discard journals to meet this condition. Keep the final
   copy encrypted at rest and independently retrievable. Treat it as private
   account and project data.
4. Agree on the participating logins in order. **Every participant,
   including the original full administrator, must be enrolled in both the
   backup and the final catalog** with the same account ID, login, account
   kind and administrator status. Passwords may have changed. A login added
   after the backup cannot participate. Resolve any mismatch with the owner
   at the witnessed stop, before retaining a record. Have all participants
   available for local console re-enrollment. Omitted archived logins will
   be blocked. There is no late enrollment path in this command. Never
   reapply an old snapshot over new work.
5. On a trusted disconnected recovery host, choose an absent absolute
   destination in a dedicated owner-only directory (mode 0700) on private
   encrypted storage, separate from the evidence, archive, service and review
   trees. Allow space for multiple plaintext copies. Prevent concurrent
   access. Keep the recovery identity off the original server.

## Record and independently retain the approval

Use the trusted offline console in `backend/` with the [backup
extra](../README.md#manual-administrator-backup) installed. The following
shell variables stand for reviewed paths, logins, hashes and UTC millisecond
bounds. Enter secrets only at the non-echoing prompts. Login names are
visible to the local process list. Omit `--voices-verified` when the archive
contains no voices. Repeat `--participant` once for each additional approved
login.

```bash
python -m app.recovery_prepare record \
  --archive "$ENCRYPTED_ARCHIVE" --target "$NEW_PRIVATE_DIRECTORY" \
  --evidence "$FINAL_DB" --sha256 "$ARCHIVE_SHA" --snapshot-at "$SNAPSHOT_MS" \
  --as-of "$VERIFIED_MS" --loss-at "$LOSS_MS" --admin "$ADMIN_LOGIN" \
  --participant "$OWNER_LOGIN" --voices-verified
```

Enter the backup age identity and the current administrator password. The
command checks the encrypted digest, decrypts and verifies the inventory
and cutoff in temporary storage beside the target, authenticates the
administrator against the final catalog and checks the roster against both
catalogs. It leaves the target absent. Failure produces no fingerprint.
These checks cannot guarantee that later preparation will succeed.

Give the owner the exact reviewed parameters and resulting `recordSha256`
for independent protected custody at the stop, separate from the evidence
files. The fingerprint binds the exact final catalog bytes, encrypted
archive digest, snapshot and both boundaries, administrator ID, ordered
participant IDs and consent
declaration. v20 has no separate installation UUID. Independently verify the
installation, actual provenance, identity of the operator and absence of
later writes. Anyone with these inputs can reproduce the fingerprint. It
does not authenticate an owner or certify a stop. Never generate a
replacement record from a surviving file after loss.

## Prepare once in isolation

Use only verified copies and the same isolation and destination requirements
as for recording. Use a local filesystem supporting directory synchronization
and hard links. Verify the prior owner record independently, including the
exact authorized set of participants and ongoing sample consent.

```bash
python -m app.recovery_prepare prepare \
  --evidence "$FINAL_DB" --sha256 "$ARCHIVE_SHA" --snapshot-at "$SNAPSHOT_MS" \
  --as-of "$VERIFIED_MS" --loss-at "$LOSS_MS" --admin "$ADMIN_LOGIN" \
  --participant "$OWNER_LOGIN" --voices-verified \
  --archive "$ENCRYPTED_ARCHIVE" --target "$NEW_PRIVATE_DIRECTORY"
```

Enter the independently retained fingerprint and age identity. Each
participant, administrator first, must personally prove their current
password and enter a fresh password twice. The command refuses the password
from the backup and the current password for that login. No passwords or
reset tokens are written to the report. The only new credential material
stored in the prepared catalog is salted verification data.

The data cutoff remains the archive snapshot. Later stories and edits are
absent. Later permanent deletions and Trash restrictions apply. All sharing,
Editor grants, voice grants, Listener approvals, device registrations,
invitations, sessions, relays and previews are cleared. Author IDs and
surviving private draft scopes remain intact. A returning Editor still needs
a new project grant before accessing a project. Previously downloaded data
cannot be recalled.

## Failure, verification and rollback

An interruption during either step can leave private plaintext temporary
files including original credentials' verifiers. Quarantine any such files.
During preparation the command syncs and rechecks the media, catalog and
`preparation.json`, then creates the final `private/catalog.sqlite3` link
without overwriting an existing file. A receipt alone never indicates
success. An interruption can leave a partial destination or a complete
destination after the final link.

Quarantine the entire staging directory after any error. Never start from it
or retry in place. Preserve the originals and investigate before retrying in
a fresh private directory. Use owner-approved secure disposal for abandoned
copies.

Even after success, keep the new tree offline. Independently cold-test a
disposable copy with matched catalog and media, a new origin and clean
clients. Verify old access denial, project visibility, history, author
drafts and playback. Exercise new invitations, grants, approvals and
subsequent withdrawal across restarts. Keep previously connected clients
offline for owner review. Independent storage survival, key custody,
provider readiness and owner authorization remain external gates. There is
no cutover or rollback automation here. Before any cutover, abandoning this
preparation leaves the prior systems unchanged. After any new writes,
reverting to an old copy risks undoing revocations and deletions. Stop
writers and require a fresh verified final boundary.
