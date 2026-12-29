#!/usr/bin/env python3
"""Verify one native checkpoint set. Only --download contacts Hugging Face.

Use a new destination in an existing private directory. After interruption,
repeat with --download --resume to reuse completed, verified files. A partial
file restarts at byte zero. Run separately from the offline model processes.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import shutil
import signal
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote, urljoin, urlsplit

BACKEND = Path(__file__).resolve().parents[1] / "backend"
sys.path.insert(0, str(BACKEND))

from app.providers.native_files import (  # noqa: E402
    check_directory,
    check_stream,
    read_manifest,
    verified_subset,
    verify_files,
)

MANIFESTS = {
    name: BACKEND / "app" / "providers" / f"{name}_native_weights.json"
    for name in ("acestep", "chatterbox", "moss")
}
RESERVE = 25 * 2**30
CDNS = {"us.aws.cdn.hf.co", "cas-bridge.xethub.hf.co", "cdn-lfs.huggingface.co", "cdn-lfs.hf.co", "cdn-lfs-us-1.hf.co"}


def transfer(doc: dict, entry: dict, output) -> None:
    repo, rev, path = doc["repository"], doc["revision"], entry["path"]
    url = f"https://huggingface.co/{repo}/resolve/{rev}/{path}"
    # The original ACE-Step organization now redirects to ACE-Music.
    # Accept only the identical path and pinned commit across this move.
    allowed = set()
    if repo == "ACE-Step/Ace-Step1.5":
        repo = "ACE-Music/Ace-Step1.5"
        allowed.add(f"/{repo}/resolve/{rev}/{path}")
    for suffix in (path, quote(path, safe="")):
        allowed.add(f"/api/resolve-cache/models/{repo}/{rev}/{suffix}")
    # The Hub redirects Git objects to its cache and large files to signed CDN
    # URLs. Never inherit proxy credentials, .netrc, Hub tokens or cookies.
    for hop in range(4):
        target = urlsplit(url)
        if (target.scheme != "https" or target.fragment or
                (hop and target.netloc not in CDNS and
                 (target.netloc != "huggingface.co" or target.path not in allowed))):
            raise RuntimeError("unapproved download redirect")
        connection = http.client.HTTPSConnection(target.netloc, timeout=60)
        try:
            connection.request("GET", target.path + ("?" + target.query if target.query else ""))
            with connection.getresponse() as response:
                if response.status == 200:
                    check_stream(response, entry, output)
                    return
                location = response.headers.get("Location")
                if response.status not in (301, 302, 303, 307, 308) or not location:
                    raise RuntimeError(f"public download failed (HTTP {response.status})")
                url = urljoin(url, location)
        finally:
            connection.close()
    raise RuntimeError("too many download redirects")


def check_space(directory: Path, pending: int) -> None:
    if shutil.disk_usage(directory).free < RESERVE + pending:
        raise RuntimeError("insufficient space to preserve the 25 GiB reserve")


def download(root: Path, doc: dict, resume: bool) -> None:
    check_directory(root.parent)
    if resume:
        complete = verified_subset(root, doc, allow_missing=True)
    else:
        check_space(root.parent, doc["total_bytes"])
        try:
            root.mkdir(mode=0o700)
        except FileExistsError:
            raise RuntimeError("choose a new destination or explicitly resume") from None
        complete = set()

    missing = [entry for entry in doc["files"] if entry["path"] not in complete]
    pending = sum(entry["bytes"] for entry in missing)
    for index, entry in enumerate(missing, 1):
        check_space(root, pending)
        print(f"Downloading {index}/{len(missing)} ({entry['bytes']} bytes)", file=sys.stderr, flush=True)
        target = root / entry["path"]
        # Keep temporary files outside the model tree. A hard link publishes
        # verified bytes atomically and fails if the destination already exists.
        with tempfile.NamedTemporaryFile(dir=root.parent) as output:
            transfer(doc, entry, output)
            output.flush()
            os.fsync(output.fileno())
            pending -= entry["bytes"]
            check_space(root, pending)
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            check_directory(target.parent)
            os.link(output.name, target)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("provider", choices=MANIFESTS)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--download", action="store_true", help="fetch public files into a new directory")
    parser.add_argument("--resume", action="store_true", help="verify and reuse completed downloads")
    args = parser.parse_args(argv)
    if args.resume and not args.download:
        parser.error("--resume requires --download")
    manifest = MANIFESTS[args.provider]
    try:
        if args.download:
            download(args.destination, read_manifest(manifest), args.resume)
        print(json.dumps(verify_files(args.destination, manifest)))
        return 0
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
    except (OSError, ValueError, http.client.HTTPException):
        # Network exceptions may contain a full signed URL or a local path.
        print("Unable to read or stage native weights", file=sys.stderr)
    return 1


def timeout(_signal, _frame):
    raise TimeoutError


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(2 * 60 * 60)
    sys.exit(main())
