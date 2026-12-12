from __future__ import annotations

from pathlib import Path

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient

from hybrid_recsys.serving.app import Settings, create_app
from hybrid_recsys.serving.bundle import export_bundle
from hybrid_recsys.serving.fixture import fixture_state, write_fixture_bundle, write_rules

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


def test_5001_candidates_rejected(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        response = client.post(
            "/recommend",
            json={"store_id": 1, "candidate_product_ids": list(range(1, 5002))},
        )
        assert response.status_code == 422


def test_recommend_5000_candidates_under_20ms_p95(tmp_path: Path) -> None:
    num_items = 4950
    num_users = 20
    rules = write_rules(tmp_path / "rules", num_items, {0: [(1, 0.8), (2, 0.4)], 5: [(10, 0.5)]})
    export_bundle(
        fixture_state(num_users, num_items, dim=128, hidden=256),
        raw_item_ids=list(range(1001, 1001 + num_items)),
        raw_user_ids=list(range(1, 1 + num_users)),
        histories=[[0, 5] for _ in range(num_users)],
        rules_root=rules,
        store_id=1,
        rule_weight_lambda=0.5,
        out=tmp_path / "bundle-5k",
        model_version="bench-5k",
        source={"kind": "bench"},
    )
    candidates = list(range(1001, 1001 + num_items)) + list(range(9001, 9051))
    assert len(candidates) == 5000

    with _client(tmp_path / "bundle-5k") as client:
        payload = {"store_id": 1, "user_id": 1, "candidate_product_ids": candidates}
        for _ in range(2):
            assert client.post("/recommend", json=payload).status_code == 200
        timings: list[float] = []
        for _ in range(20):
            res = client.post("/recommend", json=payload)
            assert res.status_code == 200
            body = res.json()
            assert len(body["rankings"]) == 5000
            assert len(body["fallback_items"]) == 50
            timings.append(float(body["inference_ms"]))

    timings.sort()
    p95 = timings[int(0.95 * (len(timings) - 1))]
    assert p95 < 20.0, f"5000-candidate p95 inference_ms={p95:.2f} exceeded 20ms"
