"""Built-in-only speech must reject references before looking up a sample."""
from __future__ import annotations

from unittest.mock import Mock

from helpers import FakeProvider
from test_private_jobs import story as story

from app import media_access, storage
from app.providers.base import ParamSpec

SPEECH = "/v1/audio/speech"


def test_native_rejects_even_owned_references_before_capture(api, story, monkeypatch):
    story.select("owner")
    story.voice.require_mps = True
    authorize = Mock(wraps=media_access.authorize_generation)
    digest = Mock(wraps=storage.voice_reference_digest)
    copy = Mock(wraps=storage.verified_voice_reference)
    monkeypatch.setattr(media_access, "authorize_generation", authorize)
    monkeypatch.setattr(storage, "voice_reference_digest", digest)
    monkeypatch.setattr(storage, "verified_voice_reference", copy)
    for fields in (
        {"voice_id": "clone:" + story.voice_id},
        {"voice": "clone:" + "0" * 32},
        {"voice_id": story.sample},
        {"voice": story.sample, "voice_id": "default"},
        {"voice_id": "0" * 32},
        {"params": {"audio_prompt_path": story.sample}},
        {"params": {"reference_audio": story.sample}},
        {"params": {"voice_id": "clone:" + story.voice_id}},
    ):
        result = api.post(SPEECH, json={"input": "line", **fields})
        assert result.status_code == 403 and result.json() == {"detail": "Access denied"}
    authorize.assert_not_called()
    digest.assert_not_called()
    copy.assert_not_called()
    assert not story.voice.load_calls and not story.voice.generate_calls
    assert api.get("/v1/jobs").json()["jobs"] == []


def test_native_builtin_keeps_declared_controls_and_project_jobs(api, story):
    story.voice.require_mps = True
    story.voice.params = lambda: [ParamSpec("temperature", "float", 0.8, 0.05, 2.0)]
    params = {"temperature": 0.6}
    for voice in (None, "default"):
        result = api.post(SPEECH, json={"input": "line", "voice": voice, "params": params})
        assert result.status_code == 200
        req = story.voice.generate_calls[-1]
        assert req.voice_id == voice and req.params == params
    assert len(api.get("/v1/jobs").json()["jobs"]) == 2


def test_native_checks_both_aliases_without_project_and_leaves_standard_mode_alone(api, use_providers):
    provider = FakeProvider("chatterbox")
    use_providers(provider)
    provider.require_mps = True
    for fields in ({"voice": "sample"}, {"voice": "default", "voice_id": "sample"}, {"voice_id": ""}):
        result = api.post(SPEECH, json={"input": "line", **fields})
        assert result.status_code == 403
    assert not provider.load_calls
    provider.require_mps = False
    body = {"input": "line", "voice_id": "sample", "params": {"scene": 2}}
    assert api.post(SPEECH, json=body).status_code == 200
    req, = provider.generate_calls
    assert req.voice_id == "sample" and req.params == body["params"]
