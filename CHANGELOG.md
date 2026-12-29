# Changelog

All notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) — while below 1.0, a minor bump
marks new features or changed behaviour and a patch bump marks fixes. How to
cut a release: [docs/git-workflow.md](docs/git-workflow.md#releases).

## [Unreleased]

### Added
- Run Story Theater on Apple Silicon with a private account library, saved
  projects, drafts, sharing and Listener mixes. Use the Mac window or serve
  the same app on loopback HTTPS with your own certificate. A separate
  account-free studio remains available for quick takes.
- Generate original instrumentals with ACE-Step Turbo, built-in English
  speech with Chatterbox, and effects with MOSS. Local isolated workers
  release the GPU after each job. The editor checks native limits and hides
  unsupported voice cloning. The Mac profile has no cloud fallback.
- Protect native takes from overload before WAV encoding. Over-range float
  samples receive one gain adjustment, and invalid samples fail the job.
- After a witnessed shutdown, administrators can prepare a separate
  offline recovery copy. Accounts need fresh passwords and sharing
  starts disabled. The original restore remains isolated.
- Check every participant against the verified backup and the final
  catalog before recording a stop. The record command now requires
  `--archive`, `--target` and the recovery identity.
- Administrators can reapply later deletions, revoked access and withdrawn
  mixes to a separate recovery copy. Old clients stay blocked and the
  report shows how much work could be missing.
- Administrators can restore an encrypted backup into a fresh private
  directory for isolated review. Incomplete or inconsistent snapshots
  fail verification. Restored access stays suspended.
- Administrators can manually create an encrypted backup on separate
  storage and check the last attempt and last successful copy. Backups
  capture one catalog revision and its files while editing continues.
- Owners can permanently delete a project from Trash after confirming
  its name. Independent copies keep playing. Late generation results
  and reconnecting devices cannot bring the project back.
- Owners can archive a project while sharing continues, move it to
  recoverable Trash to suspend access, and restore it to Owned. Trash
  keeps recordings, named versions, private drafts and approved playback.
  Voice sample owners can still withdraw their consent during suspension.
- Owners can restore a past performance as a new online edit. The
  intervening work stays in history. Existing permissions, private
  drafts and the approved Listener mix stay unchanged.
- Owners can name and play saved versions in the online editor. Automatic
  versions expire 30 days after replacement. Named performances remain
  available until the Owner removes their names. Expiry keeps recordings
  used by other versions or copies and never changes the Listener mix.
- Owners and individually authorized Editors can withdraw a Listener mix
  even during a replacement preview. A failed replacement keeps the old
  recording available. A stale tab cannot withdraw a newer approval.
- Listeners can play the approved mix online from Shared projects.
  The player checks the audio and current access. Private previews,
  separate recordings and later edits stay out of playback.
- Owners and individually authorized Editors can preview a saved
  version and approve the exact audio for Listeners. The editor shows
  which version is approved even as the timeline changes. Requires
  catalog version seventeen.
- Owners and individually authorized Editors can request a private
  stereo WAV of a saved revision from the gateway. Edits made during
  rendering stay out of that mix. A missing source stops the entire
  request and identifies the recording to repair.
- Editors can finish syncing changes online after losing offline access.
  A downgrade holds edits and private drafts on the device. A delayed
  Projects response in another tab can no longer reopen a withdrawn
  download after signing out and back in.
- Projects lets you compare offline and saved positions when two people
  move the same clip. Reopen the comparison later or retry a saved
  decision after a lost reply. Other queued edits keep their original IDs.
  A fresh read also checks recordings if WebKit briefly reports a missing
  file just after sync.
- Reopening Projects online syncs compatible offline timeline edits and
  private drafts separately. A live move and an offline end trim can
  both survive. Refresh retries unconfirmed changes with the same IDs.
- Editors, including guests, see the end of their seven days of offline
  access and a warning in the final 24 hours. Projects renews permission
  for verified downloads without replacing saved edits or private drafts.
- Offline projects remember moves, trims, gain, fades and private draft
  text in this browser after a restart. Wait for **Saved on this device**
  before closing. Reconnect in the same browser to sync.
- Owners and individually authorized Editors, including guests, can
  download a saved project, full recordings and their own drafts to
  this browser. Projects checks the stored files before showing a
  verified download and offers a retry after an incomplete transfer.
  Use **Open offline** to play a verified story after restarting the
  browser without a connection. Missing recordings are identified
  before playback. Reconnect and retry the download to restore them.
- On servers with accounts, the packaged editor can reopen to an empty
  timeline without a connection. Projects shows when setup succeeds and
  lets you retry.
- When Editors add takes together, both appear in commit order at the
  end of each track. Existing overlaps stay where the Editors put them.
- Editors can trim opposite ends of a line together when both cuts fit.
  If the handles cross, two cuts disagree on the same edge, or a move
  overlaps a left trim, compare both timings before choosing one.
- When two Editors move one clip to different positions, the Editor
  whose move arrives second can keep the saved start or use their own.
  The choice preserves independent changes such as a gain adjustment.
- Two Editors can move a clip and shorten its end at the same time.
  Both changes survive in either order. Independent edits on separate
  clips can also save together, including clips on the same track.
- Owners and Editors can see who else has the timeline open and preview
  a move or trim as it happens. Escape cancels a drag. A closed tab's
  preview expires without changing the saved clip.
- Owners, Editors and Viewers now see committed timeline changes while
  a saved project is open. A dropped connection resumes from the last
  confirmed version. Private drafts stay with their authors.
- Saved projects on catalog 16 commit each move, trim, gain or fade once.
  Retry can recover a lost confirmation across a server restart without
  applying the change twice. A trim at the minimum length no longer
  creates a spurious shorter edit through rounding.
- The saved project editor tracks moves, trims, gain and fades separately
  while a save is pending. Retrying a save preserves each edit's identity.
  Concurrent changes still require review.
- Owners and Editors can choose approved voices for private dialogue.
  Local Chatterbox checks the specific reference before synthesis, even
  after a queue wait. Revoking approval leaves previous recordings playable.
  Cloned voices no longer carry over to the next built-in line.
- Owners and Editors can add their own completed take to its original
  timeline once, even after a lost response or simultaneous clicks on
  two devices. The clip shares the recording and original prompt. Track
  names sit above the clips in saved projects. Requires catalog 14.
- Owners and Editors can return to their own completed takes on another
  device. Open the original project to preview a recording without changing
  the timeline or the current draft.
- Owners and Editors can generate a private take from a saved draft.
  Leaving the editor keeps accepted work running. Use Cancel generation
  to stop a queued take. Running work reports that it cannot be stopped.
  The personal editor also separates leaving from explicit cancellation.
- Project speech, music and effects requests now keep private job history
  across restarts. Clients can supply a request UUID to retry a lost
  response without generating the same take twice.
- Owners and individually authorized full-account Editors can make a
  private project copy. It keeps the saved timeline and full recordings
  after access to the original ends. Sharing and drafts stay behind.
- Owners and Editors can resume private dialogue, music and sound effect
  drafts on another device. Concurrent edits keep both versions. Retry
  preserves newer typing and reopening a draft starts no generation.
- Owners and Editors can adjust clip gain and fades. The editor saves
  completed moves, trims and level changes automatically. Failed saves
  stay visible. Retry checks for a lost reply before writing again.
  Cancelled drags leave the timeline unchanged.
- Signed-in users can find owned, shared and downloaded stories in
  Projects, search and sort them, and open the current timeline. Full
  accounts can create private stories. Owners can rename them. Viewers
  have playback controls only. The download installer is pending.
- The account gateway keeps earlier story revisions and their recording
  references on every full save and saved track rename. Removing a clip
  ends access through that timeline when its last use ends. Other stories
  and earlier revisions keep the recording. Upgrade the catalog to nine
  before editing saved stories.
- The account gateway can create, reopen and update a complete story.
  Track order, trims, gain and fades survive restart. Saves verify recording
  access and duration and reject stale revisions.
- An offline import command previews a private copy of legacy recordings
  and voice samples and registers it to one full account. Reviewing and
  applying the same inventory twice preserves the original IDs and
  creates no shares or duplicate entries.
- In account mode the gateway and model services restrict recordings,
  voice libraries, job lists and cancellation to the signed-in account
  and current project permissions. The editor uses the session instead
  of asking for a service key. All services require catalog v6.
- Project Owners can grant each Editor mix approval, offline access and,
  for full accounts, independent copying. Sample owners can approve a
  cloned voice for one Editor and story. Each permission can be revoked
  separately. Removing or demoting an Editor ends all grants on that story.
- Project Owners can change roles and remove members. Owners and Editors
  can rename shared tracks, Viewers can read them and Listeners only see
  the approved mix status. Removing access also cancels older invitations
  for the same login and story.
- Administrators can invite full accounts. Full accounts can create private
  project records and invite guests to individual stories. Each invitation
  works once, and existing accounts can join multiple projects.
- Optional gateway accounts with installer-only first administrator setup,
  sign-in, account switching, sign-out and expiring browser sessions.
  Account changes close unsaved timelines and prompts across the browser's
  open tabs. Late generation results cannot repopulate a closed timeline.
- An opt-in SQLite catalog gives accounts, devices, projects and media
  stable IDs. Rolling back the schema preserves its records and leaves
  existing audio and voice files untouched.

### Fixed
- Overlapping clips now share one gain adjustment if their combined samples
  exceed the playback or WAV range. Quieter mixes keep their levels. Existing
  approvals, source recordings and saved clip settings stay unchanged.
- Backend CI now checks for an MP3 encoder before testing so the five
  synthetic MP3 cases run on the hosted runner.
- Generation now rejects incomplete WAVs, silent or undecodable MP3s and
  MP3s with missing declared frames before saving a take or marking it ready.
- Refreshing Projects cancels older download checks in the same tab.
  An earlier Editor grant can no longer put a withdrawn story back in
  the offline list.
- Manual backup receipts show the snapshot time. Creation briefly
  reserves the SQLite writer to keep the timestamp consistent with
  the captured catalog. A clock reversal during
  publication preserves the previous successful receipt.
- Projects can restore missing recordings while keeping unsynced edits
  and private drafts. New edits retain a copy of the original project
  details so they can sync even if the browser loses the download.
  Refresh after a lost reply to confirm the same changes once.
- Playing overlapping clips now counts each source ending once and
  applies its starting gain before the first sample. This prevents
  early stops in Chromium and a loud sample at a muted or faded trim.
- A role change now stops playback and hides the open story even during
  a drag or a stalled save. The server checks access again before
  returning verified project recordings and delayed private job results.
  Downloaded also checks the current role and offline grant on refresh.
- Release idle live connections sooner so a WebKit reload can finish
  saving and reopening the story. Allow final activity updates to finish
  during navigation, and reject incomplete updates without a server error.
- Retry save can catch up after other Editors change the story while
  a reply is missing. A repeated live snapshot leaves playback alone.
- A second queued edit now checks changes made in another tab on the
  same account, even when that tab restored the earlier value.
- Reopen the same project and browser profile to recover pending
  timeline edits. Verified renames keep the new title. A device save
  warning appears if the latest change could not be stored locally.
- Pause retries while discarding pending changes. A failed discard
  leaves the changes available to retry.
- Resolve competing gains, fades, moves and trims online or when
  syncing offline work.
  Preserve independent edits and matching choices across retries,
  including a lost reply after a move or trim.
- Combine compatible trims after queued moves, even when a save
  finishes between gestures. Duration choices show which move
  is still waiting to save.
- Remember the chosen position when a later offline trim needs
  review, so the remaining edits can sync after a restart.
- Renew authorized downloads after syncing and keep interrupted
  downloads incomplete until they include the last confirmed revision.
- Private generation shows how many of your earlier requests are still
  queued and updates when they start or are cancelled. A worker keeps
  its generation slot until its provider thread exits.
- After a private take finishes, the editor checks for a newer draft
  from another device before the next take. Overlapping manual and
  automatic checks keep the newest revision of the selected draft
  and preserve local typing and duration edits still in progress.
- Keep the editor open if you change the duration while another
  project is opening.
- After a model service restarts, project jobs that lost their worker
  now report an interruption. Completed private recordings remain
  available. A restart never resubmits the request. Requires catalog 15.
- A saved story keeps its clip positions when a recording is missing or
  damaged. Play identifies the affected clips and waits for a complete
  set of recordings. Restore the original file and press Play again.
- Gateways mounted under an ASGI prefix now handle invitations, projects
  and voice permissions after sign-in. Mounted gateway and model service
  health probes work when a service key is configured.
- Switching accounts, signing out or detecting session expiry stops playback
  and clears the previous account's editor, decoded audio and voice lists.
  Returning tabs check the current session before showing private content.
- Cancelling queued speech now returns the cancelled job and its finish time
  to the waiting speech request instead of interrupting that request.
- Reject generated WAVs with a different constant level in each channel.
  A stereo clip can still carry sound on just one side.
- Cancel interrupted timeline moves and trims without changing the clip.
  A second pointer can no longer finish another pointer’s edit.
- Stop cancels outstanding playback requests. Play can retry a stalled
  clip immediately, and a late load cannot restart or replace the audio.
- Smoke runs keep completed cases when a later step fails. An unavailable
  final model inventory fails the run, and log collection errors leave the
  original failure visible.
- Smoke checks reject malformed, truncated and constant WAV output. They
  measure every channel and compare duration and signal levels before rounding.
- Let longer clips finish when a shorter overlapping clip sends more
  than one end event.
- Playback now uses the server's copy of a clip even when the browser
  denies access to IndexedDB before a cache write can start.
- Playback errors identify the clip, track and start time when audio
  cannot load. A missing server file now includes instructions to retry.
- Leaving the editor stops a pending audio download. A late download,
  cache write or decode can no longer add a clip after you return.
- A trimmed clip could start with one sample at full volume, even when
  muted. Playback now starts at the clip's intended level, including
  silence at the start of a fade-in.
- Generation rejects nonfinite numbers and invalid provider controls with HTTP
  422 before queueing work, including out-of-range and fractional step counts.

## [0.3.2] - 2026-11-07

### Added
- **`docs/codex-kickoff.md`:** the kickoff prompt for a coding agent taking
  over, versioned with the docs it points to. #41
- **An "M2 GPU results" issue form,** so the owner's first GPU run arrives in
  the shape the next steps need: version, topology, `report.txt`,
  `results.json`, the idle-check pass, and listening notes. #41
- **README:** a CI badge, and a "New here?" pointer to HANDOFF.md, AGENTS.md
  and the kickoff prompt. #41
- **`scripts/smoke_gpu.py --out DIR`** writes a run to DIR instead of a new
  `smoke-results/<timestamp>/`. It refuses a DIR that already exists. #41

### Changed
- **Frontend dependencies: minor and patch updates** (Dependabot), among them
  React 19.3.1, React Router 7.18.5, Vite 8.3.5, Vitest 5.0.5, ESLint 10.13,
  typescript-eslint 8.72.1 and jsdom 30.1.3. TypeScript stays on 5.9, and the
  Node floor is unchanged. #46

### Fixed
- **`scripts/check.sh --full` deleted all of `smoke-results/`,** including any
  GPU runs, which are not in git. Its dev run now writes to a directory of its
  own (`--out`). Only that directory is removed, and only when the run passes;
  a failed run's results stay, and their path is printed. Tests run the real
  script against stub tools. #41
- **README:** the intro called ElevenLabs an "optional fallback". It's used
  only when picked; it stands in automatically only if `ALLOW_CLOUD_DEFAULT=1`
  opts in. #41
- **Handoff docs:**
  - AGENTS.md now lists the owner's jobs that agents never do: merging,
    releases, repository settings and the GPU run.
  - HANDOFF.md's "Start here" matches the kickoff prompt.
  - HANDOFF.md and the README no longer name a version that goes stale.
    They name the latest release by the newest versioned CHANGELOG section,
    and say `main` may be ahead of it.
  - The M2 idle-check pass names `--split` for the split topology.
  - Agents run Docker only against a verified local daemon. Unsetting
    `DOCKER_CONTEXT` could still leave a saved `gpu` default or a
    `DOCKER_HOST` pointing at the VM.

  #41

## [0.3.1] - 2026-10-03

### Changed
- **CI's `backend` job lints `scripts/`** with ruff, as `scripts/check.sh`
  already did. #39
- **`scripts/check.sh --full` skips dependency resolution with a note when
  `uv` is missing,** as it already did for Docker, instead of failing. #39

### Fixed
- **Documentation corrected after a fresh-clone audit:**
  - Removed the stale note that git is blocked by the Xcode licence.
  - AGENTS.md said CI runs every check except the GPU run; it also skips the
    contract re-check against upstream.
  - The repo now says how the M2 GPU results reach the next agent: an
    "M2 results" issue.
  - The README's setup uses `bootstrap.sh`.
  - The docs no longer say `.nvmrc` declares the Node floor.
  - `.env.example` says `VITE_API_TARGET` must be exported in the shell.
  - git-workflow.md records branch protection enforced for admins, and the
    two settings left to the owner.
  - CLAUDE.md gains the heredoc trap.
  - The 0.3.0 summary's PR range is corrected.

  #39

## [0.3.0] - 2026-10-03

**The unified final version of this work.** Nothing is pending: every
earlier release, fix and dependency update is in this tag.

- **What it is.** An audio-drama generator:
  - a React timeline of voice, music and sfx clips
  - generated by local models (Chatterbox, ACE-Step 1.5, Stable Audio 3)
  - behind a FastAPI gateway
  - on an RTX 5090 (Blackwell) VM

  ElevenLabs is optional and never picked automatically.
- **How it got here:**
  - **0.1.0** (#4–#16): the foundation. Local generation, the gateway, the
    Blackwell toolchain, per-capability health and readiness, tests and CI,
    the GPU smoke tooling, contract tests, playback and timeline fixes, docs
    and the release process.
  - **0.1.1** (#17–#20): job-list order, mp3 lengths, job phases.
  - **0.2.0** (#21, #22, #27–#30, #36): `--idle-check`, CI covering the restart round,
    ESLint 10, `scripts/bootstrap.sh`.
  - **0.3.0**: the rest of the frontend toolchain, the Node floor, and
    unified docs.
- **Verified, in CI on every change:**
  - 189 backend tests and 103 frontend tests
  - wheel-only dependency resolution for every GPU image
  - model-library calls matched against the committed pinned-source
    snapshots (the re-check against upstream runs locally, via
    `scripts/check.sh --full`)
  - the dev stack end to end, including a restart
- **Not verified: anything on the GPU.** The first real run is
  `python3 scripts/smoke_gpu.py` on the VM, plus `--idle-check` with a short
  `MODEL_IDLE_TIMEOUT`. 1.0.0 is reserved for when that passes.

### Changed
- **The frontend build moves to Vite 8** with `@vitejs/plugin-react` 6, which
  are upgraded together, as neither installs without the other. Vite 8
  bundles with rolldown. #37
- **The frontend tests move to jsdom 30.** One test fixture changed: it built
  a fetch `Response` from a jsdom `Blob`, which jsdom 30 no longer supports.
  The app code is unaffected. #37
- **TypeScript moves to 5.9 and stays on 5.x.** TypeScript 7 is blocked:
  `typescript-eslint`, even the newest release, accepts only TypeScript below
  6.1. Dependabot now skips TypeScript majors, with that reason in its
  config. #37 supersedes #31, #32, #33 and #35; #34 (globals 17) merged as is.
- **The frontend needs Node 22.22.2+** (or 24.15+ / 26+), declared in
  `frontend/package.json` `engines` and `.nvmrc`, and checked by
  `scripts/bootstrap.sh`. On older Node, npm silently skips rolldown's
  native binding, and every frontend command then fails. CI and the Docker
  image already use the current Node 22. #37

## [0.2.0] - 2026-10-03

### Changed
- **The frontend lint toolchain moves to ESLint 10** (`eslint` 10,
  `@eslint/js` 10, `eslint-plugin-react-hooks` 7) in one step, replacing three
  Dependabot PRs that each failed alone. react-hooks 7's new
  `set-state-in-effect` rule flagged four effects that copied derived values
  into state, costing an extra render with stale values:
  - the generation panel's provider and voice are now derived during render
  - its length adjusts when the provider changes, during render, so typing is
    still never clobbered
  - `useModels` raises `loading` in `refresh()`

  The behaviour is unchanged. New tests pin it, and they pass on the old code
  too. Dependabot now groups ESLint packages so they arrive together. #29
- **vitest 5** (from Dependabot #25). It is folded in here because both
  upgrades rewrite `package-lock.json`. All 103 frontend tests run under it.
  #29
- **GitHub Actions moved to their current major versions,** clearing CI's
  Node 20 deprecation warnings, and **eight frontend dependencies** received
  minor and patch updates (Dependabot). #21, #22

### Added
- **`scripts/bootstrap.sh`: one command from a fresh checkout to a working
  environment** (`backend/.venv` with dev extras, then `npm ci`). AGENTS.md
  says which checks need network, Docker or the GPU VM.
  `scripts/check.sh` skips the Docker checks with a note when Docker is
  absent, as in most agent sandboxes, rather than failing; CI still runs
  them. #30
- **`scripts/smoke_gpu.py --idle-check` (opt-in) checks that idle unloading
  frees VRAM.** It restarts the model services so the baseline comes from
  processes that have never loaded a model, waits for the idle sweep to unload
  every model, and then requires each process's PyTorch allocations back
  within 0.25 GiB of the baseline and the card's VRAM within 1 GiB per model
  service. Baseline, peak and after-unload VRAM and both residuals go into
  `report.txt` and `results.json`. It needs a short timeout:
  `MODEL_IDLE_TIMEOUT=60 python3 scripts/smoke_gpu.py --idle-check`; above
  300 s it refuses to start. It has not run on the GPU, so neither allowance
  is measured. With `--dev` it checks the unload only and reports VRAM as not
  measured, for which `docker-compose.yml` now passes `MODEL_IDLE_TIMEOUT`
  through to the stubs. #27
- **A model service's `/health` reports its own PyTorch allocations**
  (`gpu.torch_allocated_gb`, `gpu.torch_reserved_gb`) beside the card's free
  and total VRAM. `--idle-check` reads them: after an unload, `nvidia-smi`
  still shows the kernels a process keeps, and Stable Audio 3 small left
  resident would fit inside that. #27

### Fixed
- **`scripts/smoke_gpu.py` read the gateway's cached view of a model service
  it had just replaced.** For 3 s after `up` recreated a service (for example
  a run with a different `MODEL_IDLE_TIMEOUT`), the gateway still reported
  the old process: ready, with its models loaded. A run chained straight
  after another then failed every submit with a 502. The script now waits the
  cache out after `up` and after every restart. #27
- **CI's e2e job and `scripts/check.sh --full` skipped the smoke script's
  restart round** (`--quick`), while HANDOFF.md counted a restart as covered.
  Both now run it. #27
- **docs/plan.md and CI named a shell-script smoke runner that never
  existed;** they now name `scripts/smoke_gpu.py`. docs/plan.md's M2 also
  promised an idle-unload VRAM check the script did not have; it now points
  at `--idle-check`. #27

## [0.1.1] - 2026-10-03

### Fixed
- **A running job reports its phase:**
  - loading `<model>`, which happens on a first load and can take minutes
  - generating
  - saving

  The generation panel shows the phase and the elapsed time. Before, a job
  read "generating" from before its model even started loading, and its
  progress jumped from 0 to 1 at the end. #19
- **MP3 audio from ElevenLabs reports its real length.** Only WAV was measured
  server-side, so ElevenLabs speech reported 0 s and sfx the length it was
  asked for. MP3 is now measured from its frames (stdlib, no new dependency).
  An mp3 with no audio frames, such as an error page, fails the job instead of
  storing nothing. #18
- **A running job no longer jumps to the top of `GET /v1/jobs`.** When the
  oldest job was still running, the job list's cleanup moved it to the end of
  the list, so it listed as the newest, and kept one job more than its limit.
  Cleanup now drops the oldest *finished* jobs and leaves everything else in
  place. #17

## [0.1.0] - 2026-10-03

The first stable foundation. Merges PRs #4–#16.

> **The GPU path is unverified.** Nothing in this release has run on the RTX
> 5090. Every check here works without a GPU: model-library calls are matched
> against their pinned sources, and the API is exercised against placeholder
> providers. The release is proven on the hardware only when
> `scripts/smoke_gpu.py` passes on the VM.

### Added
- **Local generation for all three track types**, behind one provider
  interface:
  - Chatterbox (voice)
  - ACE-Step 1.5 (music)
  - Stable Audio 3 (sfx and music)
  - MusicGen (legacy)
  - ElevenLabs (optional cloud provider)
- **A gateway** that presents any number of model services as one API, so
  splitting the models across containers is purely a compose decision
  (`compose.gpu.yml`, `compose.gpu.split.yml`). #4
- **A Blackwell (sm_120) toolchain:** CUDA 12.8, cu128 wheels, and per-image
  dependency sets installed `--no-deps`, with torch pins applied as overrides.
  #4, #8
- **Per-capability health** (`ok` / `cloud` / `stub` / `down`), and
  `GET /health/ready`, which waits for `REQUIRED_PROVIDERS`. #7
- **`scripts/smoke_gpu.py`**, the GPU acceptance run. It records load times
  and VRAM peaks. `--dev` runs the same flow against the placeholder stack.
  #9
- **`scripts/check_deps.py`**: every GPU image's dependency set must resolve
  wheel-only, exactly as the Dockerfile installs it. #8
- **Contract tests:** the providers' calls into ACE-Step, Stable Audio 3,
  Chatterbox and diffusers are checked against snapshots of the pinned
  sources (`scripts/snapshot_contracts.py`). #10
- **Clips gain new fields:** `sourceDuration`, `label`, `gain`, `fadeIn`,
  `fadeOut` and `audioId`. Missing cached audio is re-fetched from the
  server. #12
- **A test suite and CI:** backend pytest (150 tests), frontend vitest (91),
  dependency resolution, the dev stack end to end, and compose validation,
  run on every pull request. #5, #8, #9, #11
- **Project documentation:**
  - `CLAUDE.md` and `AGENTS.md`, for coding agents
  - `HANDOFF.md`, the current state
  - `docs/git-workflow.md`, the git and release process
  - the MIT `LICENSE`, the PR and issue templates, Dependabot, and the
    release workflow

  #14, #15, #16
- **The release version is shown** in `/health` and on the Settings page.
  #16

### Changed
- **No automatic cloud fallback.** ElevenLabs is used only when chosen
  explicitly, unless `ALLOW_CLOUD_DEFAULT=1`. #7
- **Placeholder tone providers exist only with `DEV_STUB=1`.** Before, they
  were added whenever no real model was available, and the service reported
  healthy. #7
- **Timeout defaults agree** across code, compose, `.env.example`, nginx and
  Vite. A test now fails if they drift apart. #14

### Fixed
- **The idle sweep froze the whole API** while any model was loading. #6
- **Stable Audio 3 checkpoints stalled each other's loads and unloads.** #6
- **Stable Audio 3's diffusers fallback crashed on every generation:** it
  passed `audio_end_in_s=` where diffusers 0.40 expects `duration=`. #10
- **`scripts/check_deps.py` blamed the pins for a network outage.** It
  reported an unreachable package index as "the image would build a package
  from source". It now retries, and then says the index was unreachable. #16
- **The API client:**
  - one failed poll failed a whole generation
  - an abort was reported as "server unreachable"
  - abandoned server jobs were never cancelled
  - ids failed over plain HTTP

  #11
- **Playback and the timeline:**
  - Play could be silent (autoplay policy)
  - clips drifted out of sync by their decode time
  - Stop did nothing
  - left-trim moved the audio
  - trims could not be undone
  - an evicted IndexedDB cache lost a clip's audio for good

  #12

### Security
- **All 24 `npm audit` advisories cleared,** including react-router and vite.
  #13
- **The API key is enforced by the gateway** and never injected by nginx.
  Ports bind to loopback by default. #4
