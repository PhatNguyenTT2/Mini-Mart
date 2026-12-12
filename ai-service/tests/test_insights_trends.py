"""Unit tests for Holm-adjusted category trend analysis (T4)."""

from __future__ import annotations

from datetime import date, timedelta

from hybrid_recsys.insights import (
    CategoryInfo,
    InsightsSnapshot,
    OrderLine,
    ProductInfo,
    analyze_category_trends,
    build_weekly_matrix,
    two_sided_rate_ratio_pvalue,
)


def _weekly_snapshot(
    cat_weekly_units: dict[int, list[int]],
    *,
    start_monday: date = date(2026, 7, 6),
) -> InsightsSnapshot:
    categories = {cid: CategoryInfo(category_id=cid, name=f"Cat-{cid}") for cid in cat_weekly_units}
    products = {
        cid * 10: ProductInfo(
            product_id=cid * 10,
            category_id=cid,
            category_name=f"Cat-{cid}",
            name=f"Prod-{cid}",
            unit_price=10000.0,
            is_active=True,
        )
        for cid in cat_weekly_units
    }
    lines: list[OrderLine] = []
    oid = 1
    for cid, weeks in cat_weekly_units.items():
        pid = cid * 10
        for wk_idx, qty in enumerate(weeks):
            if qty <= 0:
                continue
            offset = 0 if wk_idx == 0 else (6 if wk_idx == len(weeks) - 1 else 1)
            lines.append(
                OrderLine(
                    order_id=oid,
                    order_day=start_monday + timedelta(days=wk_idx * 7 + offset),
                    product_id=pid,
                    quantity=qty,
                    benchmark_kind="organic",
                )
            )
            oid += 1
    return InsightsSnapshot(
        store_id=1,
        categories=categories,
        products=products,
        order_lines=tuple(lines),
        excluded_trap_orders=0,
    )


def test_pvalue_handles_equal_zero_and_shifted_counts() -> None:
    assert two_sided_rate_ratio_pvalue(0, 0) == 1.0
    assert two_sided_rate_ratio_pvalue(40, 40) == 1.0
    assert two_sided_rate_ratio_pvalue(400, 100) < 1e-6
    assert two_sided_rate_ratio_pvalue(52, 48) > 0.5


def test_holm_suppresses_borderline_false_positives_across_54_categories() -> None:
    # Cat 1..53 have mild random-like differences; Cat 1 has raw p < 0.05 but fails Holm across 54
    # Exact binomial/normal at 20 vs 8 has N=28, |20-8|=12 -> raw p ~ 0.036, Holm*54 = 1.0.
    series_map: dict[int, list[int]] = {
        1: [2, 2, 2, 2, 2, 2, 2, 2, 5, 5, 5, 5],  # prev=8, recent=20 (raw p ~ 0.036 -> Holm = 1.0)
    }
    for cid in range(2, 55):
        series_map[cid] = [25] * 12

    weekly = build_weekly_matrix(_weekly_snapshot(series_map), max_weeks=26)
    trends = analyze_category_trends(weekly)
    cat1 = next(row for row in trends.categories if row.category_id == 1)

    assert cat1.p_value < 0.05
    assert cat1.p_holm >= 0.05
    assert cat1.trend == "stable"
    assert trends.rising_count == 0
    assert trends.declining_count == 0
    assert trends.stable_count == 54


def test_detects_rising_and_declining_only_when_holm_and_effect_size_hold() -> None:
    # Cat 1 surges strongly (80 -> 280), Cat 2 plunges strongly (280 -> 80),
    # Cat 3 changes strongly statistically (2000 -> 2200) but < 15% magnitude -> stays "stable".
    series_map = {
        1: [10, 10, 10, 10, 20, 20, 20, 20, 70, 70, 70, 70],
        2: [10, 10, 10, 10, 70, 70, 70, 70, 20, 20, 20, 20],
        3: [100, 100, 100, 100, 500, 500, 500, 500, 550, 550, 550, 550],
    }
    weekly = build_weekly_matrix(_weekly_snapshot(series_map), max_weeks=26)
    trends = analyze_category_trends(weekly)
    by_id = {row.category_id: row for row in trends.categories}

    assert by_id[1].trend == "rising"
    assert by_id[1].p_holm < 0.05
    assert by_id[1].pct_change >= 0.15

    assert by_id[2].trend == "declining"
    assert by_id[2].p_holm < 0.05
    assert by_id[2].pct_change <= -0.15

    assert by_id[3].p_holm < 0.05
    assert abs(by_id[3].pct_change) < 0.15
    assert by_id[3].trend == "stable"
    assert trends.rising_count == 1
    assert trends.declining_count == 1
    assert trends.stable_count == 1


def test_g4_zero_prior_window_sets_pct_change_none_and_new_note() -> None:
    series_map = {
        1: [10, 10, 10, 10, 0, 0, 0, 0, 100, 100, 100, 100],
        2: [10, 10, 10, 10, 0, 0, 0, 0, 0, 0, 0, 0],
    }
    weekly = build_weekly_matrix(_weekly_snapshot(series_map), max_weeks=26)
    trends = analyze_category_trends(weekly)
    by_id = {row.category_id: row for row in trends.categories}

    assert by_id[1].prev_4w_units == 0
    assert by_id[1].last_4w_units == 400
    assert by_id[1].pct_change is None
    assert by_id[1].trend_note == "new"
    assert by_id[1].p_holm < 0.05
    assert by_id[1].trend == "rising"

    assert by_id[2].pct_change == 0.0
    assert by_id[2].trend_note is None
    assert by_id[2].trend == "stable"
