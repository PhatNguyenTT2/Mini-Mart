from __future__ import annotations

import math
from datetime import date, timedelta

import numpy as np
import pytest

from hybrid_recsys.insights.db import (
    CategoryInfo,
    InsightsSnapshot,
    OrderLine,
    ProductInfo,
    build_weekly_matrix,
    validate_local_db_url,
)
from hybrid_recsys.insights.forecast import (
    _select_best_method,
    forecast_catalog_demand,
)


def _make_snapshot(
    *,
    num_complete_weeks: int = 12,
    include_incomplete_head: bool = False,
    include_incomplete_tail: bool = False,
    include_trap_and_demo: bool = False,
    constant_units_per_week: int = 0,
    future_spike_in_last_week: bool = False,
) -> InsightsSnapshot:
    categories = {
        1: CategoryInfo(1, "Beverages"),
        2: CategoryInfo(2, "Snacks"),
    }
    products = {
        101: ProductInfo(101, 1, "Beverages", "Cola", 10000.0, True),
        102: ProductInfo(102, 1, "Beverages", "Tea", 12000.0, True),
        201: ProductInfo(201, 2, "Snacks", "Chips", 15000.0, True),
    }

    first_monday = date(2026, 7, 6)
    lines: list[OrderLine] = []
    oid = 1

    if include_incomplete_head:
        # Preceding Thursday inside week 2026-06-29 (Mon..Sun incomplete at head)
        lines.append(OrderLine(oid, date(2026, 7, 2), 101, 99, "organic"))
        oid += 1

    for w in range(num_complete_weeks):
        mon = first_monday + timedelta(days=7 * w)
        sun = mon + timedelta(days=6)
        if constant_units_per_week > 0:
            qty_a = constant_units_per_week
            qty_b = constant_units_per_week
            qty_c = constant_units_per_week
        else:
            qty_a = 10 + (w % 3)
            qty_b = 5 + ((w + 1) % 2)
            qty_c = 8 + (w % 4)
        if future_spike_in_last_week and w == num_complete_weeks - 1:
            qty_a += 500
        # Spread across Monday and Sunday so the week is complete Monday..Sunday
        lines.append(OrderLine(oid, mon, 101, qty_a, "organic"))
        oid += 1
        lines.append(OrderLine(oid, mon + timedelta(days=2), 102, qty_b, "organic"))
        oid += 1
        lines.append(OrderLine(oid, sun, 201, qty_c, "organic"))
        oid += 1

    if include_incomplete_tail:
        # Following Wednesday (incomplete tail week)
        tail_day = first_monday + timedelta(days=7 * num_complete_weeks + 2)
        lines.append(OrderLine(oid, tail_day, 101, 777, "organic"))
        oid += 1

    trap_count = 0
    if include_trap_and_demo:
        # Semantic trap orders AFTER last organic week
        trap_day = first_monday + timedelta(days=7 * num_complete_weeks + 10)
        lines.append(OrderLine(oid, trap_day, 101, 9999, "semantic_trap"))
        oid += 1
        trap_count = 1
        # Live demo order with benchmark_kind=None EVEN LATER
        demo_day = trap_day + timedelta(days=14)
        lines.append(OrderLine(oid, demo_day, 201, 8888, None))
        oid += 1

    return InsightsSnapshot(
        store_id=1,
        categories=categories,
        products=products,
        order_lines=tuple(lines),
        excluded_trap_orders=trap_count,
    )


def test_validate_local_db_url_accepts_local_and_rejects_remote() -> None:
    assert validate_local_db_url("DB", "postgresql://u:p@localhost:5432/order_db").endswith(
        "/order_db"
    )
    assert validate_local_db_url("DB", "postgresql://u:p@127.0.0.1:5432/order_db")
    assert validate_local_db_url("DB", "postgresql://u:p@host.docker.internal:5432/order_db")

    for bad in ("", "   ", "mysql://localhost/db", "postgresql://user:pass@db.supabase.co:5432/db"):
        with pytest.raises(ValueError):
            validate_local_db_url("DB", bad)


def test_drops_incomplete_boundary_weeks_and_uses_max_organic_date() -> None:
    snap = _make_snapshot(
        num_complete_weeks=10,
        include_incomplete_head=True,
        include_incomplete_tail=True,
        include_trap_and_demo=True,
    )
    weekly = build_weekly_matrix(snap, max_weeks=26)
    # Anchor must be the last organic order day (2026-09-16), NOT trap/demo/now
    assert weekly.window_meta.as_of_sales == "2026-09-16"
    assert weekly.window_meta.last_complete_week == "2026-09-07"
    assert weekly.window_meta.first_complete_week == "2026-07-06"
    assert len(weekly.window_meta.complete_weeks) == 10
    assert weekly.window_meta.dropped_weeks == ("2026-06-29", "2026-09-14")
    assert weekly.window_meta.excluded_trap_orders == 1


