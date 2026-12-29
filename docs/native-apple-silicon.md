# Story Theater on Apple Silicon

Use **Projects** to keep timelines, private drafts and recordings between
launches. This is the full account app with the regular gateway and web
editor. It listens on this Mac only. Other devices cannot connect. The
optional [studio](#use-the-prepared-studio) has a temporary timeline.

The app runs one model at a time. Each take gets a new process so MLX and
PyTorch can use independent versions and return their memory when the take
ends. [Stage the models and web build](#stage-a-new-mac) once before starting.
If the model environments live in a different checkout, point `--resources`
at the absolute path of that checkout.

## Start the full app

### Mac window

Use macOS 14 or newer on Apple Silicon, with Xcode or the Swift command line
tools. From the application checkout, build the editor and its local WebKit
window. The build uses local ad hoc signing. It refuses to overwrite an
unrecognized bundle.

```sh
npm --prefix frontend run build
macos/build.sh
library="$HOME/Library/Application Support/Story Theater"
mkdir -p -m 700 "$library"
backend/.venv/bin/python -IB scripts/native_mac.py --resources "$PWD" \
  --data "$library/Projects" --initialize
```

Use `--initialize` only once. Choose a new login with 1–64 ASCII letters,
digits, dots, underscores or hyphens. Enter a password of 15–128 characters
twice at the hidden prompts. The first account has administrator privileges.
Keep the password in your password manager. Sign in inside the window.
There is no default password, web setup endpoint or password recovery flow.

On subsequent launches use the same path and port without `--initialize`.

```sh
backend/.venv/bin/python -IB scripts/native_mac.py --resources "$PWD" \
  --data "$HOME/Library/Application Support/Story Theater/Projects"
```

The local window uses `https://127.0.0.1:8743` by default. It checks a
fresh server certificate for this address on each launch. The private
key is removed after server startup. The helper makes no change to system
trust or your browser settings. WebKit keeps a separate profile per library.
Do not remove the profile if you have unsynced offline edits.

Keep Terminal open while generating. Close the window and press Return in
Terminal to open it again while the service is running. Closing the window
lets accepted jobs finish. Wait for your timeline and private drafts to save,
then close the window before pressing Control-C in Terminal. Control-C stops
the server, interrupts running work and closes the window without its usual
save warning.

### Browser with a trusted certificate

Alternatively, use `scripts/native_projects.py` with a certificate valid for
the IP address `127.0.0.1` and trusted by your browser. The PEM key must be
a private, user-owned regular file with mode 0600. Keep it outside the checkout.
Do not bypass certificate warnings. Set `STORY_CERT` and `STORY_KEY` to file
paths. Choose a dedicated browser profile and the same port on every launch.
Use `--initialize` for a new library only.

```sh
backend/.venv/bin/python -IB scripts/native_projects.py --resources "$PWD" \
  --data "$HOME/Library/Application Support/Story Theater/Projects" \
  --cert "$STORY_CERT" --key "$STORY_KEY" --port 8743 --open
```

### Make a story

1. In **Projects**, choose **New project**, give it a title and open it.
2. In **Private drafts**, choose Music, Dialogue or Sound effects. Leave
   Model preference blank for the local default. Music accepts 5–30 whole
   seconds in saved drafts, effects 1–30. Each accepts up to 800 characters.
   Dialogue uses the built-in English voice and accepts up to 350 characters.
   A longer draft can still be saved. Clear a saved clone preference before
   using the Mac voice.
3. Choose **Generate private take**. You can leave the editor while the
   service works. Reopen the same project as the same user and refresh
   **Private takes**. Place the result on the timeline to share it with
   other project members. Placement also shares the prompt.
4. Wait for the save indicator. Reopen through **Projects**. Preview the
   version before approving a Listener mix. [Project roles and offline
   access](../README.md) follow the normal account rules. Generation requires
   the running server even when a project is downloaded.

The launcher creates a dedicated catalog under `private/` and recordings
under `media/` inside the specified directory. Use a new, local path with an
owned parent that other users cannot write to. Keep that directory, its
hidden marker and its files together. Each library is bound to its original
catalog, media directories and port. A missing database, foreign directory,
old schema or second launcher fails closed. Never point this command at a
live installation, an unverified backup or the account-free studio folder.
Existing audio and accounts are not imported. Make separate, verified backups
using the documented administrator procedure.

## Use the prepared studio

Run this from the application checkout after staging the runtimes and files.

```sh
backend/.venv/bin/python -IB scripts/native_studio.py --resources "$PWD" --open
```

1. In **Music**, describe an original instrumental. Choose a length from 5 through 30
   seconds. Fractional lengths work too. Try “Soft brushed drums and a repeating pizzicato
   pattern, bright and playful, no vocals.”
2. In **Voice**, choose the default English voice. Keep the text under 351
   characters. The studio has no voice upload or cloning route.
3. In **SFX**, describe a sound, its setting and distance from the microphone.
   Start with three seconds. The maximum is 30 seconds. Allow about four
   to five minutes per effect at the default 100 steps on a 32 GiB M1 Max.
4. Place and trim the takes. Listen before closing. The account-free timeline
   resets on reload. WAV files and JSON sidecars containing prompts stay in
   `data/native-studio/audio` unless `--data` selects another private store.
5. Press **Control-C** in the launching terminal to stop the service. Keep it
   running while a job is in progress.

To reduce startup requirements, choose a comma-separated subset with
`--providers acestep,chatterbox,moss-sfx-mlx`. A missing required runtime
prevents readiness. The studio always binds to 127.0.0.1 and limits API routes.
Use a trusted local account. Loopback access does not authenticate other
programs running on the Mac. Never expose this launcher through a network
proxy. Use a separate empty directory for `--data`, never a live account
catalog or imported project store.

## What runs

| Model | Inference and output | Pinned files |
| --- | --- | --- |
| ACE-Step 1.5 Turbo | [ACE Music staged MLX](https://github.com/ACE-Music/ACE-Music-V1-Flash/blob/d97b8501184b23875ed4c2020cc124cb450aef24/acemusic/backend/step15/mlx.py), 8 steps, stereo 48 kHz | [14 files](../backend/app/providers/acestep_native_weights.json) |
| Chatterbox 0.1.7 | [T3 and S3Gen](https://huggingface.co/ResembleAI/chatterbox/tree/5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18) on PyTorch MPS, Perth watermark on CPU, mono 24 kHz | [5 files](../backend/app/providers/chatterbox_native_weights.json) |
| MOSS-SoundEffect v2.0 | [4-bit checkpoint](https://huggingface.co/mlx-community/MOSS-SoundEffect-v2.0-4bit/tree/51d53e8b51bb5f7eff1ac28ca6faf8d14557dfcb) and [MLX implementation](https://github.com/xocialize/moss-soundeffect-mlx/tree/4e8e3e36d4d9c991d16a3e65a4b7099d406b9ed8), mono 48 kHz | [15 files](../backend/app/providers/moss_native_weights.json) |

Music uses the official VAE and Qwen3 embedding model without a planning
language model. Turbo sometimes finishes early on short prompts. The worker
rounds up to a whole second and requests ten additional seconds of original
music. It keeps the requested number of frames and applies a 5 ms entrance
and 200 ms ending fade. It never pads with silence or repeats a clip. The MLX
text tower is released before diffusion, and the diffusion weights are
released before decoding.

The Chatterbox worker sets PyTorch’s MPS low watermark ratio to 0.15 before
loading Torch. This helps the allocator reclaim cached buffers during longer
speech. The hard limit and the studio’s system memory checks stay in place.

MOSS is an additional Mac provider. The gated Stable Audio 3 model is
unchanged. For short sounds, the five-second diffusion window sometimes
produced silence or a distorted rumble. The worker uses the model's full
30-second window for every take. It conditions on the requested length
and returns only those samples, rounded to tenths of a second. Overlapping
decoder blocks bound memory usage. A short effect can take as long to
generate as a 30-second one.

The worker rejects effects with an RMS or standard deviation below 0.001
of full scale. On an unseeded MOSS request,
the studio will try one fresh seed if the worker reports a silent take.
Both attempts share the same time and swap limits. The account-free studio shows the number of retries in
`execution.silent_retries` for the last successful job. Signed-in discovery
omits per-take diagnostics. An explicit seed always gets one attempt. If a sound is still missing,
describe a clear action, such as “A heavy wooden door creaks, then the latch
clicks shut, close to the microphone.”

On a 32 GiB M1 Max, test instrumentals lasted 8.5, 10 and 30 seconds.
The same Mac produced English speech, a three-second effect and 30 seconds
of ambience. Runtime and quality vary with the prompt,
seed and other applications. These observations do not establish RTX 5090
performance, Stable Audio 3 output, consent, clone permissions or human
listening acceptance.

## Stage a new Mac

Skip this section on a prepared Mac. The initial downloads total about
15.9 GB of model files plus Python and frontend packages. The fetcher
reserves 25 GiB free on the model filesystem. Check free space and memory
pressure before starting. Use native arm64 Python 3.12 and 3.11, uv, and a
supported Node version from the [setup notes](../AGENTS.md). The following
commands assume a fresh checkout with a new directory for each runtime.
They require network access to the pinned public sources and packages.

```sh
set -e
umask 077
test "$(uname -m)" = arm64
scripts/bootstrap.sh
npm --prefix frontend run build
mkdir -p backend/venv backend/models/acestep-native
wheels="$(mktemp -d)"
python3.12 -IB scripts/build_native_wheels.py ace --download --out "$wheels"
python3.12 -IB scripts/build_native_wheels.py moss --download --out "$wheels"

uv venv --no-project --python 3.12 backend/venv/acestep-mlx
uv venv --no-project --python 3.11 backend/venv/chatterbox-native
uv venv --no-project --python 3.12 backend/venv/moss-native
ace=backend/venv/acestep-mlx/bin/python
voice=backend/venv/chatterbox-native/bin/python
sfx=backend/venv/moss-native/bin/python

uv pip install --python "$ace" --only-binary :all: --require-hashes -r profiles/native-ace-mlx-requirements.lock
uv pip install --python "$voice" --only-binary :all: --require-hashes -r profiles/native-chatterbox-requirements.lock
uv pip install --python "$sfx" --only-binary :all: --require-hashes -r profiles/native-moss-requirements.lock
uv pip install --python "$ace" --no-index --no-deps "$wheels/acemusic-0.4.3-py3-none-any.whl"
uv pip install --python "$sfx" --no-index --no-deps "$wheels/moss_sfx_mlx-0.1.0-py3-none-any.whl"
uv pip check --python "$ace"
uv pip check --python "$voice"
uv pip check --python "$sfx"

python3.12 -IB scripts/fetch_native_weights.py acestep backend/models/acestep-native/checkpoints --download
python3.12 -IB scripts/fetch_native_weights.py chatterbox backend/models/chatterbox-native --download
python3.12 -IB scripts/fetch_native_weights.py moss backend/models/moss-native --download
```

The fetcher refuses an existing destination unless
you specify `--resume` with `--download`. Resume verifies complete files and
restarts a partial file. Omit both flags to verify an existing tree offline.
Do not add code or alternate weights to a verified tree. The verifier checks
the complete inventory, file sizes and content digests.

The wheel builder accepts `--source PATH` instead of `--download` for a local
ACE Music source tree or MOSS source archive. It uses the pinned source
receipts in `profiles/` and will only write a wheel matching the recorded
digest. The local ACE wheel supports this decoder only. Never install these
three dependency sets into the shared API environment.

## Verify locally

On a prepared Mac, run the following checks after building the window.
They use isolated fixtures. The last command starts the actual local service
with your existing library, including normal interrupted-job recovery. It
checks the sign-in page without entering credentials or submitting a job.

```sh
for test in window shell build profile
do
  backend/.venv/bin/python -IB "macos/test_$test.py" || break
done
backend/.venv/bin/python -IB scripts/native_mac.py --resources "$PWD" \
  --data "$HOME/Library/Application Support/Story Theater/Projects" --probe
```

Run each probe separately from the base checkout. It refuses to reuse output
directories. The probe runs an original prompt, checks the selected devices,
reads back the WAV, and stores a digest, allocation and timing report.
Use private storage for logs, prompts and audio.

```sh
runs="$(mktemp -d)"
for model in acestep chatterbox moss-sfx-mlx
do
  backend/.venv/bin/python -IB scripts/probe_native.py "$model" --resources "$PWD" --output "$runs/$model" || break
done
backend/.venv/bin/python -IB scripts/verify_native_wav.py "$runs/acestep/take.wav" --seconds 10 --music
```

The optional `--music` check measures DC-removed energy in 100 ms windows.
It can flag an intentional long pause. It does not judge composition quality.
A successful `passed.json` documents one take. A ready server alone does
not prove synthesis.

For a browser check, install Playwright in a separate tools directory with
the desired Chromium or WebKit engine. Launch a disposable studio with
`--data "$(mktemp -d)"`. Supply the printed studio URL, including the trailing
slash, to the following command. Each invocation runs a fresh generation.
The browser decodes the downloaded WAV and plays the trimmed clip into a
zero-gain sink. It checks Stop and the cached bytes after reload.

```sh
NODE_PATH="$PLAYWRIGHT_TOOLS/node_modules" node scripts/test_native_editor.cjs "$STUDIO_URL" \
  --engine chromium --capability music --provider acestep --seconds 10 --timeout-ms 950000
```

### If a run stops

- Let other GPU work finish if macOS reports elevated memory pressure.
  The worker stops on critical pressure, sustained warnings, a process RSS
  above 21 GiB, a system swap increase over 2 GiB or a 15-minute timeout.
  It never stops another application's process.
- Use the individual probe to identify a missing library, model file or
  silent result. Wait for a failed model load to cool down before retrying.
- The studio disables automatic cloud use, stub generation and the PyTorch
  MPS CPU fallback. The Mac profiles leave Docker, CUDA pins and all
  release operations unchanged.
