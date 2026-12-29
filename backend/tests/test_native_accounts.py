"""Apple providers through signed-in discovery, one-use relays and project reservations."""
from __future__ import annotations

import time
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from helpers import make_wav, wait_for_job
from test_private_jobs import ORIGIN
from test_private_jobs import story as story

from app import gateway, generation_records, main, storage
from app.providers.base import AudioResult, Capability, GenerateRequest
from app.providers.native_process import MODELS, NativeProcess, request_json

LIMITS = {"chatterbox": 350, "acestep": 800, "moss-sfx-mlx": 800}


@pytest.fixture
def workers(story, use_providers, monkeypatch, tmp_path):
    monkeypatch.setenv("STORY_NATIVE_ROOT", str(tmp_path))
    monkeypatch.setattr(NativeProcess, "_files_issue", lambda self: "")
    providers = {key: NativeProcess(key, tmp_path) for key in MODELS}
    for key, provider in providers.items():
        # Keep the real scheduling and private records, but never start a GPU.
        provider._take = Mock(return_value=(
            AudioResult(make_wav(), 24000, 1.0, key), {"execution": {"last_generation": {"output_seconds": 1.0}}},
        ))
    use_providers(*providers.values())
    return providers


@pytest.fixture
def signed(api, workers, monkeypatch):
    monkeypatch.setattr(gateway, "UPSTREAMS", {"native": "https://native.test"})
    monkeypatch.setattr(gateway, "_CACHE", None)
    monkeypatch.setattr(gateway, "_LAST_OWNER", {})
    monkeypatch.setattr(gateway, "_REQUIRED_SEEN", {})
    monkeypatch.setattr(gateway, "REQUIRED_PROVIDERS", list(workers))

    def client():
        return httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app))

    monkeypatch.setattr(gateway, "httpx", SimpleNamespace(AsyncClient=client))
    headers = {k: api.headers[k] for k in ("Cookie", "Origin", "X-Story-Account", "X-Story-Project")}
    with TestClient(gateway.app, base_url=ORIGIN, root_path="/api", headers=headers) as g:
        yield g


def test_native_advertises_only_supported_controls(signed):
    models = signed.get("/api/v1/models").json()
    assert models["defaults"] == {"voice": "chatterbox", "music": "acestep", "sfx": "moss-sfx-mlx"}
    for p in models["providers"]:
        assert p["native_apple"] is True and p["supports_voice_cloning"] is False
        assert p["max_prompt_chars"] == LIMITS[p["id"]]
        assert [v["id"] for v in p["voices"]] == (["default"] if p["id"] == "chatterbox" else [])


@pytest.mark.parametrize("use_accounts", [True, False])
def test_native_discovery_identifies_the_mac_during_worker_outage(signed, monkeypatch, use_accounts):
    if not use_accounts:
        monkeypatch.delenv("STORY_CATALOG", raising=False)
        monkeypatch.delenv("STORY_ORIGIN", raising=False)

    async def offline():
        return [], {}, ["native"]

    monkeypatch.setattr(gateway, "_gather_models", offline)
    response = signed.get("/api/v1/models")
    assert response.status_code == 200
    assert response.json()["providers"] == []
    assert response.json()["device"] == "apple-silicon"


def test_native_receipt_stays_private_across_accounts(api, story, signed, workers, monkeypatch):
    result = signed.post("/api/v1/audio/speech", json={"input": "one private line"})
    assert result.status_code == 200
    provider = workers["chatterbox"]
    receipt = provider.info()["execution"]
    assert receipt["last_generation"]["output_seconds"] == 1
    story.select("owner")
    assert api.get("/v1/jobs").json() == {"jobs": []}
    for p in api.get("/v1/models").json()["providers"]:
        assert "execution" not in p
    # Mixed-version discovery can already have an unfiltered entry cached.
    raw = provider.info()
    cached = ([raw], {provider.id: "native"}, [])
    monkeypatch.setattr(gateway, "_CACHE", (time.monotonic(), cached))
    for key in ("Cookie", "X-Story-Account"):
        signed.headers[key] = api.headers[key]
    assert "execution" not in signed.get("/api/v1/models").json()["providers"][0]
    assert raw["execution"] == receipt
    monkeypatch.delenv("STORY_ORIGIN")
    monkeypatch.delenv("STORY_CATALOG")
    assert next(p for p in api.get("/v1/models").json()["providers"] if p["id"] == provider.id)["execution"] == receipt


def test_signed_native_health_is_independent_of_recordings(api, signed, monkeypatch):
    monkeypatch.setattr(main, "_gpu_info", lambda: {"private": 1})
    for client, prefix in ((api, ""), (signed, "/api")):
        health = client.get(prefix + "/health").json()
        assert health["status"] == "ok"
        assert health["jobs"] is None and health["gpu"] is None
    assert signed.get("/api/health/ready").json()["ready"] is True


