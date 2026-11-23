from __future__ import annotations

from pathlib import Path

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient

from hybrid_recsys.serving.app import Settings, create_app
from hybrid_recsys.serving.fixture import write_fixture_bundle

pytestmark = pytest.mark.serving


def _client(bundle: Path | None) -> TestClient:
    return TestClient(create_app(Settings(bundle_path=bundle, order_database_url=None)))


def test_not_ready_without_bundle() -> None:
    with _client(None) as client:
        assert client.get("/health/live").status_code == 200
        assert client.get("/health/ready").status_code == 503
        response = client.post("/recommend", json={"store_id": 1, "candidate_product_ids": [101]})
        assert response.status_code == 503


def test_recommend_contract(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        assert client.get("/health").json()["ready"] is True
        candidates = [103, 101, 555, 110]
        response = client.post(
            "/recommend",
            json={
                "store_id": 1,
                "user_id": 1,
                "persona_cluster": 2,
                "candidate_product_ids": candidates,
                "context_product_id": 104,
            },
        )
        assert response.status_code == 200
        body = response.json()
        assert sorted(r["product_id"] for r in body["rankings"]) == sorted(candidates)
        assert sorted(r["rank"] for r in body["rankings"]) == [1, 2, 3, 4]
        assert body["fallback_items"] == [555]
        assert body["history_source"] == "bundle"
        assert body["model_version"] == "fixture"
        assert body["bundle_id"]
        assert "ai_inference_seconds" in client.get("/metrics").text


def test_other_store_ignores_bundle_user_data(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        body = client.post(
            "/recommend", json={"store_id": 2, "user_id": 1, "candidate_product_ids": [101, 102]}
        ).json()
        assert body["history_source"] == "none"


def test_invalid_request_is_rejected(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        response = client.post(
            "/recommend", json={"store_id": 1, "candidate_product_ids": [101, 101]}
        )
        assert response.status_code == 422