def test_trap_and_demo_orders_do_not_change_forecasts() -> None:
    clean = _make_snapshot(num_complete_weeks=12, include_trap_and_demo=False)
    mixed = _make_snapshot(num_complete_weeks=12, include_trap_and_demo=True)

    f_clean = forecast_catalog_demand(build_weekly_matrix(clean))
    f_mixed = forecast_catalog_demand(build_weekly_matrix(mixed))

    assert f_clean.category_forecasts == f_mixed.category_forecasts
    assert f_clean.product_forecasts == f_mixed.product_forecasts
    assert f_clean.category_metrics == f_mixed.category_metrics


def test_causal_selection_has_zero_future_leakage() -> None:
    base = np.array([10, 12, 11, 13, 12, 14, 13, 15, 14, 16, 15, 1000], dtype=float)
    cut = 10
    m1, r1 = _select_best_method(base[:cut], ("naive", "ma4", "ses:0.2", "ses:0.8"))
    # Mutate future values beyond cut
    mutated = base.copy()
    mutated[cut:] = 99999.0
    m2, r2 = _select_best_method(mutated[:cut], ("naive", "ma4", "ses:0.2", "ses:0.8"))
    assert m1 == m2
    np.testing.assert_allclose(r1, r2)


def test_t3_sigma_formula_and_constant_series_mase_na() -> None:
    const_snap = _make_snapshot(num_complete_weeks=12, constant_units_per_week=10)
    bundle = forecast_catalog_demand(build_weekly_matrix(const_snap))

    # Naive in-sample error is 0 on constant series -> MASE must be None ('n/a')
    for row in bundle.category_metrics:
        assert row.mase is None

    # Check T3 product sigma formula: sqrt((share * sigma_c)^2 + F_i)
    cat1 = next(c for c in bundle.category_forecasts if c.category_id == 1)
    p101 = next(p for p in bundle.product_forecasts if p.product_id == 101)
    expected_sigma_week = math.sqrt(
        (p101.category_share * cat1.sigma_weekly) ** 2 + p101.forecast_weekly
    )
    assert p101.sigma_weekly == pytest.approx(expected_sigma_week)
    assert p101.sigma_daily == pytest.approx(expected_sigma_week / math.sqrt(7.0))
    assert bundle.coverage_comparison[0].formula_label.startswith("T3:")
    assert bundle.coverage_comparison[0].all_products_coverage >= (
        bundle.coverage_comparison[1].all_products_coverage
    )


def test_serving_mode_without_product_eval_matches_production_forecasts() -> None:
    snap = _make_snapshot(num_complete_weeks=12, include_trap_and_demo=True)
    weekly = build_weekly_matrix(snap)
    full_bundle = forecast_catalog_demand(weekly, include_product_eval=True)
    fast_bundle = forecast_catalog_demand(weekly, include_product_eval=False)

    assert fast_bundle.category_forecasts == full_bundle.category_forecasts
    assert fast_bundle.product_forecasts == full_bundle.product_forecasts
    assert fast_bundle.category_metrics == full_bundle.category_metrics


def test_g1_zero_eval_categories_excluded_from_naive_wins_and_nonzero_coverage() -> None:
    categories = {
        1: CategoryInfo(1, "ActiveCat"),
        2: CategoryInfo(2, "ZeroEvalCat"),
    }
    products = {
        101: ProductInfo(101, 1, "ActiveCat", "A", 10000.0, True),
        201: ProductInfo(201, 2, "ZeroEvalCat", "Z", 10000.0, True),
    }
    first_monday = date(2026, 7, 6)
    lines: list[OrderLine] = []
    oid = 1
    # Category 1 sells every week (12w); Category 2 sells only weeks 0..3 (0 in eval)
    for w in range(12):
        mon = first_monday + timedelta(days=7 * w)
        sun = mon + timedelta(days=6)
        lines.append(OrderLine(oid, mon, 101, 10 + (w % 2), "organic"))
        lines.append(OrderLine(oid + 1, sun, 101, 1, "organic"))
        oid += 2
        if w < 4:
            lines.append(OrderLine(oid, mon, 201, 5, "organic"))
            oid += 1

    snap = InsightsSnapshot(1, categories, products, tuple(lines), excluded_trap_orders=0)
    bundle = forecast_catalog_demand(build_weekly_matrix(snap))
    cat2 = next(c for c in bundle.category_forecasts if c.category_id == 2)

    assert cat2.beats_or_ties_naive is None
    assert bundle.categories_zero_eval == 1
    assert bundle.categories_beating_naive + bundle.categories_worse_than_naive == 1
    assert bundle.coverage_comparison[0].nonzero_actual_total == 4
    assert bundle.coverage_comparison[0].nonzero_actual_coverage is not None
    assert bundle.data_profile.categories_zero_in_eval == 1