@pytest.mark.parametrize("route,bad", [
    ("speech", {"input": "a" * 351}),
    ("music", {"prompt": "b" * 801}),
    ("sfx", {"prompt": "c" * 801}),
    ("music", {"prompt": "   "}),
    ("music", {"seed": -1}),
    ("sfx", {"seed": 2**31}),
    ("speech", {"seed": True}),
    ("music", {"seed": "42"}),
    ("music", {"params": {"lyrics": "unavailable"}}),
    ("sfx", {"params": {"other": "private"}}),
    ("sfx", {"params": {"inference_steps": 1.5}}),
    ("sfx", {"seconds": 31}),
    ("music", {"seconds": 8, "params": {"seconds": 31}}),
    ("music", {"params": {"seconds": "10"}}),
    ("sfx", {"seconds": "3"}),
    ("speech", {"seconds": 2}),
])
def test_invalid_native_input_does_not_claim_request(signed, workers, route, bad, monkeypatch):
    claim = Mock(wraps=generation_records.claim)
    monkeypatch.setattr(generation_records, "claim", claim)
    response = signed.post("/api/v1/audio/" + route, json={"prompt": "private", **bad},
                           headers={"X-Story-Request": str(uuid4())})
    assert response.status_code == 422
    assert "private" not in response.text
    claim.assert_not_called()
    assert signed.get("/api/v1/jobs").json()["jobs"] == []
    assert not any(p._take.called for p in workers.values())


def test_native_rejected_then_corrected_then_replayed(signed, workers):
    url = "/api/v1/audio/speech"
    headers = {"X-Story-Request": str(uuid4())}
    body = {"input": "🌧" * 350, "seed": 0, "voice_id": "default"}
    assert signed.post(url, headers=headers, json={**body, "input": body["input"] + "!"}).status_code == 422
    reply = signed.post(url, headers=headers, json=body)
    assert reply.status_code == 200
    assert signed.post(url, headers=headers, json=body).json() == reply.json()
    worker = workers["chatterbox"]._take
    worker.assert_called_once()
    req, _ = worker.call_args.args
    assert req.prompt == body["input"] and req.seed == 0


@pytest.mark.parametrize("kind,key,params", [
    ("music", "acestep", {"seconds": 8.5}),
    ("sfx", "moss-sfx-mlx", {"seconds": 0.1, "guidance_scale": 4, "inference_steps": 20}),
])
def test_native_permits_valid_fractional_lengths(api, workers, kind, key, params):
    reply = api.post("/v1/audio/" + kind, json={"prompt": "s" * 800, "seed": 2**31 - 1, "params": params})
    assert reply.status_code == 202
    assert wait_for_job(api, reply.json()["id"])["status"] == "done"
    req, _ = workers[key]._take.call_args.args
    assert req.seconds == params["seconds"] and req.params == params and req.seed == 2**31 - 1


def test_native_refuses_uploads_and_voice_aliases(api, story, signed, workers, monkeypatch):
    save = Mock(wraps=storage.save_voice_reference)
    monkeypatch.setattr(storage, "save_voice_reference", save)
    for client, prefix in ((api, ""), (signed, "/api")):
        assert client.post(prefix + "/v1/voices", files={"file": ("sample.wav", make_wav())}).status_code == 403
        assert client.post(prefix + "/v1/voices").status_code == 403
        for choice in ({"voice": "clone:" + story.voice_id}, {"voice": "default", "voice_id": story.sample}):
            assert client.post(prefix + "/v1/audio/speech", json={"input": "line", **choice}).status_code == 403
    save.assert_not_called()
    assert not workers["chatterbox"]._take.called


def test_native_gateway_never_drops_a_personal_voice_alias(signed, story, workers):
    signed.headers.pop("X-Story-Project")
    body = {"input": "personal", "voice": "default", "voice_id": story.sample}
    assert signed.post("/api/v1/audio/speech", json=body).status_code == 403
    assert not workers["chatterbox"]._take.called


def test_legacy_seed_and_duration_coercion_unchanged(api, story):
    reply = api.post("/v1/audio/sfx", json={"prompt": "rain", "seconds": "3", "seed": "42"})
    assert reply.status_code == 202
    assert wait_for_job(api, reply.json()["id"])["status"] == "done"
    assert story.sfx.generate_calls[0].seed == 42


def test_standalone_native_blocks_voice_samples(api, monkeypatch, tmp_path):
    monkeypatch.setenv("STORY_NATIVE_ROOT", str(tmp_path))
    assert api.post("/v1/voices", files={"file": ("sample.wav", make_wav())}).status_code == 403
    assert not storage.list_voice_references()


def test_worker_rejects_boolean_duration_even_with_a_matching_alias():
    request = GenerateRequest("rain", Capability.SFX, seconds=True, params={"seconds": 1})
    with pytest.raises(ValueError):
        request_json("moss-sfx-mlx", request)
