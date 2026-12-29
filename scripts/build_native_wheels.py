#!/usr/bin/env python3
"""Rebuild the pinned Python 3.12 native wheels without executing upstream code.

--source takes the ACE repository root or the MOSS codeload tar.gz file.
Only --download contacts GitHub. No build backend, installer or model is run.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import io
import json
import re
import tarfile
import zipfile
from pathlib import Path

PROFILES = Path(__file__).resolve().parents[1] / "profiles"
ACE = "ACE-Music/ACE-Music-V1-Flash"
MOSS = "xocialize/moss-soundeffect-mlx"
PINS = {
    "ace": (ACE, "d97b8501184b23875ed4c2020cc124cb450aef24", "native-ace-mlx-requirements"),
    "moss": (MOSS, "4e8e3e36d4d9c991d16a3e65a4b7099d406b9ed8", "native-moss-source"),
}


def verify(data: bytes, digest: str) -> None:
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("unexpected SHA-256 digest")


def profile(name: str) -> dict:
    repo, revision, stem = PINS[name]
    doc = json.loads((PROFILES / f"{stem}.json").read_bytes())
    if (doc["repository"], doc["revision"]) != (repo, revision):
        raise ValueError("unexpected repository or revision")
    expected = f"{doc['distribution'].replace('-', '_')}-{doc['version']}-py3-none-any.whl"
    if doc["wheel"] != expected or not re.fullmatch(r"[\w.-]+\.whl", expected):
        raise ValueError("unexpected wheel name")
    lock = "native-moss-requirements.lock" if name == "moss" else stem + ".lock"
    verify((PROFILES / lock).read_bytes(), doc["requirements_sha256"])
    return doc


def read(source: Path | None, host: str, path: str, limit: int) -> bytes:
    if source is not None:
        if source.is_symlink() or not source.is_file():
            raise ValueError("expected regular source file")
        with source.open("rb") as stream:
            data = stream.read(limit + 1)
    else:
        # No redirects, user credentials, proxy configuration or network fallback.
        connection = http.client.HTTPSConnection(host, timeout=180)
        try:
            connection.request("GET", path)
            with connection.getresponse() as response:
                if response.status != 200:
                    raise ValueError(f"public source returned HTTP {response.status}")
                data = response.read(limit + 1)
        finally:
            connection.close()
    if len(data) > limit:
        raise ValueError("source exceeds byte limit")
    return data


def wheel(files: dict[str, bytes], info: str, *, moss: bool) -> bytes:
    # Match both original builders' entry order, modes, compression and fixed date.
    record = []
    for name, data in files.items():
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
        record.append(f"{name},sha256={digest},{len(data)}")
    key = info + "/RECORD"
    files[key] = "\n".join([*record, f"{key},,", ""]).encode()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        for name in (files if moss else sorted(files)):
            entry = zipfile.ZipInfo(name, (2024, 1, 1, 0, 0, 0))
            entry.create_system = 3
            mode = 0o644
            if moss:
                entry.compress_type = zipfile.ZIP_DEFLATED
                mode = {"RECORD": 0o664, "METADATA": 0o644}.get(Path(name).name, 0o600)
            entry.external_attr = (0o100000 | mode) << 16
            archive.writestr(entry, files[name])
    return buf.getvalue()


def ace_wheel(doc: dict, source: Path | None) -> bytes:
    hashes = doc["source_files_sha256"] | {"pyproject.toml": doc["source_pyproject_sha256"]}
    allowed = {"LICENSE", "pyproject.toml", "acemusic/data/step15_dit.json", "acemusic/data/addons.json"}
    for name in hashes:
        if name not in allowed and not re.fullmatch(r"acemusic/(?:\w+/)*\w+\.py", name):
            raise ValueError("unapproved ACE source path")
    files = {}
    for name, digest in hashes.items():
        local = source / name if source is not None else None
        if local is not None and not local.resolve().is_relative_to(source.resolve()):
            raise ValueError("source path outside checkout")
        data = read(local, "raw.githubusercontent.com", f"/{ACE}/{doc['revision']}/{name}", 500_000)
        verify(data, digest)
        files[name] = data
    del files["pyproject.toml"]
    info = "acemusic-0.4.3.dist-info"
    files[info + "/licenses/LICENSE"] = files.pop("LICENSE")
    files[info + "/WHEEL"] = (
        b"Wheel-Version: 1.0\nGenerator: local-ace-staging\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
    )
    metadata = [
        "Metadata-Version: 2.4", "Name: acemusic", "Version: 0.4.3",
        "Summary: Local ACE-Step 1.5 MLX audio subset from " + doc["revision"],
        "License-Expression: Apache-2.0", "License-File: licenses/LICENSE", "Requires-Python: >=3.12",
        *["Requires-Dist: " + dep for dep in doc["direct_requirements"]],
    ]
    files[info + "/METADATA"] = ("\n".join(metadata) + "\n\n").encode()
    return wheel(dict(sorted(files.items())), info, moss=False)


def moss_wheel(doc: dict, source: Path | None) -> bytes:
    try:
        import tomllib
    except ModuleNotFoundError:  # Python 3.10 development checks
        import tomli as tomllib

    revision = doc["revision"]
    archive = read(source, "codeload.github.com", f"/{MOSS}/tar.gz/{revision}", doc["archive_bytes"])
    verify(archive, doc["archive_sha256"])
    files = {}
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
        if tar.pax_headers.get("comment") != revision:
            raise ValueError("unexpected archive revision")
        for item in tar:
            # Never extract the archive to disk. Ignore scripts and parity fixtures.
            root, _, name = item.name.partition("/")
            if root != "moss-soundeffect-mlx-" + revision:
                raise ValueError("unexpected archive root")
            if name not in ("README.md", "pyproject.toml", "LICENSE") and not re.fullmatch(
                r"moss_sfx_mlx/(?:\w+/)*\w+\.py", name
            ):
                continue
            if name in files or not item.isfile() or item.size > 500_000:
                raise ValueError("unexpected source member")
            files[name] = tar.extractfile(item).read()
    project = tomllib.loads(files.pop("pyproject.toml").decode())["project"]
    readme, license_text = files.pop("README.md"), files.pop("LICENSE")
    files = dict(sorted(files.items(), key=lambda pair: (Path(pair[0]).parent, pair[0])))
    info = "moss_sfx_mlx-0.1.0.dist-info"
    files[info + "/licenses/LICENSE"] = license_text
    # Reproduce setuptools 80.9.0's folded license field and optional parity extra.
    metadata = [
        "Metadata-Version: 2.4", "Name: moss-sfx-mlx", "Version: 0.1.0",
        "Summary: " + project["description"], "License: " + license_text.decode().replace("\n", "\n        "),
        "Requires-Python: >=3.10", "Description-Content-Type: text/markdown", "License-File: LICENSE",
        *["Requires-Dist: " + dep for dep in project["dependencies"]], "Provides-Extra: parity",
        *[f'Requires-Dist: {dep}; extra == "parity"' for dep in project["optional-dependencies"]["parity"]],
        "Dynamic: license-file",
    ]
    files[info + "/METADATA"] = ("\n".join(metadata) + "\n\n").encode() + readme
    files[info + "/WHEEL"] = (
        b"Wheel-Version: 1.0\nGenerator: setuptools (80.9.0)\nRoot-Is-Purelib: true\nTag: py3-none-any\n\n"
    )
    files[info + "/top_level.txt"] = b"moss_sfx_mlx\n"
    return wheel(files, info, moss=True)


def publish(doc: dict, data: bytes, out: Path) -> None:
    verify(data, doc["wheel_sha256"])
    out.mkdir(parents=True, exist_ok=True)
    with (out / doc["wheel"]).open("xb") as stream:
        stream.write(data)
    print(doc["wheel_sha256"], doc["wheel"])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", choices=PINS)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--source", type=Path, help="ACE repository root or MOSS codeload .tar.gz")
    source.add_argument("--download", action="store_true", help="fetch pinned public sources from GitHub")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    doc = profile(args.package)
    build = ace_wheel if args.package == "ace" else moss_wheel
    publish(doc, build(doc, args.source), args.out)


if __name__ == "__main__":
    main()
