"""Offline fixtures for the two pinned native wheel formats."""
import hashlib
import io
import runpy
import tarfile
import zipfile
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "build_native_wheels.py"


@pytest.fixture
def builder():
    return runpy.run_path(str(SCRIPT))


def test_ace_only_verified_files_and_no_imports(builder, tmp_path):
    files = {"LICENSE": b"license", "acemusic/__init__.py": b"raise RuntimeError()"}
    for name, data in {**files, "pyproject.toml": b"project", "acemusic/extra.py": b"other"}.items():
        path = tmp_path / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(data)
    doc = builder["profile"]("ace")
    doc["source_files_sha256"] = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
    doc["source_pyproject_sha256"] = hashlib.sha256(b"project").hexdigest()
    wheel = builder["ace_wheel"](doc, tmp_path)
    assert wheel == builder["ace_wheel"](doc, tmp_path)
    with zipfile.ZipFile(io.BytesIO(wheel)) as archive:
        assert archive.read("acemusic/__init__.py") == files["acemusic/__init__.py"]
        assert "acemusic/extra.py" not in archive.namelist()
        assert archive.read("acemusic-0.4.3.dist-info/licenses/LICENSE") == b"license"
    (tmp_path / "LICENSE").write_bytes(b"changed")
    with pytest.raises(ValueError, match="digest"):
        builder["ace_wheel"](doc, tmp_path)


def test_moss_archive_pin_revision_and_payload(builder, tmp_path):
    doc = builder["profile"]("moss")
    source = tmp_path / "source.tar.gz"
    files = {
        "LICENSE": b"license",
        "README.md": b"readme",
        "pyproject.toml": b'[project]\ndescription="test"\ndependencies=[]\n[project.optional-dependencies]\nparity=[]',
        "moss_sfx_mlx/__init__.py": b"raise RuntimeError()",
        "scripts/example.py": b"do not include",
        "tests/fixture.wav": b"do not include",
    }
    with tarfile.open(source, "w:gz", pax_headers={"comment": doc["revision"]}) as archive:
        for name, data in files.items():
            entry = tarfile.TarInfo(f"moss-soundeffect-mlx-{doc['revision']}/{name}")
            entry.size = len(data)
            archive.addfile(entry, io.BytesIO(data))
    doc["archive_bytes"] = source.stat().st_size
    with pytest.raises(ValueError, match="digest"):
        builder["moss_wheel"](doc, source)
    doc["archive_sha256"] = hashlib.sha256(source.read_bytes()).hexdigest()
    with zipfile.ZipFile(io.BytesIO(builder["moss_wheel"](doc, source))) as wheel:
        assert wheel.read("moss_sfx_mlx/__init__.py") == files["moss_sfx_mlx/__init__.py"]
        assert not any(name.startswith(("scripts/", "tests/")) for name in wheel.namelist())
    doc["revision"] = "0" * 40
    with pytest.raises(ValueError, match="revision"):
        builder["moss_wheel"](doc, source)


def test_unexpected_wheel_or_existing_output_fails_closed(builder, tmp_path):
    doc = builder["profile"]("ace")
    dest = tmp_path / doc["wheel"]
    with pytest.raises(ValueError, match="digest"):
        builder["publish"](doc, b"unexpected", tmp_path)
    assert not dest.exists()
    dest.write_bytes(b"previous")
    doc["wheel_sha256"] = hashlib.sha256(b"new").hexdigest()
    with pytest.raises(FileExistsError):
        builder["publish"](doc, b"new", tmp_path)
    assert dest.read_bytes() == b"previous"


@pytest.mark.parametrize("path", ["../outside", "acemusic/data/file.wav", "/etc/passwd", "acemusic/../hidden.py"])
def test_unapproved_paths_never_requested(builder, path):
    doc = builder["profile"]("ace")
    doc["source_files_sha256"] = {path: "a" * 64}
    with pytest.raises(ValueError, match="path"):
        builder["ace_wheel"](doc, None)


@pytest.mark.parametrize("key", ["ace", "moss"])
def test_only_pinned_public_host_and_revision_without_redirects(builder, monkeypatch, key):
    calls = []

    class Connection:
        status = 302

        def __init__(self, host, timeout):
            self.host = host

        def request(self, method, path):
            calls.append((self.host, method, path))

        def getresponse(self):
            return self

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def close(self):
            pass

    monkeypatch.setattr("http.client.HTTPSConnection", Connection)
    doc = builder["profile"](key)
    with pytest.raises(ValueError, match="HTTP 302"):
        builder[key + "_wheel"](doc, None)
    repo, revision = doc["repository"], doc["revision"]
    expected = (
        ("raw.githubusercontent.com", "GET", f"/{repo}/{revision}/LICENSE")
        if key == "ace" else ("codeload.github.com", "GET", f"/{repo}/tar.gz/{revision}")
    )
    assert calls == [expected]


@pytest.mark.parametrize("runtime", ["ace-mlx", "moss", "chatterbox"])
def test_native_wheel_locks_require_hashes(runtime):
    import re

    profile = SCRIPT.parents[1] / "profiles" / f"native-{runtime}-requirements.lock"
    rows = [line for line in profile.read_text().replace("\\\n", " ").splitlines()
            if line.strip() and not line.startswith("#")]
    assert len(rows) > 20
    for row in rows:
        assert re.fullmatch(r"[A-Za-z0-9_.-]+==[a-zA-Z0-9._+!-]+(?:\s+--hash=sha256:[0-9a-f]{64})+", row)
