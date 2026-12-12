"""HTTP transport tests for /insights/* endpoints with injected read-only loader."""

from __future__ import annotations

from datetime import date, timedelta

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient

from hybrid_recsys.insights import (
    CategoryInfo,
    InsightsSnapshot,
    OrderLine,
    ProductInfo,
)
from hybrid_recsys.serving.app import Settings, create_app

pytestmark = pytest.mark.serving


class _FakeInsightsLoader:
    def __init__(self, snapshot: InsightsSnapshot) -> None:
        self.snapshot = snapshot
        self.calls: list[int] = []

    def load(self, store_id: int) -> InsightsSnapshot:
        self.calls.append(store_id)
        if store_id != self.snapshot.store_id:
            raise ValueError(f"unknown store_id={store_id}")
        return self.snapshot


def _build_snapshot() -> InsightsSnapshot:
    categories = {
        1: CategoryInfo(category_id=1, name="Do uong"),
        2: CategoryInfo(category_id=2, name="Banh keo"),
    }
    products = {
        101: ProductInfo(101, 1, "Do uong", "Tra xanh", 12000.0, True),
        102: ProductInfo(102, 1, "Do uong", "Nuoc ngot", 15000.0, True),
        201: ProductInfo(201, 2, "Banh keo", "Snack", 9000.0, True),
    }
    start = date(2026, 7, 6)
    lines: list[OrderLine] = []
    oid = 1
    for wk in range(10):
        day = start + timedelta(days=wk * 7 + 1)
        for _ in range(3):
            lines.append(OrderLine(order_id=oid, order_day=day, product_id=101, quantity=2))
            lines.append(OrderLine(order_id=oid, order_day=day, product_id=102, quantity=1))
            oid += 1
        lines.append(OrderLine(order_id=oid, order_day=day, product_id=201, quantity=1))
        oid += 1
    return InsightsSnapshot(
        store_id=1,
        categories=categories,
        products=products,
        order_lines=tuple(lines),
        excluded_trap_orders=750,
    )


def test_insights_endpoints_return_503_when_loader_missing() -> None:
    app = create_app(Settings(bundle_path=None, order_database_url=None))
    with TestClient(app) as client:
        for path in (
            "/insights/forecast",
            "/insights/trends",
            "/insights/reorder-inputs",
            "/insights/combos",
        ):
            assert client.get(path).status_code == 503


def test_insights_endpoints_serve_data_and_use_cache() -> None:
    loader = _FakeInsightsLoader(_build_snapshot())
    app = create_app(
        Settings(bundle_path=None, order_database_url=None, lead_time_days=7),
        insights_loader=loader,
    )
    with TestClient(app) as client:
        r_forecast = client.get("/insights/forecast?store_id=1")
        assert r_forecast.status_code == 200
        forecast_json = r_forecast.json()
        assert forecast_json["window_meta"]["excluded_trap_orders"] == 750
        assert len(forecast_json["category_forecasts"]) == 2

        r_trends = client.get("/insights/trends?store_id=1")
        assert r_trends.status_code == 200
        trends_json = r_trends.json()
        assert len(trends_json["categories"]) == 2
        assert "p_value" in trends_json["categories"][0]
        assert "p_holm" in trends_json["categories"][0]

        r_reorder = client.get("/insights/reorder-inputs?store_id=1")
        assert r_reorder.status_code == 200
        reorder_json = r_reorder.json()
        assert reorder_json["lead_time_days"] == 7
        assert len(reorder_json["products"]) == 3
        assert "sigma_daily" in reorder_json["products"][0]

        r_combos = client.get("/insights/combos?store_id=1&min_co_count=5&limit=20")
        assert r_combos.status_code == 200
        combos_json = r_combos.json()
        assert combos_json["qualifying_pairs"] == 1
        assert (
            combos_json["pairs"][0]["product_a_id"],
            combos_json["pairs"][0]["product_b_id"],
        ) == (101, 102)

        # Shared InsightsCache guarantees loader.load(1) ran only once across all 4 endpoints
        assert loader.calls == [1]

        # Invalid store_id rejected cleanly
        assert client.get("/insights/forecast?store_id=0").status_code == 422
