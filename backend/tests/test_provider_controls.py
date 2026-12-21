"""Exercise the worker's real provider declarations without loading models."""
from __future__ import annotations

import pytest
from helpers import FakeProvider, wait_for_job

from app.providers.acestep import AceStepProvider
from app.providers.base import Capability, ParamSpec
from app.providers.chatterbox import ChatterboxProvider
from app.providers.stable_audio import StableAudio3Provider


def _provider(route, model="acestep-v15-turbo"):
    if route == "speech":
        template = ChatterboxProvider()
    elif route == "music":
        template = AceStepProvider(model)
    else:
        template = StableAudio3Provider(Capability.SFX, "small-sfx")
    provider = FakeProvider(template.id, template.capability)
    provider.params = template.params
    return provider


@pytest.mark.parametrize(("route", "key", "value"), [
    ("speech", "temperature", 0.04),
    ("speech", "temperature", "0.7"),
    ("speech", "cfg_weight", True),
    ("speech", "exaggeration", None),
    ("music", "inference_steps", 9),
    ("music", "inference_steps", 1.5),
    ("music", "inference_steps", True),
    ("music", "lyrics", ["private words"]),
    ("music", "guidance_scale", 10**400),
    ("sfx", "guidance_scale", 15.1),
    ("sfx", "negative_prompt", {"text": "private words"}),
    ("sfx", "steps", 3),
    ("sfx", "seconds", 10**400),
])
def test_reject_before_queue_or_load(api, use_providers, route, key, value):
    provider = _provider(route)
    use_providers(provider)
    result = api.post(f"/v1/audio/{route}", json={"prompt": "test", "params": {key: value}})
    assert result.status_code == 422
    assert key in result.json()["detail"] and provider.id in result.json()["detail"]
    assert "private words" not in result.text
    assert not api.get("/v1/jobs").json()["jobs"]
    assert not provider.load_calls and not provider.generate_calls


@pytest.mark.parametrize(("model", "steps"), [("acestep-v15-base", 200), ("acestep-v15-turbo", 8.0)])
def test_model_limits_and_opaque_metadata(api, use_providers, model, steps):
    provider = _provider("music", model)
    use_providers(provider)
    # Metadata participates in retries even when a model ignores it.
    params = {"inference_steps": steps, "guidance_scale": 1, "lyrics": "", "scene": {"index": 2}}
    result = api.post("/v1/audio/music", json={"prompt": "test", "params": params})
    assert result.status_code == 202
    assert wait_for_job(api, result.json()["id"])["status"] == "done"
    request, = provider.generate_calls
    assert request.params == params


def test_boolean_control_requires_a_boolean(api, use_providers):
    provider = FakeProvider("example")
    provider.params = lambda: [ParamSpec("enhance", "bool", False)]
    use_providers(provider)
    for value, expected in [(1, 422), (True, 200)]:
        result = api.post("/v1/audio/speech", json={"input": "test", "params": {"enhance": value}})
        assert result.status_code == expected


@pytest.mark.parametrize("number", ["1e999", "-1e999", "NaN"])
def test_nonfinite_controls_never_queue(api, use_providers, number):
    provider = _provider("speech")
    use_providers(provider)
    raw = '{"input":"test","params":{"temperature":' + number + '}}'
    result = api.post("/v1/audio/speech", content=raw, headers={"Content-Type": "application/json"})
    assert result.status_code == 422
    assert not api.get("/v1/jobs").json()["jobs"]


@pytest.mark.parametrize("body", [{"seconds": True}, {"params": {"seconds": True}}])
def test_boolean_duration_does_not_turn_into_one_second(api, use_providers, body):
    provider = _provider("sfx")
    use_providers(provider)
    result = api.post("/v1/audio/sfx", json={"prompt": "test", **body})
    assert result.status_code == 422
    assert not api.get("/v1/jobs").json()["jobs"]


@pytest.mark.parametrize("body", [{"seconds": "2", "params": {"seconds": True}}, {"params": {"seconds": "2"}}])
def test_duration_keeps_numeric_strings_and_top_level_precedence(api, use_providers, body):
    provider = _provider("sfx")
    use_providers(provider)
    result = api.post("/v1/audio/sfx", json={"prompt": "test", **body})
    assert result.status_code == 202
    assert wait_for_job(api, result.json()["id"])["status"] == "done"
    request, = provider.generate_calls
    assert request.seconds == request.params["seconds"] == 2
