"""Unit tests for organic co-purchase combo mining (T1)."""

from __future__ import annotations

from datetime import date, timedelta

from hybrid_recsys.insights import (
    CategoryInfo,
    InsightsSnapshot,
    OrderLine,
    ProductInfo,
    build_weekly_matrix,
    extract_organic_combos,
)


def _combo_snapshot() -> InsightsSnapshot:
    categories = {1: CategoryInfo(category_id=1, name="Do uong")}
    products = {
        pid: ProductInfo(
            product_id=pid,
            category_id=1,
            category_name="Do uong",
            name=f"Item-{pid}",
            unit_price=10000.0 * pid,
            is_active=True,
        )
        for pid in (10, 20, 30, 40)
    }
    lines: list[OrderLine] = []
    start = date(2026, 7, 6)
    oid = 1
    # 12 organic orders:
    # - Orders 1..6: pair (10, 20) appears 6 times
    # - Orders 7..10: singletons {30} or {40} to raise lift
    # - Trap orders (101..120): pair (30, 40) appears 20 times as semantic_trap -> MUST BE EXCLUDED!
    for i in range(6):
        day = start + timedelta(days=i * 2)
        lines.append(OrderLine(order_id=oid, order_day=day, product_id=10, quantity=1))
        lines.append(OrderLine(order_id=oid, order_day=day, product_id=20, quantity=1))
        oid += 1
    for i in range(6):
        day = start + timedelta(days=i * 2)
        pid = 30 if i % 2 == 0 else 40
        lines.append(OrderLine(order_id=oid, order_day=day, product_id=pid, quantity=1))
        oid += 1

    # Add semantic_trap pair (30, 40) x 20 -> must NOT enter organic combos!
    for i in range(20):
        day = start + timedelta(days=20 + (i % 5))
        lines.append(
            OrderLine(
                order_id=100 + i,
                order_day=day,
                product_id=30,
                quantity=1,
                benchmark_kind="semantic_trap",
            )
        )
        lines.append(
            OrderLine(
                order_id=100 + i,
                order_day=day,
                product_id=40,
                quantity=1,
                benchmark_kind="semantic_trap",
            )
        )

    return InsightsSnapshot(
        store_id=1,
        categories=categories,
        products=products,
        order_lines=tuple(lines),
        excluded_trap_orders=20,
    )


def test_organic_combos_excludes_trap_pairs_and_computes_lift_support() -> None:
    weekly = build_weekly_matrix(_combo_snapshot(), max_weeks=26)
    bundle = extract_organic_combos(weekly, min_co_count=5, limit=50)

    assert bundle.total_organic_orders == 12
    assert bundle.window_meta["excluded_trap_orders"] == 20
    assert bundle.qualifying_pairs == 1
    pair = bundle.pairs[0]
    assert (pair.product_a_id, pair.product_b_id) == (10, 20)
    assert pair.co_count == 6
    assert abs(pair.support - 0.5) < 1e-9
    assert abs(pair.confidence_a_to_b - 1.0) < 1e-9
    assert abs(pair.lift - 2.0) < 1e-9


def test_combos_respects_min_co_count_and_limit() -> None:
    weekly = build_weekly_matrix(_combo_snapshot(), max_weeks=26)
    empty = extract_organic_combos(weekly, min_co_count=7)
    assert empty.qualifying_pairs == 0
    assert empty.pairs == ()
