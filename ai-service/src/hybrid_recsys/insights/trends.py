"""Holm-adjusted category trend analysis on complete organic TRAIN ISO weeks."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

from hybrid_recsys.insights.db import WeeklySalesData
from hybrid_recsys.statistics.bootstrap import holm_adjust


@dataclass(frozen=True)
class CategoryTrendResult:
    category_id: int
    category_name: str
    last_4w_units: int
    prev_4w_units: int
    pct_change: float | None
    trend_note: str | None
    p_value: float
    p_holm: float
    trend: str
    history_weekly: tuple[int, ...]


@dataclass(frozen=True)
class TrendsBundle:
    window_meta: dict[str, Any]
    recent_weeks: tuple[str, ...]
    prior_weeks: tuple[str, ...]
    rising_count: int
    declining_count: int
    stable_count: int
    categories: tuple[CategoryTrendResult, ...]


def two_sided_rate_ratio_pvalue(recent_units: int, prior_units: int) -> float:
    """Two-sided Binomial(N, 0.5) p-value comparing two equal-length count windows."""
    recent = max(0, int(recent_units))
    prior = max(0, int(prior_units))
    total = recent + prior
    if total == 0 or recent == prior:
        return 1.0

    smaller = min(recent, prior)
    if total <= 200:
        half_pow = 0.5**total
        tail = sum(math.comb(total, k) * half_pow for k in range(smaller + 1))
        return float(min(1.0, max(0.0, 2.0 * tail)))

    diff = abs(recent - prior)
    z_stat = max(0.0, float(diff) - 1.0) / math.sqrt(float(total))
    p_val = math.erfc(z_stat / math.sqrt(2.0))
    return float(min(1.0, max(0.0, p_val)))


def analyze_category_trends(
    weekly: WeeklySalesData,
    *,
    alpha: float = 0.05,
    min_pct_change: float = 0.15,
) -> TrendsBundle:
    """Compute category 4w-vs-4w trends with Holm correction across all categories (T4)."""
    _, num_weeks = weekly.category_matrix.shape
    complete_weeks = weekly.window_meta.complete_weeks

    if num_weeks >= 8:
        recent_slice = slice(num_weeks - 4, num_weeks)
        prior_slice = slice(num_weeks - 8, num_weeks - 4)
        recent_labels = tuple(complete_weeks[-4:])
        prior_labels = tuple(complete_weeks[-8:-4])
    elif num_weeks >= 2:
        half = num_weeks // 2
        prior_slice = slice(0, half)
        recent_slice = slice(half, half * 2)
        prior_labels = tuple(complete_weeks[:half])
        recent_labels = tuple(complete_weeks[half : half * 2])
    else:
        prior_slice = slice(0, 0)
        recent_slice = slice(0, num_weeks)
        prior_labels = ()
        recent_labels = tuple(complete_weeks)

    raw_rows: list[dict[str, Any]] = []
    raw_pvalues: dict[str, float] = {}

    for c_idx, cid in enumerate(weekly.category_ids):
        series = weekly.category_matrix[c_idx]
        last_4w = round(float(series[recent_slice].sum()))
        prev_4w = round(float(series[prior_slice].sum()))
        trend_note: str | None = None
        if prev_4w > 0:
            pct_change: float | None = float((last_4w - prev_4w) / prev_4w)
        elif last_4w > 0:
            pct_change = None
            trend_note = "new"
        else:
            pct_change = 0.0

        p_val = two_sided_rate_ratio_pvalue(last_4w, prev_4w)
        key = str(cid)
        raw_pvalues[key] = p_val
        raw_rows.append(
            {
                "category_id": cid,
                "category_name": weekly.category_names[cid],
                "last_4w_units": last_4w,
                "prev_4w_units": prev_4w,
                "pct_change": pct_change,
                "trend_note": trend_note,
                "p_value": p_val,
                "history_weekly": tuple(round(float(v)) for v in series),
            }
        )

    adjusted_p = holm_adjust(raw_pvalues) if raw_pvalues else {}

    results: list[CategoryTrendResult] = []
    rising_count = 0
    declining_count = 0
    stable_count = 0

    for row in raw_rows:
        cid = int(row["category_id"])
        p_holm = float(adjusted_p.get(str(cid), 1.0))
        pct = row["pct_change"]
        note = row["trend_note"]
        if p_holm < alpha and (note == "new" or (pct is not None and pct >= min_pct_change)):
            trend = "rising"
            rising_count += 1
        elif p_holm < alpha and pct is not None and pct <= -min_pct_change:
            trend = "declining"
            declining_count += 1
        else:
            trend = "stable"
            stable_count += 1

        results.append(
            CategoryTrendResult(
                category_id=cid,
                category_name=str(row["category_name"]),
                last_4w_units=int(row["last_4w_units"]),
                prev_4w_units=int(row["prev_4w_units"]),
                pct_change=pct,
                trend_note=note,
                p_value=float(row["p_value"]),
                p_holm=p_holm,
                trend=trend,
                history_weekly=row["history_weekly"],
            )
        )

    # Sort deterministically: statistically significant first, then largest absolute change/volume
    trend_priority = {"rising": 0, "declining": 1, "stable": 2}
    results.sort(
        key=lambda item: (
            trend_priority[item.trend],
            item.p_holm,
            -(abs(item.pct_change) if item.pct_change is not None else float("inf")),
            -(item.last_4w_units + item.prev_4w_units),
            item.category_id,
        )
    )

    return TrendsBundle(
        window_meta=weekly.window_meta.to_dict(),
        recent_weeks=recent_labels,
        prior_weeks=prior_labels,
        rising_count=rising_count,
        declining_count=declining_count,
        stable_count=stable_count,
        categories=tuple(results),
    )
