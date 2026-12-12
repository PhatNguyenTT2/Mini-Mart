"""Organic co-purchase combo mining strictly from delivered organic TRAIN baskets (T1)."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from itertools import combinations
from typing import Any

from hybrid_recsys.insights.db import WeeklySalesData


@dataclass(frozen=True)
class OrganicComboPair:
    product_a_id: int
    product_a_name: str
    category_a_id: int
    category_a_name: str
    unit_price_a: float
    product_b_id: int
    product_b_name: str
    category_b_id: int
    category_b_name: str
    unit_price_b: float
    co_count: int
    count_a: int
    count_b: int
    support: float
    confidence_a_to_b: float
    confidence_b_to_a: float
    max_confidence: float
    lift: float


@dataclass(frozen=True)
class CombosBundle:
    window_meta: dict[str, Any]
    total_organic_orders: int
    qualifying_pairs: int
    pairs: tuple[OrganicComboPair, ...]


def extract_organic_combos(
    weekly: WeeklySalesData,
    *,
    min_co_count: int = 5,
    min_lift: float = 1.0,
    limit: int = 200,
) -> CombosBundle:
    """Compute organic co-purchase pairs with lift and confidence from order_db baskets only."""
    if min_co_count < 1:
        raise ValueError("min_co_count must be >= 1")
    if limit < 1:
        raise ValueError("limit must be >= 1")

    item_counts: Counter[int] = Counter()
    pair_counts: Counter[tuple[int, int]] = Counter()
    active_products = weekly.product_info
    total_orders = len(weekly.organic_baskets)

    for basket in weekly.organic_baskets:
        active_items = sorted(pid for pid in set(basket) if pid in active_products)
        if not active_items:
            continue
        for pid in active_items:
            item_counts[pid] += 1
        if len(active_items) >= 2:
            for a_id, b_id in combinations(active_items, 2):
                pair_counts[(a_id, b_id)] += 1

    candidates: list[OrganicComboPair] = []
    if total_orders > 0:
        for (a_id, b_id), co_count in pair_counts.items():
            if co_count < min_co_count:
                continue
            count_a = item_counts[a_id]
            count_b = item_counts[b_id]
            if count_a <= 0 or count_b <= 0:
                continue
            support = co_count / total_orders
            p_a = count_a / total_orders
            p_b = count_b / total_orders
            lift = support / (p_a * p_b)
            if lift + 1e-12 < min_lift:
                continue
            conf_ab = co_count / count_a
            conf_ba = co_count / count_b
            info_a = active_products[a_id]
            info_b = active_products[b_id]
            candidates.append(
                OrganicComboPair(
                    product_a_id=a_id,
                    product_a_name=info_a.name,
                    category_a_id=info_a.category_id,
                    category_a_name=info_a.category_name,
                    unit_price_a=info_a.unit_price,
                    product_b_id=b_id,
                    product_b_name=info_b.name,
                    category_b_id=info_b.category_id,
                    category_b_name=info_b.category_name,
                    unit_price_b=info_b.unit_price,
                    co_count=int(co_count),
                    count_a=int(count_a),
                    count_b=int(count_b),
                    support=float(support),
                    confidence_a_to_b=float(conf_ab),
                    confidence_b_to_a=float(conf_ba),
                    max_confidence=float(max(conf_ab, conf_ba)),
                    lift=float(lift),
                )
            )

    candidates.sort(
        key=lambda item: (
            -item.co_count,
            -round(item.max_confidence, 9),
            item.product_a_id,
            item.product_b_id,
        )
    )

    return CombosBundle(
        window_meta=weekly.window_meta.to_dict(),
        total_organic_orders=total_orders,
        qualifying_pairs=len(candidates),
        pairs=tuple(candidates[:limit]),
    )
