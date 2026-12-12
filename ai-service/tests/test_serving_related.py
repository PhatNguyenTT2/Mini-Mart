from __future__ import annotations

from pathlib import Path

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient

from hybrid_recsys.serving.app import Settings, create_app
from hybrid_recsys.serving.fixture import FIXTURE_ITEM_IDS, write_fixture_bundle

pytestmark = pytest.mark.serving


def _client(bundle: Path | None) -> TestClient:
    return TestClient(create_app(Settings(bundle_path=bundle, order_database_url=None)))


def test_related_not_ready_returns_503() -> None:
    with _client(None) as client:
        response = client.post("/related", json={"store_id": 1, "product_id": 101})
        assert response.status_code == 503


def test_related_descending_and_excludes_anchor(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        # Item 106 (idx 5) has rules to 101 (0.3) and 107 (0.5) in fixture.py
        response = client.post(
            "/related",
            json={
                "store_id": 1,
                "product_id": 106,
                "k": 10,
                "candidate_product_ids": list(FIXTURE_ITEM_IDS),
            },
        )
        assert response.status_code == 200
        body = response.json()
        assert body["in_catalog"] is True
        assert body["bundle_id"]
        assert [row["product_id"] for row in body["bought_together"]] == [107, 101]
        confs = [row["confidence"] for row in body["bought_together"]]
        assert confs == sorted(confs, reverse=True)
        assert len(body["similar"]) == 10
        sims = [row["similarity"] for row in body["similar"]]
        assert sims == sorted(sims, reverse=True)
        assert 106 not in [row["product_id"] for row in body["bought_together"]]
        assert 106 not in [row["product_id"] for row in body["similar"]]
        assert "ai_related_seconds" in client.get("/metrics").text


def test_related_filters_candidates_and_empty_allowed(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        allowed = [101, 102, 103]
        body = client.post(
            "/related",
            json={
                "store_id": 1,
                "product_id": 106,
                "k": 5,
                "candidate_product_ids": allowed,
            },
        ).json()
        assert [row["product_id"] for row in body["bought_together"]] == [101]
        assert set(row["product_id"] for row in body["similar"]) == set(allowed)

        empty_body = client.post(
            "/related",
            json={
                "store_id": 1,
                "product_id": 106,
                "k": 5,
                "candidate_product_ids": [],
            },
        ).json()
        assert empty_body["bought_together"] == []
        assert empty_body["similar"] == []


def test_related_oov_and_wrong_store_return_empty_200(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        oov = client.post("/related", json={"store_id": 1, "product_id": 999999})
        assert oov.status_code == 200
        assert oov.json()["in_catalog"] is False
        assert oov.json()["bought_together"] == []
        assert oov.json()["similar"] == []

        wrong_store = client.post("/related", json={"store_id": 2, "product_id": 101})
        assert wrong_store.status_code == 200
        assert wrong_store.json()["in_catalog"] is False
        assert wrong_store.json()["bought_together"] == []
        assert wrong_store.json()["similar"] == []


def test_related_invalid_k_rejected(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    with _client(tmp_path / "bundle") as client:
        assert (
            client.post("/related", json={"store_id": 1, "product_id": 101, "k": 51}).status_code
            == 422
        )
        assert (
            client.post("/related", json={"store_id": 1, "product_id": 101, "k": 0}).status_code
            == 422
        )
