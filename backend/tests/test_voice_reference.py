"""Use only the requested speaker, including across requests to a warm model."""
import asyncio
import hashlib
import json
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi import HTTPException
from helpers import make_wav

from app import gateway, media_access, storage
from app.config import get_settings
from app.providers.base import Capability, GenerateRequest
from app.providers.chatterbox import ChatterboxProvider
from app.schemas import GenerateBody, SpeechBody

TOKEN = "clone:" + "a" * 32


@pytest.fixture
def sample():
    data = make_wav()
    source = storage.save_voice_reference(data, "Narrator")["id"]
    return source, data, get_settings().voices_dir / (source + ".wav")


def test_private_copy_only_for_exact_source(sample):
    source, data, path = sample
    expected = hashlib.sha256(data).hexdigest()
    assert storage.voice_reference_digest(source) == expected
    with pytest.raises(RuntimeError, match="interrupted"), storage.verified_voice_reference(source, expected):
        copy = storage.voice_reference_path(source)
        assert copy != path and copy.suffix == ".wav"
        path.write_bytes(data[::-1])
        assert copy.read_bytes() == data
        assert storage.voice_reference_path("other") is None
        raise RuntimeError("interrupted")
    assert not copy.exists()
    assert storage.voice_reference_path(source) == path
    with pytest.raises(ValueError), storage.verified_voice_reference(source, expected):
        pytest.fail("a same-length replacement reached the worker")


@pytest.mark.parametrize("damage", ["id", "suffix", "bytes", "extra", "link", "hard", "missing", "newline"])
def test_invalid_reference(sample, damage):
    source, _, path = sample
    sidecar = path.with_suffix(".json")
    if damage in {"id", "suffix", "bytes"}:
        sidecar.write_text(json.dumps({**json.loads(sidecar.read_text()), damage: "other"}))
    elif damage == "extra":
        path.with_suffix(".mp3").write_bytes(b"other")
    elif damage == "link":
        path.symlink_to(path.rename(path.with_name("another.wav")))
    elif damage == "hard":
        path.with_name("other.wav").hardlink_to(path)
    elif damage == "missing":
        path.unlink()
    else:
        source += "\n"
    with pytest.raises(ValueError):
        storage.voice_reference_digest(source)


@pytest.mark.parametrize("fail", [True, False])
def test_warm_model_cannot_reuse_a_clone(sample, fail):
    source, _, path = sample
    heard = []

    class WarmModel:
        conds = "built-in"

        def generate(self, text, audio_prompt_path=None):
            if audio_prompt_path:
                self.conds = audio_prompt_path
                if fail:
                    raise RuntimeError("interrupted")
            heard.append(self.conds)
            return np.zeros((1, 480), dtype=np.float32)

    provider = ChatterboxProvider()
    provider._model = WarmModel()
    clone = GenerateRequest("First", Capability.VOICE, voice_id=source)
    if fail:
        with pytest.raises(RuntimeError, match="interrupted"):
            provider.generate(clone)
    else:
        provider.generate(clone)
        assert heard == [str(path)]
    provider.generate(GenerateRequest("Next", Capability.VOICE))
    assert heard[-1] == "built-in"


@pytest.fixture
def route(monkeypatch):
    sent = []

    async def resolve(kind, provider):
        return "worker", provider or "chatterbox"

    async def forward(service, path, payload):
        sent.append(payload)
        return payload

    monkeypatch.setattr(gateway, "_resolve_service", resolve)
    monkeypatch.setattr(gateway, "_forward", forward)
    monkeypatch.setattr(media_access, "current", lambda: SimpleNamespace(project_id="project"))
    return sent


@pytest.mark.parametrize(("alias", "voice_id"), [("default", TOKEN), (TOKEN, "other"), ("other", TOKEN)])
def test_gateway_cannot_hide_a_project_voice(route, alias, voice_id):
    with pytest.raises(HTTPException) as denied:
        asyncio.run(gateway.speech(SpeechBody(input="test", voice=alias, voice_id=voice_id), wait=False))
    assert denied.value.status_code == 403 and not route


@pytest.mark.parametrize("fields", [{"voice": TOKEN}, {"voice_id": TOKEN}, {"voice": TOKEN, "voice_id": TOKEN},
                                     {"voice": TOKEN, "voice_id": "default"}])
def test_gateway_keeps_project_voice(route, fields):
    asyncio.run(gateway.speech(SpeechBody(input="test", **fields), wait=False))
    assert len(route) == 1 and route[0]["voice_id"] == TOKEN and "voice" not in route[0]


@pytest.mark.parametrize("actor", [None, SimpleNamespace(project_id=None)])
def test_gateway_does_not_forward_project_token_outside_story(route, monkeypatch, actor):
    monkeypatch.setattr(media_access, "current", lambda: actor)
    with pytest.raises(HTTPException) as denied:
        asyncio.run(gateway.speech(SpeechBody(input="test", voice=TOKEN), wait=False))
    assert denied.value.status_code == 403 and not route


@pytest.mark.parametrize("field", ["voice", "voice_id"])
def test_gateway_does_not_drop_clone_on_music(route, field):
    with pytest.raises(HTTPException) as denied:
        asyncio.run(gateway.music(GenerateBody(prompt="test", **{field: TOKEN})))
    assert denied.value.status_code == 403 and not route


def test_gateway_does_not_send_clone_to_another_provider(route):
    with pytest.raises(HTTPException) as denied:
        asyncio.run(gateway.speech(SpeechBody(input="test", voice=TOKEN, provider="other"), wait=False))
    assert denied.value.status_code == 403 and not route

@pytest.mark.parametrize("kind", ["music", "sfx", "speech"])
def test_gateway_rejects_raw_project_sample_on_incompatible_provider(route, kind):
    with pytest.raises(HTTPException) as denied:
        if kind == "speech":
            asyncio.run(gateway.speech(SpeechBody(input="test", voice="raw", provider="stub-voice"), wait=False))
        else:
            asyncio.run(gateway._generate(kind, GenerateBody(prompt="test", voice_id="raw")))
    assert denied.value.status_code == 403 and not route

@pytest.mark.parametrize("raw", [b"{}", b"null", b'{"id":"another"}', b'{"id":"broken","name":42}', b"\xff"])
def test_bad_sidecar_does_not_hide_available_voices(sample, raw):
    source, _, path = sample
    path.with_name("broken.json").write_bytes(raw)
    assert [v.id for v in ChatterboxProvider().voices()] == ["default", source]
