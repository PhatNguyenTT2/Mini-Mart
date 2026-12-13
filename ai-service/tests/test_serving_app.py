from __future__ import annotations

import json
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient

from hybrid_recsys.serving.app import Settings, create_app
from hybrid_recsys.serving.bundle import export_bundle
from hybrid_recsys.serving.fixture import fixture_state, write_fixture_bundle, write_rules

pytestmark = pytest.mark.serving


def _client(bundle: Path | None, *, model_card_path: Path | None = None) -> TestClient:
    return TestClient(
        create_app(
            Settings(
                bundle_path=bundle,
                order_database_url=None,
                model_card_path=model_card_path,
            )
        )
    )


def test_not_ready_without_bundle() -> None:
    with _client(None) as client:
        assert client.get("/health/live").status_code == 200
        assert client.get("/health/ready").status_code == 503
        assert client.get("/model-card").status_code == 503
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
        assert "rule_weight_lambda" not in body
        assert "because_product_id" not in body["rankings"][0]
        assert "ai_inference_seconds" in client.get("/metrics").text


def test_recommend_explain_returns_attribution_and_lambda(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        candidates = [102, 105, 107, 555]
        res = client.post(
            "/recommend",
            json={
                "store_id": 1,
                "user_id": 1,
                "candidate_product_ids": candidates,
                "context_product_ids": [106],
                "explain": True,
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert body["rule_weight_lambda"] == 0.5
        by_id = {r["product_id"]: r for r in body["rankings"]}
        assert by_id[105]["because_product_id"] == 104
        assert by_id[105]["because_kind"] == "history"
        assert by_id[107]["because_product_id"] == 106
        assert by_id[107]["because_kind"] == "context"
        assert "because_product_id" not in by_id[555]

        no_ctx = client.post(
            "/recommend",
            json={
                "store_id": 1,
                "user_id": None,
                "candidate_product_ids": candidates,
                "explain": True,
            },
        )
        assert no_ctx.status_code == 200
        for row in no_ctx.json()["rankings"]:
            assert "because_product_id" not in row
            assert "because_kind" not in row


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


@pytest.mark.perf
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

    with _client(tmp_path / "bundle-5k") as client:
        exp_payload = {
            "store_id": 1,
            "user_id": 1,
            "candidate_product_ids": candidates,
            "explain": True,
        }
        assert client.post("/recommend", json=exp_payload).status_code == 200
        exp_timings: list[float] = []
        for _ in range(10):
            res = client.post("/recommend", json=exp_payload)
            assert res.status_code == 200
            body = res.json()
            assert body["rule_weight_lambda"] == 0.5
            exp_timings.append(float(body["inference_ms"]))
    exp_timings.sort()
    exp_p95 = exp_timings[int(0.95 * (len(exp_timings) - 1))]
    assert exp_p95 < 25.0, f"5000-candidate explain=True p95={exp_p95:.2f} exceeded 25ms"


def test_model_card_contract(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        res = client.get("/model-card")
        assert res.status_code == 200
        body = res.json()
        assert body["model_version"] == "fixture"
        assert body["bundle_id"]
        assert body["store_id"] == 1
        assert body["num_items"] == 12
        assert body["num_users"] == 5
        assert body["rule_weight_lambda"] == 0.5
        assert body["offline_metrics"] is None

    card_file = tmp_path / "model_card.json"
    card_payload = {"source": "thesis-val", "NDCG@10": 0.0656}
    card_file.write_text(json.dumps(card_payload), encoding="utf-8")
    with _client(tmp_path / "bundle", model_card_path=card_file) as client:
        res = client.get("/model-card")
        assert res.status_code == 200
        assert res.json()["offline_metrics"] == card_payload


def test_recommend_multi_context_explain(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        res = client.post(
            "/recommend",
            json={
                "store_id": 1,
                "user_id": None,
                "candidate_product_ids": [102, 105, 107, 555],
                "context_product_ids": [106, 104],
                "explain": True,
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert body["history_source"] == "none"
        assert body["rule_weight_lambda"] == 0.5
        by_id = {r["product_id"]: r for r in body["rankings"]}
        assert by_id[107]["because_product_id"] == 106
        assert by_id[107]["because_kind"] == "context"
        assert by_id[105]["because_product_id"] == 104
        assert by_id[105]["because_kind"] == "context"


def test_recommend_exclude_history_omits_user_history(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        # User 1 bundle history is (101, 104)
        full_res = client.post(
            "/recommend",
            json={
                "store_id": 1,
                "user_id": 1,
                "candidate_product_ids": [101, 102, 104, 105, 555],
                "explain": True,
                "exclude_history": False,
            },
        )
        assert full_res.status_code == 200
        assert len(full_res.json()["rankings"]) == 5

        excl_res = client.post(
            "/recommend",
            json={
                "store_id": 1,
                "user_id": 1,
                "candidate_product_ids": [101, 102, 104, 105, 555],
                "explain": True,
                "exclude_history": True,
            },
        )
        assert excl_res.status_code == 200
        excl_body = excl_res.json()
        excl_ids = [r["product_id"] for r in excl_body["rankings"]]
        assert 101 not in excl_ids and 104 not in excl_ids
        assert set(excl_ids) == {102, 105, 555}
        assert [r["rank"] for r in excl_body["rankings"]] == [1, 2, 3]
        by_id = {r["product_id"]: r for r in excl_body["rankings"]}
        assert by_id[105]["because_product_id"] == 104
        assert by_id[105]["because_kind"] == "history"
