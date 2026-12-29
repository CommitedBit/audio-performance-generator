# Audio Performance Generator

[![ci](https://github.com/CommitedBit/audio-performance-generator/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/CommitedBit/audio-performance-generator/actions/workflows/ci.yml)

> **New here?**
> - [HANDOFF.md](HANDOFF.md): where the project stands and what comes next.
> - [AGENTS.md](AGENTS.md): setup and the rules for anyone changing the
>   code.
> - [docs/codex-kickoff.md](docs/codex-kickoff.md): the ready-made first
>   message, if you're handing the project to a coding agent.

A local-first audio clip generator and timeline editor. Generate voice, sound
effects and music from text, drop each result on a multi-track timeline, then
trim and arrange it.

Generation runs on **your own GPU**. ElevenLabs stays available as an optional
cloud provider. It is used only when you pick it, never as an automatic
fallback unless you opt in with `ALLOW_CLOUD_DEFAULT=1`, and its API key never
reaches the browser.

## Run on an Apple Silicon Mac

The [full Mac app](docs/native-apple-silicon.md) runs on loopback HTTPS with
individual accounts, saved projects, private drafts and Listener mixes. A
separate account-free studio lets you try a take. Both modes use
one local model process per take. It offers an ACE-Step instrumental, English
Chatterbox speech and MOSS effects. Each provider uses a separate arm64 Python
environment. Install the pinned files first. Launching the editor does not
download weights. The Mac profile has no cloud fallback or voice cloning.

The original Docker and RTX 5090 verification instructions follow. Native
Mac tests are separate from that release decision.

## Where things run

| | Runs what | Why |
| --- | --- | --- |
| **Proxmox VM, RTX 5090** | The full stack — `compose.gpu.yml` | The models need the GPU |
| **Your Mac** | Native app with saved projects, or Vite and Compose for stub tests | arm64, no CUDA |

`docker-compose.yml` runs **tone-generating stubs, not real models**. It exists
to exercise the API, the job queue and the UI without a GPU. It is not a
smaller version of the real thing.

## Deploying to the GPU box

Build **on** the GPU box and drive it from your Mac. Do not build locally:
nothing CUDA can run on an arm64 Mac, and compiling CUDA extensions under QEMU
is a multi-day proposition.

```bash
docker context create gpu --docker "host=ssh://user@gpu-vm"
export DOCKER_CONTEXT=gpu
docker compose -f compose.gpu.yml up -d --build
```

Only the build context crosses SSH — never the 15–20 GB image. Day to day:

```bash
docker compose -f compose.gpu.yml logs -f models
docker compose -f compose.gpu.yml exec models nvidia-smi
```

Prerequisite: `docker run --rm --gpus all nvidia/cuda:12.8.1-base-ubuntu24.04 nvidia-smi`
must work inside the VM first.

### First run: `scripts/smoke_gpu.py`

Use this instead of the `up` command above for the first start, and again after
any change to models, pins or the Dockerfile:

```bash
cp .env.example .env              # set HF_TOKEN, and API_KEY if exposing
python3 scripts/smoke_gpu.py      # add --split for the split topology
```

It works on the VM or from the Mac with `DOCKER_CONTEXT=gpu`, because every
request goes through `docker compose exec`. The steps:

1. **Preflight.** Checks that the GPU is visible inside containers, that there
   is enough free disk, and that `HF_TOKEN` is set. It also reminds you to
   accept the gated Stable Audio 3 licence.
2. **Build and start**, then wait for `/health/ready`.
3. **Generate.** One seeded clip each for voice (Chatterbox), music (ACE-Step)
   and sfx (Stable Audio 3), each with the model named explicitly. This runs
   three times:
   - **first:** downloads the weights, so allow up to an hour on a fresh volume
   - **warm:** the models are already loaded
   - **cold:** after restarting the model services, the weights load from disk
4. **Check every clip.** The script checks the model, duration and complete
   16-bit PCM WAV frames. It measures RMS across all samples and requires
   variation in at least one channel. A failed check keeps the downloaded
   clip for inspection. The script also records each model's time and peak VRAM.

Everything lands in `smoke-results/<timestamp>/` (or the new directory
`--out DIR` names): the clips, `report.txt`, and
`results.json`, which holds the timings and VRAM peaks used for model sizing.
The script updates `results.json` after each completed case, so an interrupted
run can leave partial results. Check the exit status and `report.txt` before
using them. An unavailable final model inventory fails the run. After a
failure on a started stack, the script also tries to save the compose logs.
Listen to the clips to judge their quality.

`--quick` skips the restart round. `--dev` runs the same flow against the local
placeholder stack, to test the script itself.

`--idle-check` is opt-in. It checks that idle unloading gives the VRAM back.
First it restarts the model services, so the baseline comes from processes that
have never loaded a model. After the last round it waits until no model is
loaded, then requires two things:

- **Each model service's own PyTorch allocations** (from its `/health`) are
  back within 0.25 GiB of the baseline. This is what catches a model left
  referenced: even the smallest, Stable Audio 3 small (459M parameters), holds
  about 0.85 GiB at half precision.
- **The card's VRAM** (from `nvidia-smi`) is back within 1 GiB per model
  service. Each process keeps the kernels and library workspaces it loaded, so
  this check alone would miss a small model left resident. It catches memory
  held outside PyTorch.

`report.txt` and `results.json` record the baseline, peak and after-unload VRAM
and both residuals. Neither allowance has been measured on the 5090. The
default `MODEL_IDLE_TIMEOUT` (1800 s) is too long to wait for, and the check
refuses anything over 300 s, so give the run a short one; compose passes it
through:

```bash
MODEL_IDLE_TIMEOUT=60 python3 scripts/smoke_gpu.py --idle-check
```

A timeout that short also unloads models between rounds, so take timings and
peaks from a run without it, and add `--no-build --quick` when the check is a
second pass. The stack keeps the short timeout until it is next started without
it (`docker compose -f compose.gpu.yml up -d`). With `--dev` the stubs load and
unload but hold no VRAM: the unload is checked, and VRAM is reported as not
measured. The check has not yet run on the GPU.

### Disk

Weights are roughly **31 GB** (ACE-Step ~10 GB, Stable Audio 3 medium ~10.5 GB,
Chatterbox 3–14 GB). With images, build cache and generated audio, give the VM
**500 GB** on an NVMe-backed virtual disk. Use a real virtual disk, not
virtiofs.

Weights live in the `models` **named volume** — daemon-side, and symlink-capable
for HuggingFace's blobs/snapshots layout. Generated audio and voice references
bind-mount to `DATA_PATH` (default `/srv/story/data`) so you can find them
outside Docker. You don't need to create or `chown` it: a one-shot `data-init`
container gives it to the app's uid (10001) before anything else starts, and
the app containers themselves never run as root.

### Proxmox: use a VM, not an LXC container

LXC GPU sharing looks lighter but is where people lose days: the guest's
userspace driver must match the host's exactly, and Proxmox VE 9 shipped an LXC
6.0.4 regression that broke nvidia-container-toolkit in unprivileged containers
until lxc-pve 6.0.5. VFIO passthrough avoids all of it.

```bash
dmesg | grep -e DMAR -e IOMMU     # want: DMAR: IOMMU enabled
dmesg | grep remapping            # want: Enabled IRQ remapping
```

Then blacklist `nouveau`/`nvidia*` on the host, reboot, add the card to the VM
as a PCI device. The VM owns the card exclusively while it runs.

## Why the dependency handling looks unusual

The three model packages declare **disjoint transformers ranges**:

| package | transformers | torch (declared) |
| --- | --- | --- |
| `ACE-Step-1.5` | `>=4.51.0,<4.58.0` | `==2.10.0+cu128` (linux) |
| `chatterbox-tts` | `==5.2.0` | `==2.6.0` |
| `stable-audio-3` | `>=5.8.0` | `==2.7.1` |

No resolver can satisfy those together, so all three install with `--no-deps`
against the hand-written pin set in
[backend/requirements-models.txt](backend/requirements-models.txt).

The **torch pins are not code constraints**. ACE-Step declares
`torch==2.7.1+cu128` on Windows and `torch==2.10.0+cu128` on Linux from the same
codebase, and none of the three gates on `torch.__version__` anywhere in its
source. One torch (2.7.1+cu128, which ships sm_120) serves all three, so this is
**one model container**, not three.

> This combination is not blessed by any of the three packages. It is derived
> from their actual import surfaces and needs validating on first run — see
> below. If it misbehaves, `compose.gpu.split.yml` gives ACE-Step its own
> container. No application code changes: the gateway makes topology a
> compose-file decision.

### Validating the unified environment

Before building, check that every GPU image's dependency set still resolves.
This needs no GPU and takes seconds:

```bash
python3 scripts/check_deps.py
```

It reads the build args from the compose files and resolves each set the way
the Dockerfile installs it (torch pins as overrides, Python 3.12, x86_64
manylinux), then again wheel-only. The two results must match. If they don't,
some package would have to be compiled on the GPU box. CI runs this on every
pull request.

After the stack boots, `scripts/smoke_gpu.py` (above) generates and checks one
clip per track type. To see why a model is unavailable:

```bash
docker compose -f compose.gpu.yml exec gateway curl -s 127.0.0.1:8000/health/ready
```

A wrong transformers version usually surfaces as an ImportError at model load,
which shows up in the provider's `unavailable_reason` and in the readiness
problems.

The generation path also runs an automatic sanity check on every clip and fails
the job rather than storing silence — see *Silent failures* below.

### Blackwell (RTX 50-series) is sm_120

CUDA ≥ 12.8 and a torch from `cu128` or later are mandatory; earlier builds
carry no sm_120 kernels and fail with *"no kernel image is available for
execution on the device"*. Two specific traps:

- `torch==2.6.0`, which `chatterbox-tts` pins, has **zero** wheels on any
  sm_120-capable index.
- `stable-audio-3`'s pyproject points torch at the **cu126** index, which is
  also Blackwell-dead.

`TORCH_PIN` overrides both — as a *resolver override*, not merely an earlier
install, because the resolver would otherwise downgrade straight back.

## Models

| Track | Model | Weights licence | Peak VRAM |
| --- | --- | --- | --- |
| voice | **Chatterbox** (Resemble AI) | MIT — code *and* weights | ~3.2 GB |
| music | **ACE-Step 1.5** | MIT | 6–8 GB tier |
| sfx | **Stable Audio 3** | Stability Community (free under $1M rev) | 2.4 GB small / 6.5 GB medium |

Chatterbox is not the top-scoring open TTS model — Kokoro-82M and Maya1 rank
above it and are Apache-2.0 — but neither does zero-shot voice cloning.
Chatterbox is the only expressive cloning model in the top tier whose weights
are MIT; every clearly better-sounding one ships research or non-commercial
weights, and Breeze TTS 2's licence restricts generated **outputs**, not just
the weights.

MusicGen is still registered but is not a sensible default: CC-BY-NC weights,
outclassed by ACE-Step, which is MIT.

**Flash Attention is not required.** Stable Audio 3 wraps its `flash_attn`
import in try/except and falls through a four-tier cascade its own source
comments call *math-equivalent* (flex_attention → chunked-halo SDPA → full
masked SDPA). The "output collapses to static" warning still in its README
describes a bug fixed in May 2026. Installing flash-attn is an optional
speed-up; on sm_120 it would pin the image to one prebuilt wheel, so it is left
out.

At 32 GB you have room for `SA3_MODEL=stabilityai/stable-audio-3-medium`, which
serves music and sfx from one checkpoint with 380 s max length instead of 120 s.

## Security

The API ships **unauthenticated and bound to loopback**. Both matter:

- Compose publishes on `127.0.0.1` by default. Docker's published ports
  **bypass ufw**, so `0.0.0.0` would expose the GPU to your whole LAN.
- Set `API_KEY` before exposing it anywhere, then enter the same value in the
  UI on the **Server** page. The editor uses it for model and media
  requests. Account and project endpoints use their own credentials.
  Health probes stay open.
- nginx deliberately does **not** attach the key for you. A proxy that
  injects the key authenticates every anonymous caller along with you, so
  `API_KEY` would protect nothing on an exposed port.

To reach it from another machine, prefer Tailscale or an SSH tunnel over
publishing a port:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8000
```

Anyone who can reach an unauthenticated instance can monopolise the GPU and
read or upload voice-clone reference samples.

## Silent failures

Several failure modes here produce a clean exit code and unusable audio: an
amplitude-collapsed decode, a deprecated TensorRT engine, a model on the wrong
device. The service checks each generated WAV for a minimum overall RMS
level and variation over time in at least one channel. If both stereo
channels are stuck at different constant levels, the job **fails** before
the service stores the clip.

The same rule applies to the stack as a whole:

- **No placeholder tones in production.** The tone generators exist only with
  `DEV_STUB=1`. They used to be added automatically whenever no real model was
  available, which meant a box whose models had all failed served test tones
  and reported healthy.
- **No silent cloud fallback.** ElevenLabs is never the automatic default unless
  `ALLOW_CLOUD_DEFAULT=1`. A Chatterbox that failed to load would otherwise send
  your script to a paid API.
- **Generated recordings are checked before saving.** The worker rejects
  incomplete WAVs, malformed MP3 frames, inconsistent Xing or Info counts,
  silence and constant signals. MP3 output needs local FFmpeg on the worker's
  PATH. Both Docker images include it. A missing decoder fails the job.
  A stream without length metadata can still look complete if it loses
  only whole frames. Preview takes before placing them.
- **Health is reported per capability**, and only a local model counts as `ok`.
  `/health/ready` checks named models (`REQUIRED_PROVIDERS`), because a
  capability can look fine while running on a fallback, such as MusicGen
  standing in for a broken ACE-Step.

## Configuration

See [.env.example](.env.example).

| Variable | Default | Purpose |
| --- | --- | --- |
| `CUDA_TAG` | `12.8.1-cudnn-runtime-ubuntu24.04` | Must be ≥ 12.8 for sm_120 |
| `TORCH_INDEX` | `cu128` | First Blackwell-capable index |
| `API_KEY` | — | Blank disables auth; set before exposing |
| `BIND_ADDR` | `127.0.0.1` | Do not change without reading *Security* |
| `DATA_PATH` | `/srv/story/data` | Host path for generated audio |
| `MAX_CONCURRENT_JOBS` | `1` | Generation is serialised |
| `MODEL_IDLE_TIMEOUT` | `1800` | Unload idle models to free VRAM; `0` disables |
| `SA3_MODEL` | — | Blank = small checkpoints |
| `ACESTEP_BACKEND` | `pt` | `pt` avoids nano-vllm, broken on sm_120 |
| `HF_TOKEN` | — | Required for gated repos (Stable Audio 3) |
| `REQUIRED_PROVIDERS` | `chatterbox,acestep,stable-audio-3-sfx` | What `/health/ready` waits for; `none` = any provider per capability |
| `ALLOW_CLOUD_DEFAULT` | `0` | `1` lets ElevenLabs stand in automatically for a failed local model |
| `PROVIDER_RETRY_SECONDS` | `300` | How long a failed model load is reported before the next retry |
| `MODELS_CACHE_SECONDS` | `3` | Gateway caches discovery this long |
| `DEV_STUB` | `0` | `1` adds placeholder tone generators (dev only) |
| `DEVICE` | `auto` | `auto` picks cuda, then mps, then cpu |
| `PROVIDERS` | `auto` | Comma-separated provider ids a service registers; `auto` = all |
| `ELEVENLABS_API_KEY` | — | Optional cloud provider; blank = not advertised |
| `FORWARD_TIMEOUT` | `600` | Gateway → model service, seconds; nginx and Vite allow 660 |
| `DISCOVERY_TIMEOUT` | `10` | Gateway's per-upstream `/v1/models` timeout, seconds |
| `UPSTREAMS` | set by compose | Gateway: `key=url,...` of the model services |
| `GPU_LOCK_FILE` | set by the split compose | Cross-container GPU slot prefix; blank = off |
| `ACESTEP_MODEL` | `acestep-v15-base` | ACE-Step DiT checkpoint |
| `ACESTEP_LM_MODEL` | `acestep-5Hz-lm-0.6B` | ACE-Step planning LM; `none` disables it |
| `ACESTEP_PROJECT_ROOT` | `$HF_HOME/acestep` | Where ACE-Step keeps its checkpoints |
| `MUSICGEN_MODEL` | `facebook/musicgen-medium` | Legacy provider |
| `CORS_ORIGINS` | `http://localhost:5173,http://localhost:8080` | Browser origins allowed to call the API |
| `LOG_LEVEL` | `INFO` | |
| `DATA_DIR` | `/data` | In-container data path; compose mounts `DATA_PATH` there |
| `VITE_API_TARGET` | `http://localhost:8000` | Where the Mac dev server proxies `/api` |

## API

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/health` | Liveness, always `200`: per-capability `ok`/`cloud`/`stub`/`down`, upstreams, required providers. No API key |
| `GET` | `/health/ready` | `200` only when every `REQUIRED_PROVIDERS` entry can generate, else `503` with the reasons. No API key. Never use it as a container healthcheck |
| `GET` | `/v1/models` | Providers, licences, voices, params, defaults |
| `POST` | `/v1/audio/speech` | TTS waits inline by default. Both editors use `?wait=false` for a job ID |
| `POST` | `/v1/audio/music` | Enqueues; returns `202` and a job id |
| `POST` | `/v1/audio/sfx` | Enqueues; returns `202` and a job id |
| `GET` | `/v1/jobs/{id}` | Job status; `DELETE` cancels one still queued |
| `GET` | `/v1/audio/{id}` | The generated bytes |
| `GET`/`POST`/`DELETE` | `/v1/voices` | Voice-clone reference samples |

Use the controls advertised by the selected provider in `GET /v1/models`.
Supply JSON numbers within the listed limits, whole numbers for step
counts, and the declared type for text and boolean controls. A numeric
duration string is also accepted. An invalid control returns HTTP 422
before a job is queued.

Job ids are prefixed with their service (`models:abc123`) so polling routes
with no server-side state and survives a gateway restart. Audio needs no
routing — every service shares one data volume and the gateway reads it
directly.

`DELETE` returns the cancelled job with `200` while it is still queued. If a
speech request is waiting for that job, it receives `202` with the same
terminal `cancelled` status, a finish time and no audio. Stop polling there.
Running or finished jobs return `409` on cancellation.

Navigating away stops polling without sending
`DELETE`. The personal editor offers **Cancel** after a job ID arrives.
This also stops automatic placement, even if generation is already running.

## Developing against the remote box

The frontend needs Node 22.22.2+ on the 22 line, or 24.15+ / 26+ (the floor is
in `frontend/package.json` `engines`).

```bash
npm --prefix frontend install
VITE_API_TARGET=http://<gpu-vm-ip>:8000 npm --prefix frontend run dev
```

Vite proxies `/api` there, matching what nginx does in the container, so
`VITE_API_BASE` stays `/api` in both and CORS never arises.

## Tests

Set up once (Python 3.10+; Node 22.22.2+, 24.15+ or 26+; see AGENTS.md):

```bash
scripts/bootstrap.sh
```

Then run every check before you push:

```bash
scripts/check.sh
```

Add `--full` when dependencies, pins, Docker or the stack changed. It adds
dependency resolution, the contract snapshot check and the dev stack end to end
(restart round included), so it needs network access and Docker.

No GPU, torch or weights needed: providers are faked, the gateway talks to fake
upstreams, and the GPU-slot tests use real subprocesses. The frontend tests
(vitest) stub `fetch` and fake Web Audio, so they need neither a server nor a
browser. CI (`.github/workflows/ci.yml`) runs these on every pull request,
plus the frontend build, dependency resolution, the dev stack end to end
(`scripts/smoke_gpu.py --dev`, restart round included) and a
`docker compose config` of every topology.

## Adding a model

Subclass `Provider` in `backend/app/providers/`, implement `_load()` and
`generate()`, register it in `backend/app/registry.py`, and add tests beside
the existing ones in `backend/tests/`. Declare its `license`
accurately — it is shown in the UI. Add its runtime deps to
`requirements-models.txt` and its install spec to the `MODELS` build arg.

If it needs a torch that genuinely conflicts, give it its own service the way
`compose.gpu.split.yml` does. The frontend needs no change either way.

## Licensing

This repository's code is [MIT-licensed](LICENSE). That covers the code only:
the models it downloads keep their own terms, as described below.

Model **weights** frequently carry different terms from the **code** that runs
them. MusicGen is the classic trap — MIT code, CC-BY-NC weights — and F5-TTS is
the same shape. Each provider declares its own licence and the Server tab shows
it.

The defaults are all commercially usable: Chatterbox and ACE-Step are MIT,
Stable Audio 3 is free below a $1M annual revenue threshold. Check any
replacement's weights terms, and note that at least one model in this space
(Breeze TTS 2) restricts the **generated audio**, not just the weights.

Voice cloning: only clone a voice you have permission to use.

## Project catalog

The backend has an opt-in SQLite catalog for account, device, project and
media identities. The running services do not initialize it or import existing
files. The gateway can save a full timeline through the projects API.

For a disposable rehearsal, run this from `backend/` in the development environment.

```python
from pathlib import Path
from tempfile import TemporaryDirectory
from app import catalog, records

with TemporaryDirectory() as folder:
    path = Path(folder) / "catalog.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        owner = records.create_account(db, "Example")
        story = records.create_project(db, owner, "Harbor")
    catalog.migrate(path, target=0)
    catalog.migrate(path)
    with catalog.connect(path) as db:
        assert db.execute("SELECT id FROM projects").fetchone()["id"] == story
```

Use a dedicated database on local storage. Keep writer transactions short.
The schema and its version change together. Version two adds credentials
and sessions. Version three adds invitations and project memberships.
Version four adds shared track names. Version five adds individual Editor
permissions. Version six adds private takes, project audio references and
one-use worker tickets. Version seven adds a private import receipt.
Version eight adds the current story document and revision. Version nine
keeps superseded documents and references to their recordings. Stop all
writers, preserve a private copy of the catalog and media, and run
`catalog.migrate(path)` before enabling story edits. An upgrade preserves
the current document. It cannot recover older edits discarded before the
upgrade.

Version ten adds project edit dates and enables the Projects library.
Upgrade all account services together. Existing stories show an unknown
edit date until their next change. Downgrading to nine parks the edit
dates and disables the library and its title-change command. The current
code still records edits to a parked activity table.

Version eleven remembers the file type and SHA-256 of each recording at
its first verified full story save under this version. As above, back up
the catalog and media together, stop writers and run `catalog.migrate(path)`
before starting the updated services. Check older files against a trusted
copy first. Timing and format checks alone cannot detect a replacement of
the same duration before its first fingerprint. Returning to ten parks the
fingerprints. This code still checks existing ones while parked but cannot
record new ones until you upgrade again.

Version twelve stores private drafts and their save receipts. Stop writers,
back up the catalog and media together and run `catalog.migrate(path)`
before starting the updated services. A downgrade to eleven parks both
tables and disables the draft endpoints until you upgrade again. Backups
contain private prompts. Restrict access to the database and its copies.

Version thirteen records project generation requests. Stop new submissions,
drain the queues and stop the writers. Back up the catalog and media together.
Run `catalog.migrate(path)` and upgrade the gateway and workers together.
Keep service names and routing stable so stored job IDs still resolve.
Downgrading to twelve with this code parks the records. Project generation
is then unavailable and project jobs are hidden until you migrate again.
For a rollback to older binaries, restore the matching pre-upgrade backup
in a separate directory. Older code may reject parked tables.

Version fourteen records original prompts and placement receipts for
project takes. Drain work, stop the services, back up the catalog and
audio together, then run `catalog.migrate(path)` and update the gateway
and workers together. Protect backups as private text and audio. With
this code, `catalog.migrate(path, target=13)` parks the table and disables
placement. Previously shared clips stay on the timeline. Reinstall
fourteen to recover the receipts. Use a separate restore of the matching
pre-upgrade backup to return to older binaries.

Version fifteen records interrupted project requests. Stop submissions,
drain work and stop **all** old workers before upgrading. Older workers
have no job locks. Back up the catalog and media together. Run
`catalog.migrate(path)` and update the gateway and workers together.
Each worker needs the same writable local catalog directory, including
hidden files, with working cross-process `flock`. A bind mount of only
the database file is insufficient. Leave `.story-job-*.lock` files alone.
Use the model service's normal ASGI startup and stable service names.

With this code, `catalog.migrate(path, target=14)` parks the interruption
reasons and disables restart recovery. Existing interruptions appear as
generic failures. Reapply fifteen to recover the reasons. Stop writers
and take a matching backup before either change. For older binaries,
restore the matching pre-upgrade backup separately.

Version sixteen records one receipt per committed timeline edit. Stop
writers, back up the catalog and media together, run `catalog.migrate(path)`
and update the gateway, workers and editor together. Reopen the project
after upgrading. With this code, `catalog.migrate(path, target=15)` parks
receipts and disables the individual edit endpoint. Newly opened projects
then use whole-document saves. Reapply sixteen to recover the receipts.
Finish pending saves before either change. For older executables, restore
the matching pre-upgrade backup separately. Parked tables are still part
of the new schema.

Version seventeen adds private previews and approved mixes. Drain work
and stop writers, back up the catalog and media together, run
`catalog.migrate(path)` and upgrade the gateway, workers and editor
together. Each project can have one approved WAV and one pending WAV
per approver, each up to 105,840,044 bytes. Allow additional space for
transactions and backups. With this code, `catalog.migrate(path, target=16)`
discards pending previews and parks approved mixes. Reapplying seventeen
recovers the approved mixes. Stop writers and take a matching backup
before either change. Use a separate matching pre-upgrade backup with
older binaries.

Version eighteen adds permanent names and a 30-day window for automatic
history. Before upgrading, stop writers and back up the catalog and media
together. Name important older versions before the cutoff if already on
eighteen. For an upgrade from seventeen, preserve a separate backup of all
older material. Already superseded, unnamed versions at least 30 days old
will expire when history is first used or the project is edited.
Run `catalog.migrate(path)` on a test copy first. Upgrade the editor,
gateway and workers together.

With these binaries, `catalog.migrate(path, target=17)` parks names and
disables the history panel's server operations and automatic pruning.
Reapplying eighteen recovers parked names. Downgrading cannot bring back
expired versions. For older binaries, use a separate matching pre-upgrade
backup and reconcile subsequent edits and permission changes before reuse.

Version nineteen records Archive and Trash transitions. Stop writers and
back up the catalog and media together. Test `catalog.migrate(path)` on a
copy, then update gateway, workers and editor together. Existing stories
start active. With these binaries, `catalog.migrate(path, target=18)`
parks project states. Trash stays suspended and changes to project state
stop until you reapply nineteen. Older binaries reject this parked catalog.
To use older binaries, restore a matching backup in isolation and
reconcile suspensions, edits and permissions before enabling access.

Version twenty adds support for the [manual administrator backup](#manual-administrator-backup).
Use the existing offline procedure for earlier catalog versions.

Version twenty adds permanent deletion. Stop writers, back up the
catalog and media together and test `catalog.migrate(path)` on a copy
before updating the gateway, workers and editor together. To disable
new deletions with these binaries, use `catalog.migrate(path, target=19)`.
It preserves the restrictions on deleted IDs and retired recordings.
Reapplying twenty enables deletion again. Neither step recovers deleted
projects. Older binaries reject the parked schema. If restoring an earlier
backup, keep it isolated until subsequent deletions, permissions and
edits have been reconciled.

Downgrading to eight parks the history. The current gateway can still
open documents but refuses full saves and track renames on saved stories
until version nine is active again. Downgrading to seven also parks
the current document and disables full opens. Existing audio links and
membership rules remain active at seven and eight.
A downgrade to five parks the audio references,
discards tickets and disables account media requests until re-upgrade.
**Downgrading below five revokes all individual grants.**
Earlier versions cannot keep grants synchronized with role changes.
Reissue grants explicitly after upgrading again. Downgrading to three parks those
names and disables project detail and role changes.
Downgrading to two cancels outstanding invitations and parks memberships.
Downgrading to one also revokes sessions and parks credentials.
Version zero also parks the core records and disables catalog access.
Reapply with the current migration code to restore the records. Older
binaries may reject a catalog containing parked tables. Keep the database
private even while rolled back.
Rollback preserves new records and cannot recover a lost database.

### Import a private copy of earlier recordings and voice samples

This is a one-time local operation before the first media write in account
mode. A catalog can already contain accounts and projects. The recipient
must be an enrolled full account. No administrator, project member or
Editor receives access by default. Sample sharing still requires the
sample owner's permission for that Editor and project.

1. Confirm the designated login. Stop the gateway, workers and any other
   writers. Preserve the original media, the prior application and its
   configuration. Make a consistent offline backup of the catalog including
   any SQLite state, or use SQLite's backup API. Work on separate copies.
2. In a private location on the server, make an independent copy of just
   the legacy `audio/` and `voices/` directories with their JSON sidecars.
   Keep both directories even if one is empty. Do not use hard links,
   symlinks, extra files or a directory served by an old installation.
   Keep the copied database outside this directory.
3. From `backend/` set absolute, resolved local paths. Substitute the copied
   catalog, copied media and actual login. With this version of the code,
   migrate the copied catalog to version seven before previewing.

   ```sh
   export STORY_CATALOG=/private/story/copy.db
   export DATA_DIR=/private/story/copied-media
   python -c 'import os; from pathlib import Path; from app import catalog; p = Path(os.environ["STORY_CATALOG"]).resolve(strict=True); catalog.migrate(p)'
   python -m app.import_media --owner alice
   ```

4. Keep the JSON report private. Compare the account ID, counts, source
   IDs, byte sizes and SHA-256 hashes of both payloads and sidecars against
   the originals. A blocked run exits 1 and registers nothing. The report
   includes issues and any valid items it could inventory. Recover missing
   or unreadable files on a fresh copy and preview again. Never drop an
   entry just to finish the import. The scan checks file integrity and
   metadata, not decodability. Check playback separately.
5. For a reviewed `ready` report, replace `DIGEST` with its `manifest` value.
   Run `python -m app.import_media --owner alice --apply DIGEST`. This
   verifies the owner and bytes again, registers the files in place and
   records the mapping in one transaction. Check for `imported` and a
   catalog ID for each item. Repeating the command immediately should
   return `unchanged` and identical IDs. Changes to the files, mappings,
   attachments or sample grants block replay. There is no incremental
   import. Leave writers stopped throughout verification.
6. Use the copied volume and matching catalog together on all services
   in account mode. Check the recipient's voice list and recording playback,
   then verify an unrelated account has neither. Keep the report to map
   each old source ID to its new catalog ID. A recording browser is pending.

To roll back **before accepting new writes**, stop all services and switch
to a separate restore of the prior catalog, application, configuration and
matching prior media. Keep the attempted import isolated. Never give a
legacy service the private volume. Downgrading to six parks the import
receipt and leaves the media registrations in place. After new writes,
reconcile them before restoring an earlier snapshot.

### Optional gateway sign-in

Use a private test installation with a fresh HTTPS origin, a dedicated
media volume and separate browser profiles. Earlier installations can
have publicly cached recordings or a saved service key. Signing out cannot
recall downloaded material. Close other open tabs before handing a shared
device to someone else.

1. Choose a new catalog in a private, writable directory on local storage.
   Set `STORY_CATALOG` to the absolute file path. From `backend/` run
   `python -m app.setup_admin alice` in the development environment.
   Supply a password of 15–128 characters at the hidden prompts. Login
   names are case-insensitive and use 1–64 ASCII letters, digits, dots,
   underscores or hyphens. Setup refuses an existing account and never
   promotes one. There is no HTTP setup endpoint.
2. Give the gateway **and every worker** the same local catalog, the same
   media directories and identical settings. Set `STORY_ORIGIN` to the exact
   public HTTPS origin, including a non-default port if applicable and no
   trailing slash. Serve the editor and `/api/` on that origin. Preserve
   Origin and cookie headers through the proxy. Keep workers on a private
   network. The default Compose files leave accounts off.
3. Open **Account**. Sign in, check the session or sign out.
   Switching accounts invalidates the previous browser session on the server.
   Other devices keep their own sessions. A successful switch or sign-out
   closes unsaved timelines and prompts in tabs that share the session.
   This editor has no durable draft recovery yet.

The bundled nginx proxy strips `/api` before forwarding requests. If you
mount the gateway under `/api` in an ASGI application, let the server set
the mount prefix in `root_path`. Invitations, projects and voice permissions
use the same route inside the mount. Check `/api/health` for liveness and
`/api/health/ready` for gateway readiness. Neither probe needs an account
or a service key. Readiness can return 503 while the gateway is alive.

The gateway serves `GET`, `POST` and `DELETE` at `/v1/session`. The browser
uses a Secure, HttpOnly, SameSite=Strict cookie. Sessions expire after
12 hours, including when the browser stays open. The gateway stores token
digests and salted PBKDF2 password verifiers. Keep TLS termination and
request throttling at a trusted boundary. This change adds no login rate
limiter or password recovery flow.

### What happens in other tabs

Account tabs send a change notice through BroadcastChannel or a temporary
storage marker. The notice carries no identity or story content. Each tab
checks the cookie with the server. When the account changes, the editor
stops playback, clears decoded audio and reloads the available models and
voice list. A delayed response cannot add a clip to the next session, even
when the same writer signs back in.

The editor hides private content during focus and page restoration checks.
If the check fails, choose **Retry**. The same writer can resume the
in-memory work after a successful check. A rejected login leaves the
previous account in place. A denied recording request leaves the current
timeline available for a retry. Session expiry closes it.

If both notification mechanisms are blocked, another open window may
continue showing its previous contents until it checks again. Visible
tabs check on focus and every minute. Background timers can be delayed.
Use separate browser profiles on a shared device.

### Invitations and private project records

For a v2 through v7 test catalog, first stop all services and keep a private
copy of the database. From `backend/` with the same `STORY_CATALOG` set,
upgrade using the current migration code. Fresh administrator setup already
installs the current schema.

```sh
python - <<'PYTHON'
import os
from pathlib import Path
from app import catalog

path = Path(os.environ["STORY_CATALOG"])
if not path.is_absolute() or not path.is_file():
    raise SystemExit("Choose an existing catalog by absolute path.")
catalog.migrate(path)
PYTHON
```

Restart all services. Open **Account → Invitations** on the same
HTTPS origin. The page lists project titles and your role. Select a title
to check your current access. Track names here belong to the server project.
The separate editor still runs in memory. These controls do not yet save
clips or restrict legacy recording and generation routes.

- An administrator can invite a login to a full account. Anyone with a
  full account can create a private project and becomes its Owner.
- An Owner can invite a login to a single project as an Editor, Viewer
  or Listener. A new project-only account starts as a guest. Guests can
  join additional projects by invitation. They cannot create a project.
- Copy the code while it is visible and share it privately with the intended
  person. The app sends no email. Each code works once for the specified
  login within seven days. Keep the code secret. For a new login, the
  person with the code sets the password.
- New users enter the code, invited login and a new password while signed
  out, then sign in separately. Existing users sign in first and enter only
  the code. Accepting a full invitation upgrades a guest in place, keeping
  the same login and memberships. It grants no administrator rights.

The gateway lists and creates records with `GET` and `POST /v1/projects`.
Use `POST /v1/invitations` to issue a code and `POST /v1/invitations/accept`
to accept it. These routes use the same origin checks as sign-in. The
browser supplies the displayed account ID in `X-Story-Account` to prevent
accidental changes after another tab switches users. Only the session
cookie establishes identity. The catalog stores a digest of each code.

### Projects in the browser

Sign in and choose **Projects** next to **Editor**. Full accounts can
create a private story with **New project**. Use **Owned** and **Shared**
to switch between your stories and invitations you have accepted. Search
by title or sort alphabetically or by most recent edit. **Refresh** checks
the current account's access again. Owners can rename a project here.

Choose **Open** to load the server timeline and check your current role.
Owners and Editors can move a clip or drag its edges to trim it. Release
the pointer to save. For levels, choose a clip under **Clip settings**.
Gain 1 keeps the original level. Enter fade times in seconds. Press Enter
or leave the field to apply a typed value. Escape cancels it. Viewers
can play the timeline. Listeners see no timeline, revision or edit date.
A Listener can choose **Listen** on a shared story to hear the last
approved mix online.

The editor saves automatically, even if you visit Projects while a save
is running. New edits made during a save go into the next update. Wait
for **Synced to server** before closing the tab or signing out.
If **Unsaved edits** appears, keep the tab open. **Retry save** checks
whether the last update arrived before sending more changes. If
**Device save failed** appears, keep this tab open, check available
browser storage and choose **Retry device save**. This retries the
local write or cleanup. If **Unsaved edits** remains, choose **Retry
save** as well. Confirming a discard pauses both retries while this
tab removes the pending changes. If removal fails, keep the tab open
and try again. A request already sent may still finish.

On a server with edit receipts and merging, each tab keeps a recovery
queue for the signed-in account and project. This requires IndexedDB
and Web Locks on HTTPS or localhost. If storage or locks are unavailable,
or the browser cannot check saved work, timeline editing pauses.

After an unexpected tab closure, sign in with the same account and
reopen the project in the same browser profile. The editor checks your
current access and the saved version before replaying each change.
If several tabs left pending work, finish one recovery and reopen for
the next. If a queue belongs to a different version, it stays separate.
Check version history before restoring.

This queue covers timeline edits only. It records edit, clip and audio
identifiers, version references and numeric changes. Clearing site data
or losing the device can lose changes that have not reached the server.
Finish pending edits before switching to an older browser build. It
may be unable to read saved timing choices. If a previous build
already dropped the original bounds of a trim, reopening cannot
reconstruct them. Keep the profile intact and compare the saved version
with your intended cut before deciding whether to discard and reapply it.
Download the project separately for offline playback and editing.

With catalog 16, moving a clip and shortening its end produce two
separate revisions. Changes wait in order in the open tab. If the server
restarts after saving a change but before replying, **Retry save** uses
the same edit ID. The server confirms the earlier save without applying
it again. If a collaborator then moved your clip, their newer position
stays in place. The editor checks the changes you made while waiting
and sends compatible ones in order. Keep this tab open until they sync.
Missing history or conflicting changes can still leave edits waiting
for review. That includes another tab on your account changing a value
and then restoring it while you had an edit waiting. For downloaded
stories, see **Sync after reconnecting** below.

### Live project updates

With catalog 16, leave a saved project open in **Editor**. A move, trim,
gain change or new take that someone else saves appears automatically.
Owners, Editors and Viewers can follow the timeline. Listeners cannot.
Your unfinished draft and unplaced takes stay private. Adding a take to
the timeline still shares its label and full recording.

**Editing now** lists other Owners and Editors who have this version
open. They can see your account name, which initially matches your
login. While you move or trim a clip, they see a dashed outline with
your name. Playback still uses the saved position. Release to apply the
edit or press **Escape** to cancel. If you close the tab mid-drag,
the outline disappears within a few seconds. Viewers and Listeners
stay outside this activity list.

An incoming change stops playback. Press **Play** to hear the new
version. While you drag a clip, type a level, save or confirm placement,
the editor waits before replacing the timeline.

Two Editors can change different clips on the same track at once.
They can also move one clip and trim its end together. If one person
moves a six-second clip to 14 seconds while the other shortens it by
one second, both see a five-second clip at 14 seconds. Its source
offset stays the same. It works in either order.

If you both move the same clip, the Editor whose move arrives second
can choose where the clip starts for everyone. For example, if the
other Editor saved 14 seconds and you chose 18, select **Keep saved ·
14 s** or **Use mine · 18 s**. The editor checks the saved version
again before applying your choice. If another move arrived, compare
the new positions before deciding. Matching positions need no choice.
Independent edits such as a gain adjustment stay in the project.
Wait for **Synced to server** before closing this tab.

If you trim one second from the start of a six-second line and another
Editor trims one second from its end, the result is four seconds long.
It starts one second later and skips one more second of the recording.
Gain and fade changes can save alongside either trim. If a move is
waiting to save, the editor keeps the original clip bounds for the
next trim, even when another save finishes between gestures.

When only the end times disagree, **Choose clip duration** compares
the two lengths. A pending move stays in the queue. The editor checks
its position separately, whichever duration you choose.

When two cuts disagree on the start, the handles cross, or one
Editor moves a clip while the other trims its start, **Choose clip
timing** shows both versions. **Start** is the time on the timeline.
**Source offset** is where playback begins in the recording.
**Duration** is how much of it plays. Select **Keep saved** or **Use
mine** to choose all three values together. Matching cuts need no choice.

If both Editors choose the same gain or fade, saving continues without a
prompt. For different values, use **Keep saved** or **Use mine**.
If someone changes a value and then restores it before you decide, the
editor can ask again. A verified project rename keeps its new title.
A whole-project replacement or missing history can still interrupt a
save. Check for **Unsaved edits** before leaving the tab.

**Reconnecting to live updates** means the last confirmed version is
still on screen. Keep the tab open. The editor checks again automatically.
After a change in access or a server restore that invalidates your
version, check **Projects** before reopening.

On a server with role updates, the tab keeps checking access during
a drag, a stalled save and visits to other pages. When the tab learns
your role changed, playback stops and the story and private drafts
disappear. Unsaved changes stay hidden in this tab until you discard
them. A request that reached the server before the change may already
have saved. Reopen from **Projects** to see what was saved. A Viewer
can play shared recordings but cannot edit. A Listener cannot open
the timeline or play its individual recordings.

The browser uses same-origin HTTPS through the existing `/api/` proxy.
Each `GET /api/v1/projects/{id}/live` waits up to 1.2 seconds for a
change. Short idle waits free connections for saves and reopens when
a browser cancels a poll during navigation. Forward the session cookie and the `X-Story-Account`,
`X-Story-Project` and `X-Story-Since` headers. The last contains the
complete quoted ETag of the confirmed story. Keep responses uncached.
The supplied nginx configuration already forwards these headers and
allows sufficient time. No separate port or upgrade handshake is needed.
Receiving the exact same story again keeps playback running.

When a story response includes `X-Story-Watch: 1`, also forward the
browser's `X-Story-Watch` request header. It carries the last known
role. A request with that header alone in place of the cursor checks
access without sending story content. A disconnected tab can learn
about a role change only after contact resumes. Revocation cannot
recall audio already delivered.

The browser requests recovery on **Retry save**, when replaying
the first edit from a recovered queue and when syncing offline edits.
In merge mode, forward `X-Story-Recover: 1` with the original `X-Story-Base` on
`POST /api/v1/projects/{id}/edits`. Keep the edit ID and body unchanged.
If later edits have committed, the gateway checks the intervening
history and returns the current story and ETag. The original
`X-Story-Edit-Revision` and `X-Story-Committed-ETag` identify the
earlier save. A fresh commit or one still at the current version
needs only the usual receipt.

Forward the browser's `X-Story-Title-Merge: 1` unchanged. The editor
sends it with `X-Story-Base` on online and reconnecting edits. Strict
`If-Match` requests and take placement omit it. When a save crosses
a verified rename, `X-Story-Title-ETag` must match the current ETag
on success and on marked 412 comparisons. A comparison never confirms
a save. Check the full story and receipt before retiring an edit.
Older clients stop at a rename. Missing history or an unverifiable
rename leaves the edit pending.

Temporary activity uses `POST /api/v1/projects/{id}/activity` with the
same account and project headers and the current ETag in `If-Match`.
Use one gateway process for collaborators. It keeps visits in memory
and expires them after three seconds without a refresh. A restart clears
the list. Open editors repopulate it automatically. Activity can drop
out on a slow network or in a background tab. The list is advisory.
It neither reserves a clip nor changes project history.

### Recording repairs

**If a recording needs repair**, keep the project open. Play checks every
source before starting the story. The alert identifies a track, time and
clip. The editor marks all uses of the affected recording and keeps their
positions. Check your connection and project access. If the file is missing
or damaged, have the administrator restore the exact original at the same
path from a trusted backup. A different take needs its own recording ID.
Press **Play** again in the same tab. If saving also failed, choose
**Retry save** and wait for **Synced to server**.

The project audio endpoint verifies the saved duration and, when present,
the file fingerprint. A missing recording returns 404. A damaged recording
returns 422. For fingerprinted recordings the `X-Story-Audio-SHA256` header
covers the whole file even on a range response. The player fetches a fresh
complete response on each play and checks the received bytes before decode.
Keep space in the private data directory for a temporary copy of each
concurrent project recording request, including ranges. A hard process
kill may leave a private `.play-*` file there.

**Close project** returns to the personal editor. Personal generation
and its scratch timeline remain separate from the server project.
An empty story starts with three tracks. Adding project takes is pending.

**Download a project.** Use a trusted, private browser profile on the
packaged site. Wait for your timeline and private drafts to finish
saving. In **Projects**, choose **Download** next to an owned story.
An Editor can do the same in **Shared** when the Owner grants offline
access to that Editor for this story. Guests can qualify. Copy or mix
permissions alone do not grant download access.

Keep Projects open through the transfer. The status reports the stored
revision and count of distinct recordings. Several clips may use one
recording. Each download includes the full source for trimming, the
saved timeline and your own synced draft variants. It excludes voice
samples, unplaced takes and other authors' drafts. If access, the
timeline or a file changes during transfer, refresh Projects and check
the current version before retrying.

The browser stores a separate package per account and project in
IndexedDB. A successful download replaces your previous package for
that story. Signing out does not erase these files. People with direct
access to this browser profile may be able to read them. Browser storage
can be evicted. Keep a separate server backup.

Wait for **Download verified**. Projects reads back the saved timeline,
drafts and full recordings, checks their counts and checksums, and
checks that the offline editor is available. **Downloaded** checks the
files again and shows only verified projects for this account, current
role and saved revision. Stay signed in on a trusted browser profile.

For **Download incomplete**, find the story in **Owned** or **Shared**
and choose **Retry download** while connected. This repeats the full
transfer. Older downloads without checksums also need a fresh download.
Allow space for a temporary copy alongside the previous one. A failed
replacement keeps the previous files but hides that story from
**Downloaded** until verification succeeds. If the check is unavailable,
allow browser storage, check the offline editor and choose **Refresh**.
If the browser removed all the files, choose **Download** again.

**Renew offline access.** Editors, including guests, can work offline
for seven days after the last successful permission check. The local date
and time appear beside the download and in the offline editor. A warning
appears in the final 24 hours. Owners have no seven-day deadline.

Reconnect, open **Projects** and wait for **Download verified**. If
Projects is already open, choose **Refresh**. A successful check renews
an eligible Editor's verified download automatically. Check the new date.
The original files, edits and private drafts stay in place. A failed
check or selecting **Downloaded** alone cannot extend access.
A refresh cancels older checks in the same tab. If the Owner withdraws
offline access, a previous list cannot reopen the download.

At the deadline playback stops and the private editor closes. The
browser keeps saved changes. To resume, reconnect and open Projects with
the same account. If permission has ended, contact the Owner. Keep your
device clock accurate. The server supplies the check time and the browser
uses the device clock while offline.

**Reopen the editor without a connection.** Use the packaged app on a
server with accounts. Open **Projects** online in a browser that allows
service workers and storage. Use trusted HTTPS or a loopback address on
this device (`http://localhost` or `http://127.0.0.1`). A plain HTTP
address on your local network or a certificate warning can prevent setup.
Wait for **Editor available offline**. If setup fails, check storage and
connectivity, then choose **Retry offline setup**.

Bookmark `/projects` or `/` without a query string. Reopen that address in
the same browser profile, with the same scheme, host and port, even after
closing all windows. When the server cannot be reached, choose **Open
offline** beside the saved story. Confirm its title and revision. Use
**Play**, **Stop** and **Close project**. With Web Locks available, you
can also move and trim clips, adjust gain and fades, and write dialogue,
music and sound effect drafts. Select a version to continue an alternate
draft. Each version keeps its downloaded settings. Generation needs a
connection. Only one window can edit a download at a time.
Without an eligible download the editor opens with an empty timeline.

Wait for **Saved on this device** before closing. This confirms the
browser finished saving. **Waiting to sync with server** means that
other devices still see the server version. Reopen in the same browser
to continue offline.

**Sync after reconnecting.** Choose **Retry** or open **Projects** online
with the same account. Sign in again if asked. If Projects is already
open, choose **Refresh**. Keep this page open while it checks your access
and syncs saved changes. Close any other window editing that download.
Owners and Editors, including guests, can finish syncing here.

- **Offline access ended.** You can still edit online. Projects checks
  the current role, syncs the timeline and your private drafts, and
  presents any competing moves for review. The old download stays
  locked. If the Owner grants offline access again, download the
  updated story before going offline.
- **Editing access ended.** Changes stay on this device. The current
  role determines what you can open online. If the Owner removes you
  entirely, the story disappears from the list. Keep this browser's
  data. After the Owner restores editing, sign in to the original
  account and refresh Projects to retry.
- Switching accounts leaves the original work with its author.
  Recovery always targets the original story. Creating an independent
  copy requires its own permission and uses the server's saved story.

Look for **Timeline synced to server** and **Private drafts synced to
server** beside the story in Owned or Shared. Each appears only for the
kind of work you changed. Open the story to check the result. If another
Editor moved your clip while you shortened its end, you should see both
changes. Your draft stays private and does not start an audio job.

If you and another Editor move the same clip, **Projects** shows its
name and both start times in seconds. Choose **Use my position** to
apply your last offline move or **Keep saved position** to leave the
server position in place. Other edits still sync separately. You can
close this page before choosing. Reopen **Projects** on this device
to compare again. If the story changes, review the new times.

For a gain, fade or trim conflict, compare the saved and offline
values. When only the duration differs, queued moves stay separate.
If you already chose a position, the next trim comparison uses that
position. To finish a decision later, reconnect and reopen **Projects**
with the same account in the original browser profile. Choose **Refresh**
if needed. **Open offline** stays unavailable until the decision syncs.
For a complete timing choice, check the start, source offset and
duration together. Compatible cuts combine automatically.

A lost reply can leave a change waiting for confirmation. **Refresh**
retries the original requests, including a choice you already saved.
Finish syncing that choice before editing offline again. If the latest
confirmed version or its history is unavailable, preserve the browser's
data while investigating. An interrupted refresh must still recover
the latest confirmed timeline before the download is usable.

If you still have offline access, wait for **Download verified** before
disconnecting. If the recordings have changed, you may need to
download the story again.

If a save fails, keep the window open, check browser storage and choose
**Retry save**. Locking after a failed save asks before dropping unsaved
work. A fresh download cannot replace one with local changes. Keep the
original browser data even if access expires, the server revision changes
or a recording needs repair.

If a recording is missing or damaged, the editor identifies the affected
recording when possible and avoids playing a partial mix. Reconnect to
the same account on this device and open **Projects**.

- **With pending edits**, Projects checks access and restores missing
  or damaged recordings from the server before syncing. Choose
  **Refresh** if the transfer stops. If you can still edit but can no
  longer download, Projects can use the original project details to
  finish online without fetching recordings.
- **Without pending edits**, use **Retry download** in **Owned** or
  **Shared**. Wait for **Download verified** before going offline.

New edits keep the original timeline, draft versions and recording
details with your changes. This helps if the browser loses the whole
download. Older changes may need the original project details to survive
in the download. If they are missing, or a newer app saved your changes,
keep this browser's data and reopen Projects with the latest editor.
Losing all site data also loses any changes that never reached the server.

This browser remembers the last verified library. Anyone using that
unlocked profile while offline can see private drafts and edit downloads. Use
**Lock downloads** before handing over the device. To resume, reconnect,
sign in if needed and open **Projects** so it can check access and files.
Signing out also locks downloads. Neither action erases the files on disk.
Projects, recordings, drafts and account details stay out of the public
editor cache. Keep any tab with unsaved changes open until it syncs.

The status confirms that the editor files were present at the last check.
If site storage is cleared or evicted, revisit **Projects** online to
prepare the editor again. After a server update, close all saved and
synced tabs for this site and reopen Projects online to check the new build.

The library uses `GET /v1/projects?view=library`. Rows include
`updatedAt` in Unix milliseconds and `revision` in addition to the
ordinary summary. Unknown dates and hidden fields are null. Opening
a timeline returns its current role in `X-Story-Role`. Owners rename with
`POST /v1/projects/{project_id}/title` using three strings, `title`,
`previousTitle` and `revision`. Send the open document's `ETag` as
`If-Match` if updating an open copy. This also catches track changes
before the first full save. A stale tag returns 412 and a changed title
or revision returns 409. A successful rename returns a fresh row and tag.

### Archive or recover a project

On the **Projects** page, the Owner can choose **Archive** to move a
story into **Archived**. Editors and Viewers can still work within their
roles. Listeners can still play the approved mix from **Archived**.
Choose **Unarchive** to put the project back in **Owned** and **Shared**.

Choose **Move to Trash** and confirm to suspend sharing. The project
leaves everyone else's library. Only the Owner sees it in **Trash**,
where **Restore** returns it to **Owned**, even if it was archived before.
Trash never empties automatically. Restoration resumes sharing according
to the saved permissions. Invites that have not expired can be accepted
again. A voice sample owner can withdraw a grant during suspension.
Restoring the story does not reinstate that grant.

Trash keeps recordings, private drafts, finished takes, named versions
and the approved Listener mix. Unapproved mix previews are discarded.
The 30-day deadline for unnamed versions still applies. A job accepted
before the move may finish privately. Its creator can review it again
after recovery. Independent copies stay available throughout.

Keep the browser online for these actions. If a reply is lost, refresh
the list before trying again. Previously downloaded audio cannot be
recalled. Disconnected Editors can work until they learn of the change
or their seven-day permission check expires. Keep local edits on the
device until reconnecting and checking the restored project.

The library sends `X-Story-Lifecycle: 1` when state changes are available
and `0` when parked. A story with no state fields is active at version
zero. After its first change, the library includes `state` (`active`,
`archived` or `trash`) and integer `stateVersion`. The ordinary project
list omits Trash for everyone. Only the Owner’s library includes it.

Send `POST /v1/projects/{id}/lifecycle` with the signed-in Owner’s
session, configured HTTPS origin, `X-Story-Account`, `X-Story-Project`
and two JSON strings. Use `action` of `archive`, `unarchive`, `trash`
or `restore` and the listed counter in `stateVersion`. A 200 reply
contains `id`, `state` and the next numeric `stateVersion`. A stale
counter or incompatible transition returns 409. This counter advances
independently of timeline edits, even when returning to the active list.

### Manual administrator backup

A backup captures server data at one point in time. **Only the
administrator can start it.** There is no schedule or automatic retry.
Unsynced offline edits and work after the last surviving copy can be lost.

1. On a separate recovery machine, generate an age X25519 identity with
   `age-keygen`. Keep the private identity there in protected storage.
   Record its public recipient beginning with `age1`. Verify that recipient
   before using it. The server cannot check who holds the matching key.
2. On the server, use a trusted local administrator terminal. From
   `backend/`, install the backup extra in a dedicated Python environment
   with `python -m pip install -e '.[backup]'`. Use absolute, direct paths
   for the existing version 20 catalog, its media and an existing backup
   directory. Keep the catalog in a private local directory outside
   `DATA_DIR`. Use the same paths the services use, adjusted for host
   mounts. Keep space beside the catalog for the private staged files, a
   temporary tar and SQLite working space.
3. Mount independent storage. The backup directory must belong to the
   command's OS user, have mode 0700, and be outside both source trees.
   Use a separate filesystem supporting POSIX hard links and directory
   sync. The command checks device IDs to catch missing mounts. Verify
   independently that the storage can survive losing the server.
4. Set the paths and public recipient. Replace the example values and
   login. Enter the administrator password only at the hidden prompt.

```sh
export STORY_CATALOG=/srv/story/private/catalog.sqlite3
export DATA_DIR=/srv/story/data
export STORY_BACKUP_DIR=/mnt/recovery/story
export STORY_BACKUP_RECIPIENT='age1…'
python -m app.backup alice
python -m app.backup alice --create
```

The first command shows status. The second requests one backup.
`lastAttempt` and `lastSuccess` show UTC milliseconds since the Unix
epoch. A successful attempt reports the archive name, byte count and
SHA-256. Keep that receipt separately. Status is stored next to the
catalog and remains available when the backup drive is disconnected.
A status lookup does not revalidate the drive. A second concurrent
creation is refused.

For new backups, `lastSuccess.snapshotAt` dates the SQLite snapshot
in UTC milliseconds. Creation needs write access to the catalog file.
It briefly reserves the SQLite writer while opening and dating the
snapshot, then releases that reservation before copying. A busy
writer can delay or prevent a backup. Check for a successful receipt.

Changes after the snapshot can be missing even if they precede
`finishedAt`. Clocks can drift and writes can share a millisecond.
Older receipts can show a null cutoff or a time earlier than an
included write, even when the manifest agrees. Check the digest and
manifest and reconcile from the verified contents of the archive.

If the clock moves backwards after publication, a complete
`story-<lastAttempt.id>.tar.age` can exist without a success receipt.
Keep that archive protected, rely on the previous `lastSuccess`, correct
the clock and request a fresh backup manually.

To downgrade to a backup command that predates `snapshotAt`, stop all
backup commands. Keep the original `<catalog>.backup.json` under a new
private name and verify the copy byte for byte. Keep the encrypted
archive and independent digest. The old command rejects the extra field.
In a separate private copy remove only `snapshotAt` from successful
`lastAttempt` and `lastSuccess` records. Retain those exact converted
bytes for comparison. Write and sync the working copy in mode 0600
beside the active file. Replace the active file atomically, sync its
directory and verify the old status command before creating a backup.
On upgrade, stop backup commands again and restore the original
receipt only if the active file still matches the converted one exactly.
Otherwise keep the newer status active and retain both histories.

A failed creation exits with a nonzero status. For `storage`, check
the mount and permissions. For `recipient`, check the public recipient
and backup extra. For `snapshot`, check the catalog version, required
recordings, metadata and free local space. For `publish`, check the
destination, available space and filesystem capabilities. An
`interrupted` attempt has no confirmed result. Check the last success
and start a new backup manually. A hard interruption can leave private
staging files beside the catalog or a partial or unconfirmed archive
on the destination. Keep them protected.

The command checks authorization again at the snapshot, then releases
the live catalog reader before collecting media. A concurrent edit can
finish while files are copied. The encrypted `story-*.tar.age` includes
a catalog, a manifest with the cutoff and per-file hashes, voice samples,
audio and matching sidecars. It preserves accounts and password verifiers,
permissions, approvals, retained history, synced drafts, finished takes,
Archive, Trash and deletion markers. Copies retain shared recordings.
Unreferenced retired takes, loose files, sessions, invitations, temporary
previews and relay tokens stay out. Incomplete jobs are marked interrupted
in the copy. Reinstall models and configure provider credentials separately.

Verify recovery in isolation, including the saved receipt and private
key, before relying on a backup. Keep shared access disabled until
later deletions, grant changes and withdrawn mixes have been reconciled.

### Restore a backup in isolation

Use an empty, disconnected recovery machine with the same release and
the backup extra installed. Keep all services stopped. As the recovery
operator, copy the encrypted archive to the machine. Obtain its SHA-256
from the separately protected success receipt. Anyone who holds the
recovery identity and archive can read the private data in the backup.

Create a private directory owned by your OS account with mode 0700.
Use absolute paths without symlinks. The final destination must be
absent. Keep it separate from the live catalog and media directories.
Allow space for the encrypted input, temporary copies of the encrypted
and decrypted archive, extracted files and a working catalog. From
`backend`, substitute the actual paths and digest.

```sh
python -m app.restore /mnt/copy/story-example.tar.age /srv/recovery/trial --sha256 DIGEST
```

Enter the matching age X25519 identity only at the hidden terminal
prompt. A successful run reports `isolated`, the cutoff `snapshotAt`
in UTC milliseconds, the archive digest and the file count. Restore
preserves the time recorded in the original manifest, including for
older archives. Compare the verified contents with your records.
Preserve the archive and receipt separately.

The recovery directory contains plaintext. Protect it as carefully as
the live server. The command checks a format 1 archive, catalog version
20, account and permission records, history and recording links before
installing a held catalog. Normal services reject this catalog. The
local checksum in `recovery.json` detects accidental changes. It cannot
establish the origin of the backup.

For a disconnected rehearsal, `with app.restore.review(target) as
(catalog_path, data_dir):` supplies a disposable verified copy using a
`pathlib.Path` target. Check each account's drafts and takes, voice
permissions, Archive, Trash, a named version and approved playback.
Close test connections before leaving the block. Review changes are
discarded. Keep shared access disabled pending reconciliation of later
revocations, withdrawn mixes and permanent deletions.

On failure check the receipt, identity, storage, permissions and free
space. Interruption or a failed final sync can leave private working
files or an unconfirmed destination, even with a completion marker.
Keep those protected and retry with a new destination. Never point a
running service at recovery files or change the catalog ID by hand.

### Check later removals before any return to service

A recovered project can contain a mix someone withdrew or access they
revoked after the backup. Work offline. Keep both inputs unchanged and
create a separate restricted copy. This command cannot return the server
to service. It disables old sign-ins and devices on the new copy,
including administrator sign-ins. It never changes the original restore.

Use the isolated directory produced by `app.restore`, the original
encrypted archive digest and another absent destination in a private
directory. Keep space for temporary copies of the catalog and media.
Record the time of loss and the cutoff of any surviving evidence in
UTC milliseconds since the Unix epoch.

If a later catalog survived, use a trusted standalone version 20 copy
from the same installation with all writers stopped. It must have no
WAL, shared memory or journal sidecars. Do not discard sidecars to make
a file qualify. Use the same full administrator identity in both
catalogs and enter its current password at the hidden prompt. From
`backend`, substitute the paths, login, digest and times.

```sh
python -m app.reconcile /srv/recovery/trial /srv/recovery/checked \
  --sha256 DIGEST --loss-at LOSS_MS \
  --evidence /mnt/survivor/catalog.sqlite3 --as-of EVIDENCE_MS --admin alice
```

The evidence must be later than the backup and no later than the loss.
The operator must establish its actual cutoff and origin. Account IDs,
existing deletion records and administrator access help detect a mismatch.
A catalog alone cannot prove its freshness or reveal every intervening
change. The command uses recorded deletions, suspends newly trashed
projects and removes memberships, grants and approvals that no longer
match. It never adopts a later grant, replacement mix or timeline edit.
An unmatched project without a deletion record stays private for review.
Recordings needed by surviving copies remain available in the inventory.

If no reliable catalog survived, explicitly suspend all sharing and
approved playback in the restricted copy. This preserves the older
projects for review without guessing which were permanently deleted.

```sh
python -m app.reconcile /srv/recovery/trial /srv/recovery/review-only \
  --sha256 DIGEST --loss-at LOSS_MS --no-evidence
```

Failed verification never switches to this mode automatically. Check
the evidence and retry from the original isolated restore in a new
directory. Protect any working files left by an interruption.

The printed report and private `recovery.json` preserve the backup
cutoff `snapshotAt`. Use `gapMs` to identify the period to investigate
up to `lossAt`. Check which changes survived in the recovered catalog,
especially for older backups. The interval after `evidenceAt` is
`uncheckedMs`, or the full gap without evidence. For example, a Friday
backup, Sunday catalog and Monday failure at the same hour leave three
days of possible lost work and one day of unchecked access changes.
Offline work that never synced is outside the backup.

Every result stays `restricted` with `reviewRequired` set. Review the
removal counts, uncertain projects, voice consent and missing work
on a disposable review copy. Never enable sharing, reuse the old login
records or point clients at either recovery directory. Reconciliation
cannot recall files already downloaded by disconnected devices.

After a witnessed planned shutdown, an administrator with a separately
retained final catalog can [prepare a private recovery copy](docs/recovery-preparation.md).
Before recording the stop, verify the original encrypted backup on
the offline recovery machine. The administrator and every participant
must have matching accounts in that backup and the final catalog.
This procedure leaves both restricted directories intact and starts
no services. If the final state is unknown, keep the recovery isolated.

### Delete a project permanently

While online, open **Projects → Trash** as the Owner. Choose **Delete
permanently**, check the project name and confirm. Cancel to keep the
story in Trash. There is no undo after confirmation. This removes the
timeline, named versions, drafts, invitations, permissions, mixes and
generation records for everyone on that project. Pending results and
offline edits will no longer sync. If the reply is lost, refresh Projects
to see whether the story is still in Trash.

Independent copies keep their own playback rights. Personal recordings
and voice samples stay in their libraries. The catalog keeps the deleted
project ID and deletion time to prevent reuse. It also marks retired
take IDs so those recordings cannot appear in a personal library.
Deletion leaves the underlying media files and sidecars in place.
It cannot erase earlier backups or downloads on someone else's device.

When the library advertises `X-Story-Purge: 1`, send
`POST /v1/projects/{id}/purge` with the same session, origin and scope
headers as a lifecycle change. Send just the JSON strings `stateVersion`
from the current Trash entry and `confirmation` set to
`delete-project-and-named-versions`. A successful 204 has no body and
returns `X-Story-Purge: 1` and the matching `X-Story-Project`. A 409
requires a fresh check of the project's state and a new decision.

### Make an independent copy

In **Projects**, choose **Copy project**, give the copy a title and choose
**Create copy**. Wait for any timeline changes to sync first. You can copy
your own stories. A full-account Editor needs the Owner's **Independent
copy** permission on that story. Refresh Projects after a grant changes.

The copy appears under **Owned**. The current Editor tab stays on its
original timeline. The new story starts private, with its own first
revision and all the saved tracks, dialogue, clip settings and complete
recordings used on that timeline. It includes the parts outside each trim.
Members, invitations, voice permissions, approved mixes, private drafts,
unplaced takes and version history stay behind. Removing an Editor or
withdrawing permission prevents future copies. They keep copies already
made, including the audio, even after the original clips are removed.

If a reply is lost, **Refresh projects** and check **Owned** before
trying again. Project titles can repeat. If the original changed, review
it again before copying. Restore damaged recordings before retrying.

The gateway accepts `POST /v1/projects/{project_id}/copy` with a fresh
`id`, a `title` and the source's exact `If-Match` tag. The server reads
the saved document, checks current permission and verifies the audio in
one transaction. An existing destination ID cannot be overwritten. Each
story links separately to the same stored recordings. Damage to those
files affects every story using them. Back up the catalog and files together.
Copying needs catalog version 11 or later. This feature adds no migration.
Returning to the previous application removes the copy action and leaves
completed copies available as ordinary projects.

### Private drafts across devices

An Owner or Editor, including a guest Editor, can open **Private drafts**
below the timeline. Choose **Dialogue**, **Music** or **Sound effects**.
Enter text and optional model and voice preferences. For music or effects,
press Enter or leave the duration field to apply seconds. These settings
are writing preferences. They do not grant access to a voice or submit a
generation job. Adding a clip to a shared timeline exposes its full prompt
to the Owner, Editors and Viewers.

Wait for **Private draft saved** before closing the tab or changing accounts.
The timeline has a separate save indicator. On another device, sign in to
the same account and open that project and draft type. **Refresh drafts**
checks for changes to the selected type. When two devices write from the
same revision, **Compare drafts** shows both versions. Choose **Use draft**
to continue one of them. The other stays available.

If a save fails, keep the tab open. **Retry draft** checks the original
submission and then saves any newer typing. Switching draft types leaves
pending writes active. Closing a project with unsaved changes asks before
discarding them. Unsynced text lives in memory and can be lost on reload,
session expiry or sign-out. Downloads include only synced draft variants.

#### Generating a private take

With a saved, nonempty draft, select **Generate private take**. The editor
shows the local model and, when available, a built-in voice. Leave the
preferences blank to use the displayed defaults or enter the exact model
and voice names or IDs. Unsupported choices block generation. This control
uses local models only. Project generation requires catalog 13 or later.

For dialogue with local Chatterbox, choose **Load approved voices** and
select a voice by its catalog ID. Wait for the private draft to save.
Opening it again checks the current approvals. **Refresh approved voices**
updates the list. After withdrawal, choose another approved voice or
explicitly select **Use Chatterbox default**. A missing approval blocks the
saved choice and leaves the draft intact.

Keep writing, change draft types or leave the editor. Once accepted, the
take continues privately in the original project. Completion leaves the
timeline and newer text alone. If you still have the submitted draft
open, the editor checks for a newer version from another device before
the next take. If you also choose **Refresh drafts**, the editor keeps
the newest revision returned for that draft, even if the replies
arrive out of order. Local typing and unfinished duration edits stay
in place. If you type a duration while another project is opening,
the current editor stays open so you can finish the edit.
If the check fails, open the original draft type and choose **Refresh
drafts** before generating again. To inspect earlier jobs, use the
scoped API below.

While you wait, **Queued** can show how many of your earlier requests
are still queued for this project on the same worker, service and
local or cloud queue. Running requests and other people's work are
excluded. The count updates as requests start or leave the queue.
It disappears at zero or when the worker cannot report it. The GPU
may still be busy. The editor shows GPU wait, model loading, generation
and saving as the worker reports them.

Choose **Cancel generation** to stop a queued take. The editor sends one
cancellation and checks the job if the server says it is too late. A
running take finishes normally. An unconfirmed submission or cancellation
may also finish. Check the original project’s jobs before starting another
take. Each new press of Generate starts a separate request.

The catalog retains accepted project requests. Older personal editors
may still cancel personal work when you leave.

#### Listening to private takes

Sign in with the same account on either device and reopen the original
story. **Private takes** shows your completed recordings, newest first.
You must still be an Owner or Editor. Each recording shows its type,
duration and completion time. Use **Refresh takes** for work that finished
on another device, or **Older takes** and **Newer takes** to change pages.

Choose **Preview** to pause the timeline and listen. **Stop preview**,
starting the timeline, switching stories or hiding the tab ends playback.
Each play needs a new online permission check. A take that finishes while
you listen appears after you stop. Preview leaves your draft and timeline
alone.

The gateway accepts `GET /v1/projects/{id}/takes` with the session cookie,
`X-Story-Account` and `X-Story-Project`. It returns up to 20 entries in
`takes` with `audioId`, `kind`, `duration` in seconds and `finishedAt` in
Unix seconds. Pass a non-null `next` as `?before=` for the next page.
Recordings referenced by a current timeline or saved revision are excluded.
Use the same credentials and headers for `GET /v1/projects/{id}/takes/{audioId}`.
The browser checks the complete response against the SHA-256 digest in
its ETag before decoding. Until a recording has a stored fingerprint,
this check cannot detect an earlier substitution of the same format and
duration.

#### Adding a take to the timeline

Wait for the shared timeline to finish saving. Select **Add to timeline**
beside a private take. This shares the entire recording and its original
generation prompt with the Owner, Editors and Viewers. A take made before
catalog 14 uses a type label when its original prompt is unavailable.
Neither preview nor placement reads text from your current draft.

The gateway appends one full-length clip at the end of the first track
of the matching type. The first clip starts at zero. Dialogue goes on
Voice. Gain starts at one and both fades start at zero. While the request
is pending, you can keep writing or leave. The request may still finish.
It leaves the approved mix unchanged.

When two Editors add takes together, the gateway places them in the
order it commits them. If Voice ends at 12 seconds and a two-second
line arrives first, the next line starts at 14 seconds. Overlapping
clips keep their positions. Music and effects use their own track ends.

If the reply is lost, select **Retry placement**. The gateway checks the
same recording again. A simultaneous request from another device or a
retry cannot add it twice. If someone edited an existing clip or the
gateway cannot verify the intervening changes, reopen the story to check
the timeline. A later edit or removal survives a retry.

With catalog 14, send `POST /v1/projects/{id}/takes/{audioId}/place`
from the configured origin with an empty JSON object, the session cookie,
matching `X-Story-Account` and `X-Story-Project` headers and the open
story's ETag in `If-Match`. The requester still needs editing access.
The first placement requires an exact match. A stale first request gets
412. A replay of a recorded placement returns the current timeline, role
and ETag without another write. A removed placement gets 409. An ordinary
project save cannot publish a new private job in place of this action.

With catalog 16, a project read or live snapshot advertising
`X-Story-Append: 1` also accepts the open ETag in `X-Story-Base` in
place of `If-Match`. This allows concurrent additions only when each
intervening revision is a verified placement. A successful reply returns
the updated story, role and ETag, echoes the original `X-Story-Base`
and identifies this take with `X-Story-Clip-Id`. A retry can include
later additions. A stale or unprovable base gets 412. Reopen after a
gateway downgrade to resume with the older protocol.

#### Draft API

The signed-in author is the only account that can read or edit that
author's drafts, and must still have editing rights. Draft saves leave the
shared timeline, history and project activity unchanged. The gateway
supports `GET` and `PUT` at `/v1/projects/{id}/drafts/{kind}` for `voice`,
`music` and `sfx`. Use the same origin and session as for a project save.
GET returns `drafts` in most recently written order. Each entry has an
`id`, integer `revision`, `text` and `settings`. For a first PUT, send
an object like this one with a fresh request UUID.

```json
{
  "id": null, "revision": 0, "requestId": "d58811d1-bc9a-4a39-a236-cbd9c60998e4",
  "text": "The waves stopped.",
  "settings": { "model": "", "voice": "Narrator", "seconds": null }
}
```

Text allows 10,000 Unicode code points. Model and voice each allow 128.
Seconds can be null or an integer from 1 through 600. Continue with the
returned `savedId` and `savedRevision` as the next base. Send a new UUID
for each change. Repeat the exact request after a lost reply. A repeat
returns the original receipt alongside the current variants. Changing a
request under the same UUID returns 409. Drafts and receipts have no
automatic expiry. A receipt stores a digest and identifiers, without a
second copy of the prompt.

### Saving a complete story through the gateway

Use the same HTTPS origin and session cookie as sign-in. A full account can
start a private project with `POST /v1/projects`. The existing `{"title":"Harbor"}`
form still returns a summary and allocates the ID. Opening that ID returns
three tracks with the current server track names and an empty clip list
until the first document save.

Alternatively, send a complete JSON document to the same endpoint with a
fresh stable ID, for example a new UUID. A successful create returns the
whole document, HTTP 201 and a quoted `ETag`. A repeated ID returns 409
and never replaces the existing story. The following example assumes the
caller has a one-second personal recording registered as `take_1`.

```json
{
  "schemaVersion": 1,
  "project": {
    "id": "ad4505c9-c24a-45f1-9fbf-610fddbaa747",
    "name": "Harbor",
    "tracks": [
      {"id": "track-voice", "type": "voice", "name": "Narration"},
      {"id": "track-sfx", "type": "sfx", "name": "Foley"},
      {"id": "track-music", "type": "music", "name": "Music"}
    ],
    "clips": [
      {
        "id": "line-1", "trackId": "track-voice", "audioId": "take_1",
        "label": "Opening line", "start": 0.5, "offset": 0.125,
        "duration": 0.75, "sourceDuration": 1,
        "gain": 0.8, "fadeIn": 0.05, "fadeOut": 0.1
      }
    ]
  }
}
```

- `GET /v1/projects/{project_id}` returns the current document and its
  `ETag` to an Owner, Editor or Viewer. A Listener has no timeline access.
- With `X-Story-Edits: 1` and `X-Story-Merge: 1`, the browser sends one
  gesture to `POST /v1/projects/{project_id}/edits`. It includes the
  account and project guards and sends the exact quoted ETag in
  `X-Story-Base`. This permits the gateway to check intervening edits.
  Clients that verify renames also send `X-Story-Title-Merge: 1`.
  A strict client uses `If-Match` alone. Supplying both returns 412.
  Keep the original request and tag for retries. Check the echoed base,
  edit ID, committed revision, current document and current ETag. A retry
  can return the original receipt with a later document.
- A verified competing move returns 412 with `X-Story-Conflict: move`,
  the current document, ETag, role, original base and edit ID. It writes
  nothing and omits `X-Story-Edit-Revision`. Check the version again before
  choosing. Keeping the saved start needs no write. Choosing another start
  sends one new move with a fresh ID against the compared version.
- A 412 marked `X-Story-Conflict: edges` identifies opposing trim handles.
  The browser checks both edges against the original cut. It combines
  them automatically only if the resulting interval meets the minimum
  length and no later local timing gesture needs review. Crossed handles
  and `X-Story-Conflict: timing` show both complete cuts when they differ.
  Other unmarked 412 responses leave changes pending.
- A `setting` comparison covers the specified gain or fade. The
  `setting-return`, `move-return` and `timing-return` comparisons
  indicate that an intervening change was reversed. Recheck the
  compared version before sending another decision.
- A duration-only decision can use `trimEnd` to preserve a separate
  move. A complete cut uses one `timing` edit. Each of `before` and
  `after` contains exactly `start`, `offset` and `duration` in seconds.
  Use a fresh ID and set `baseRevision` to the revision in `X-Story-Base`.
  The gateway checks the original cut and any intervening changes before
  saving. A retry must repeat the same ID, body and quoted base.
- `PUT /v1/projects/{project_id}` replaces the document for an Owner or
  Editor. Send the exact current tag in `If-Match` and keep the ID unchanged.
  Only the Owner can change the project name. Keep the returned tag for the
  next edit. A missing tag returns 428. A stale one returns 412. Preserve
  the local edit and compare against a fresh GET before retrying.
- Project, track, clip and recording IDs use 1–64 ASCII letters, digits,
  underscores or hyphens. Track and clip IDs must each be unique within
  their list. Supply at least one track. Project names are limited to 160
  characters and track names to 80. Clip labels are shared text.
- Supply all fields shown. Times are seconds and gain is linear. Values
  must be finite and nonnegative. Each clip must have positive duration
  within its source. Long fades survive trimming. Unknown fields, duplicate
  keys and unsupported versions fail. Omit drafts, job state, browser keys,
  credentials and recording bytes. Both the request and the saved UTF-8
  JSON are limited to 1 MiB.
- `audioId` identifies the source used in `/v1/audio/{audioId}`. A writer
  can place a recording already attached to this story, their own private
  take for this story, or their own personal recording as a full account.
  Attaching it makes the full recording playable to project readers using
  `X-Story-Project`. Removing its last clip unlinks that recording from
  this timeline without deleting the file.
- Writes check the recorded length against a PCM WAV header and file size
  or complete Layer III frames. The WAV header must fit within 64 KiB and
  each MP3 within 64 MiB. These checks do not decode the audio. Opening a
  story checks its catalog links independently of local file availability.

The gateway commits the title, current document and recording links together.
If a stored timeline is unavailable, the Owner can still remove a member.

### Keeping recordings across edits

Each full save or track rename on a saved timeline preserves the previous
document, its revision number, the time it was replaced and one link per
distinct recording. Three clips from the same take need only one link
in that revision. The database prevents removal of a recording used by
any current or retained revision, even when history is parked.

Removing the last clip from one story ends playback through that story
for a Viewer. A second story using the same recording can still play it.
A historical link grants no direct access to the file. Account services
reject recording deletion, including requests from the creator. Keep
legacy services on separate storage.

### Keep and play an earlier performance

As the Owner, open a saved project online and choose **Version history**.
Wait for your edit to sync. Choose **Name** beside the version to keep,
enter a name such as *Original narrator*, then choose **Save name**.
Choose **Play** to hear that version even after replacing the voice.
Playback leaves the current timeline, private drafts and approved Listener
mix unchanged. It requires the original recordings and their saved
checksums. A missing or changed file prevents playback and restoration.

Choose **Restore** beside a past performance and confirm the change.
The title, tracks and clips become a new version. Current Editors and
Viewers regain access to the recordings used by that performance. Check
who has access before confirming. Memberships, permissions and private
drafts stay as they are. Listeners keep hearing their approved mix until
you or an authorized Editor change it.

To undo a restore, restore the version you replaced. Name it if you want
to keep it longer than 30 days. Names stay with their original versions.
If someone saves while you decide, review their changes before trying
again. If you lose the connection during a restore, reopen the project
and check the newest version before repeating the action.

The current version stays available. Each replaced version expires exactly
30 days (720 hours) after replacement, measured in server seconds. A name
keeps that version indefinitely. **Remove name** asks for confirmation.
It restores the original deadline, so a version older than 30 days can
disappear immediately. Naming a version does not copy its files. Keep
backups of the catalog and recordings together.

The server checks the deadline on playback. It removes expired snapshots
and their own recording links on the next history listing, name change
or saved replacement in that project. There is no periodic cleanup job.
It preserves the files, other projects' links, named versions and edit
receipts. An offline change that requires an expired comparison may need
manual reconciliation. Monitor catalog size, including dormant projects.

History requests use the signed-in Owner's session, `X-Story-Account`
and `X-Story-Project`. All POST requests require the configured HTTPS
origin. For naming and playback, send the selected row’s quoted
`version` in `If-Match`.

- `GET /v1/projects/{id}/versions` returns up to 20 saved versions, newest
  first. Each has a revision number, version tag, optional name and
  `supersededAt` in Unix seconds (null for current). When `more` is true,
  pass the last revision as the exclusive `before` cursor.
- `POST /v1/projects/{id}/versions/{revision}/name` takes JSON strings
  `name` and `previousName`. Use an empty string for an absent name.
  Names are 1–80 characters after trimming. Success returns 204.
  A conflicting rename returns 409. Refresh before trying again.
- `POST /v1/projects/{id}/versions/{revision}/play` takes an empty body.
  It returns a private stereo WAV, `X-Story-Version` and
  `X-Story-Mix-SHA256`. It cannot authorize publication. An expired
  version returns 404. An unavailable recording returns 422.
- `POST /v1/projects/{id}/versions/{revision}/restore` takes an empty
  body, the **current** tag in `If-Match` and the **earlier** tag in
  `X-Story-Version`. Success returns 200 with the restored document,
  a new `ETag` and the earlier tag in `X-Story-Version`. Missing tags
  return 428, stale selections 409 and expired versions 404. Missing or
  changed audio returns 422. There is no automatic retry.

### Render a private mix of the saved timeline

The Owner and Editors who have the project's `approveMix` grant can
request a stereo WAV from the gateway. Sign in, open the project and
keep its exact quoted `ETag`. Send an empty `POST /v1/projects/{id}/mix`
with the session cookie, the configured `Origin`, `X-Story-Account`,
`X-Story-Project` and that tag in `If-Match`. Use the usual `/api` prefix
through the browser proxy. This endpoint accepts no query, range or
timeline in the request.

The selected revision remains fixed if someone saves another edit
during rendering. The gateway rechecks the session and permission
before returning the WAV. Check `X-Story-Version` against the requested
tag and `X-Story-Mix-SHA256` against the complete response bytes.
The response is private and uncached. Rendering creates no recording
in the library and changes nothing for Listeners.

- A missing tag returns 428. A stale tag returns 412. Reopen the
  project to select the current revision.
- If a source is missing, damaged or lacks a saved checksum, a 422
  response identifies the affected `audioId`. Restore that recording
  before retrying. An empty timeline or a mix beyond the processing
  limits also returns 422. No partial audio is sent.
- One mix can run per gateway process. A second authorized request
  returns 429 while it is busy. Other people can keep editing.

The output is 44.1 kHz, two-channel, signed 16-bit PCM. Mono plays
equally on both sides. The server preserves gaps, applies linear
clip gains and fades, and checks the final sum across both channels.
When the sum would overload, one gain adjustment brings the highest
peak to −1 dBFS across the entire mix. Quieter mixes keep their levels.
The editor checks decoded clips before scheduling playback and protects
the louder result when browsers disagree on the last frame of a trim.
Browser resampling can produce different peaks from the server. The player
mixes quad and 5.1 sources down to stereo and uses the first two channels
for other wider layouts. Clip settings and source recordings stay unchanged.
To replace a previously clipped approval, preview and approve a new mix.

On the server, fades that are too long shrink in proportion. The converter
treats samples beyond the selected cuts as silence. The server supports
mono or stereo PCM
WAVs at up to 192 kHz with 8, 16, 24 or 32 bits per sample and MP3 files
decoded with local FFmpeg. The gateway image includes FFmpeg. A local
Python installation needs it on PATH to mix MP3 recordings.

Allow temporary disk space for one verified source copy and its
decoded audio. A mix can span up to ten minutes, with at most 2,048
clips, one hour of summed clip durations, 256 distinct recordings and
512 MiB of total source data. MP3 decoding has a 60-second timeout
per recording and a 256 MiB decoded file limit.

### Approve, replace or withdraw a Listener mix

Open a saved project online as the Owner or an Editor with the
individual **mix approval** grant. In **Listener mix**, choose
**Preview version** and listen using the audio controls. Check the
version on the approval button. If the timeline changes, the player
keeps the audio you previewed and the editor shows the newer version.
Choose **Approve version** to approve those exact bytes, or preview
the newer saved version instead. Check the entire performance before
sharing it.

Listeners keep hearing the last approved version during a new preview.
If a source is missing or saving the replacement fails, the previous
approval stays in place. A successful approval switches to the new
recording in a single transaction.

To stop sharing immediately, choose **Withdraw version** for the version
shown. This works even if a replacement is still rendering or a source
is missing. It stops new playback requests without changing membership,
the saved story or the recordings used to edit it. An open player stops
when it next checks access. A withdrawal cannot recall delivered audio.
To share again, preview and approve a version.

The panel shows the approved version. A newer preview by the same
account on another device supersedes its previous preview for that
project. Approval and withdrawal invalidate all stored previews of that
project. If another approver acts first, check the current status before
trying again. After an interrupted approval or withdrawal, use **Refresh
approval** if shown or reopen the project to check the result.

The following requests use the same session and project headers as the
private render. All POST requests require the configured Origin and
an empty body. Prefix paths with `/api` through the proxy. When an
approval is in effect, successful status, preview and approval responses
also return `X-Story-Approval-Tag`. This opaque quoted tag identifies
one approval. It changes even if the same version is approved again.

- `GET /v1/projects/{id}/mix/approval` returns `approved` as null or
  a receipt containing the quoted `version` and the WAV's `sha256`.
  Only approvers can read it. This checks approval metadata only.
- `POST /v1/projects/{id}/mix/preview` takes the saved tag in
  `If-Match` and returns the complete private WAV, `X-Story-Version`,
  `X-Story-Mix-SHA256` and `X-Story-Mix-Preview`. When a mix is already
  approved, `X-Story-Approved-Version` gives its tag. Verify the returned
  version and WAV digest before allowing approval.
- `POST /v1/projects/{id}/mix/approve` takes the previewed version in
  `If-Match` plus the preview ID and SHA-256 in their original headers.
  The gateway checks the current grant, session, selected version and
  stored audio, then saves the approved WAV and returns its receipt in
  `approved`. It never renders again. A superseded, mismatched or consumed
  preview returns 409. A lost grant returns 403.
- `POST /v1/projects/{id}/mix/withdraw` takes the exact approval tag in
  `If-Match`, without a preview ID or waveform digest. A successful
  withdrawal returns `{"approved":null}`. A missing tag returns 428.
  A malformed tag returns 400. A stale tag or absent approval returns
  409. A lost grant returns 403. A stale request cannot withdraw an
  intervening approval.

### Listen to the approved performance

In **Projects**, choose **Shared**. As a Listener, choose **Listen** on
the story, then use the audio controls to play or seek. If nobody has
approved a recording yet, check again later. You can also listen from the
project's access panel. The player needs an online session. It checks
access and the approved recording again while open. Close the player to
release the audio.

All four roles can request the approved performance. Send the session
cookie and the exact `X-Story-Account` and `X-Story-Project` headers.
Both GET requests take no query, body or byte range. Prefix these paths
with `/api` through the proxy.

- `/v1/projects/{id}/mix/listen/status` returns `mix` as null or an
  object containing only `sha256`. This checks the approval record
  without reading the WAV.
- `/v1/projects/{id}/mix/listen` returns the complete approved stereo WAV
  with `X-Story-Mix-SHA256` and `Cache-Control: no-store`. The server
  verifies the audio, then rechecks membership and the approval. It
  returns 404 before approval, 409 if the approval changed during
  verification, 429 when both verification slots are busy or 503 if
  the audio fails verification. Reopen the player to retry.

The player verifies the WAV before playing it and keeps it out of
offline projects and the editor cache. Changing access prevents new
requests. It cannot recall bytes already delivered to someone.

### Project roles

Each project has one Owner. A full account or administrator can still be
a Listener on another person's story. Administrator status alone gives no
access to that story.

| Role | Actions in the project panel |
| --- | --- |
| Owner | See and rename tracks, list members, change roles and remove members |
| Editor | See and rename tracks, including as a guest |
| Viewer | Read track names |
| Listener | Play the approved mix |

All four roles can listen from the project panel. Listeners receive no
track names or member list. Only the Owner sees member logins.

Open a project to see the current role. Use **Refresh access** to check
again after someone changes your access. To rename a track, enter a name
of 1–80 characters and use its Rename button. Owners can select a role for
each member or confirm removal. Changing a role or removing a member also
cancels earlier pending invitations for that login on this project. The
person's other memberships and account stay in place.

The gateway checks the session and current project role together on every
request. `GET /v1/projects/{project_id}/access` returns the permitted
details. The sibling `tracks` and `members` routes support `GET` and
`POST` and independently check access. A write includes the previous
track name or role. If that value has changed, the server returns 409 and
the panel refreshes without replaying the write. A removed member loses
online access on the next request. An already visible page can still show
what it previously received.

### Individual Editor permissions

In **Server → Account → Invitations**, select a project and open **Project
permissions**. The Owner controls three permissions separately for each
Editor on that project. Each starts off for a new Editor.

| Permission | Who can receive it | What it covers |
| --- | --- | --- |
| Mix approval | Any Editor | Approve or withdraw the Listener mix |
| Offline access | Any Editor | Download the project for offline editing |
| Independent copy | An Editor with a full account | Make a private, independent copy |

Editors can refresh this panel to see their current permissions. The Owner
has those three permissions on their own story. None gives permission to
use another person's cloned voice.

For a registered voice sample, the sample owner controls permission for
each Editor and story. The sample owner can be outside the project.

1. The Editor copies the **Editor reference** from that project's permissions
   and shares it privately with the sample owner. It identifies the story and
   account. It does not sign anyone in or provide access by itself.
2. The sample owner signs in, opens **Voice permissions** on the Invitations
   page and enters the reference for the chosen sample. Verify the reference
   with the Editor before granting access. This view shows sample labels and
   references without disclosing story titles or membership lists.
3. The Editor refreshes project permissions to see the approved voice ID.
   The sample owner can revoke that specific approval without disturbing
   other voices, stories or permissions.

The project Owner can use their own samples. Editors require a grant even
for a sample they own. A demotion or removal ends every individual grant
received on that story. Rejoining or returning to Editor starts with none.

Mix approval still needs integration. Existing samples
require separate registration.

The gateway serves `GET` and `POST` at `/v1/projects/{project_id}/permissions`
and `/v1/voice-permissions`. Each write sets one permission explicitly.
Only the sample owner sees the original voice label. The Editor receives
catalog IDs without the sample files or storage names.

### Recording access in account mode

Configure the gateway and workers together. With both account variables
absent the existing shared-key behavior applies. **Never run a legacy
service against the private media volume**, including during rollback.
Stop access first, keep the catalog and files together, and use a separate
data directory for legacy operation. An incomplete configuration or an
older catalog blocks private media access.

- The editor checks the same-origin session before starting. Only an
  installation reporting accounts disabled (404) uses a saved key or
  custom API host. Account mode uses the browser session through
  `/api`, skips the old audio cache and requests fresh playback bytes.
  A stale `X-Story-Account` fails if another tab switched users.
- The gateway issues a single-use, 30-second ticket per internal request
  to `/_story/v1/…`. Workers check the ticket against the method, route,
  query and live session. Health probes can request model discovery only.
  Keep internal HTTP traffic private and exclude credentials, cookies
  and `X-Story-Relay` from logs. The service key cannot unlock these
  account routes. The gateway handles sign-in.
- Without `X-Story-Project`, full accounts can generate personal takes.
  With this header the server checks the project and allows an Owner or
  Editor to generate and manage their own jobs in that project. Personal
  and service-key job history stays in memory. An unplaced take stays private to
  its creator within its original scope. Removal blocks new requests
  for that project, even with the recording ID.
- A project recording becomes readable by an Owner, Editor or Viewer
  only when explicitly attached to that timeline. The editor sends the
  open story's ID in `X-Story-Project` when playing those recordings.
  Listeners receive the approved mix separately. The server refuses unregistered files,
  global storage reports and recording or sample deletion in account mode.
- Full accounts can upload voice samples. Their names appear only in
  the uploader's library. Provider discovery omits clone and remote voice
  lists. For project speech, send `voice_id` as `clone:` followed by the
  32-character lowercase catalog ID from the current permissions response,
  with `provider` set to `chatterbox`. Older clients can still request an
  authorized source ID. Supply a single voice choice. The model service
  checks ownership or the individual project grant on submission and
  again immediately before synthesis. A changed or missing reference
  fails the job. Withdrawal stops future synthesis, including queued lines.
  It leaves work already in synthesis and existing recordings alone.
  Keep the media volume private and protect it from other writers. A
  digest taken when the request arrives cannot detect earlier replacement.

### Retrying project generation through the API

Before the first POST to `/v1/audio/speech`, `/v1/audio/music` or
`/v1/audio/sfx`, save a fresh UUID with the requested inputs. Alongside
the signed-in session, `X-Story-Account` and `X-Story-Project`, send it as
`X-Story-Request: 723e9a1b-4159-42d2-bb58-cd645cec78e1`. Configure proxies
to preserve this header. A duplicate or malformed header returns 400.
If omitted, the server creates an ID and includes it as `request_id` in
the job. Losing that first reply makes a blind retry unsafe.

After a timeout, repeat the same inputs with the same UUID, account and
project. The server returns the recorded job without dispatching it again.
Changing the resolved inputs, provider or service for that UUID returns 409.
If a receipt is unavailable (503), check `GET /v1/jobs` or
`GET /v1/jobs/{id}` in the same scope. Use a new UUID only for an
intentional new attempt, including after failure or cancellation.

The catalog keeps an input digest, the job outcome and, from version 14,
the submitted prompt for a completed project take. Protect the whole
data directory and its backups. Audio metadata files may contain
prompt text. Health counters describe the current process only.

Restarting just the gateway leaves generation running. On a model-service
restart with catalog 15, a job whose worker has exited returns `error`
and **Generation interrupted by a service restart.** It retains its request
ID, has no recording and cannot restart itself. When the old worker is
still active during startup, the replacement rechecks those live jobs
every ten seconds until they finish or the lock is released. An active job
has no age limit. A fresh generation requires an explicit new request.
Earlier catalog versions can leave interrupted requests queued or running.

Reopen the original project and check **Private takes** for completed work.
Use the scoped jobs API to confirm a request after a long disconnection.
A recording becomes a take only when its catalog transaction commits.
Crashes before that point can leave unregistered audio or an empty lock
file on disk. The service neither publishes those bytes nor deletes them
automatically.

## Status

The latest release is the newest versioned section of
[CHANGELOG.md](CHANGELOG.md); anything under `[Unreleased]` is on `main` but
not yet released. 0.3.0 is the unified final version of this work; the 0.3.z releases after it
correct and add documentation and tooling. [HANDOFF.md](HANDOFF.md) has the
current state and what comes next.

**Implemented and tested without a GPU:**
- Generation for all three track types behind one provider interface.
- A gateway that makes topology a compose decision.
- Per-capability health and readiness.
- The job queue, silent-output detection and optional API-key auth.
- Timeline placement, trim, playback with Stop, and gain and fades.
- CI on every pull request.

**Not yet proven on the hardware:** nothing has run on the RTX 5090. The model
loads, VRAM use and audio quality are unverified until
`scripts/smoke_gpu.py` passes on the VM.

**Not built yet:**
- Mixdown and export.
- Recovering offline edits when the original base or the history
  needed to verify it is missing.
- Undo.
- The planned LLM director (see [docs/plan.md](docs/plan.md)).

## Contributing

Branches, commits, PRs, versioning and releases are described in
[docs/git-workflow.md](docs/git-workflow.md). Coding agents start at
[AGENTS.md](AGENTS.md).
