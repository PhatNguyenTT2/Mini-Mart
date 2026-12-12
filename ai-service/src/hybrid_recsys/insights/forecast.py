"""Category-first demand forecasting, causal nested backtesting, and T3 product variance."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import numpy as np
from numpy.typing import NDArray

from hybrid_recsys.insights.db import WeeklySalesData

SES_ALPHAS: tuple[float, ...] = (0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9)
CATEGORY_METHODS: tuple[str, ...] = (
    "naive",
    "ma4",
    *(f"ses:{alpha:.1f}" for alpha in SES_ALPHAS),
)
PRODUCT_METHODS: tuple[str, ...] = (*CATEGORY_METHODS, "croston")


def forecast_naive(history: NDArray[np.float64] | list[float]) -> float:
    if len(history) == 0:
        return 0.0
    return float(max(0.0, float(history[-1])))


def forecast_ma4(history: NDArray[np.float64] | list[float]) -> float:
    if len(history) == 0:
        return 0.0
    window = history[-min(4, len(history)) :]
    return float(max(0.0, float(np.mean(window))))


def forecast_ses(history: NDArray[np.float64] | list[float], alpha: float) -> float:
    if len(history) == 0:
        return 0.0
    level = float(history[0])
    for val in history[1:]:
        level = alpha * float(val) + (1.0 - alpha) * level
    return float(max(0.0, level))


def forecast_croston(history: NDArray[np.float64] | list[float], alpha: float = 0.2) -> float:
    """Standard Croston forecast for intermittent demand series."""
    if len(history) == 0:
        return 0.0
    first_pos = -1
    for idx, val in enumerate(history):
        if float(val) > 0.0:
            first_pos = idx
            break
    if first_pos < 0:
        return 0.0

    z_hat = float(history[first_pos])
    p_hat = 1.0
    interval = 1
    for val in history[first_pos + 1 :]:
        v = float(val)
        if v > 0.0:
            z_hat = alpha * v + (1.0 - alpha) * z_hat
            p_hat = alpha * float(interval) + (1.0 - alpha) * p_hat
            interval = 1
        else:
            interval += 1
    return float(max(0.0, z_hat / p_hat)) if p_hat > 0.0 else 0.0


def predict_with_method(history: NDArray[np.float64], method: str) -> float:
    if method == "naive":
        return forecast_naive(history)
    if method == "ma4":
        return forecast_ma4(history)
    if method == "croston":
        return forecast_croston(history)
    if method.startswith("ses:"):
        alpha = float(method.split(":", 1)[1])
        return forecast_ses(history, alpha)
    raise ValueError(f"Unknown forecasting method: {method!r}")


def _compute_wape(actuals: NDArray[np.float64], preds: NDArray[np.float64]) -> float | None:
    denom = float(np.sum(np.abs(actuals)))
    if denom <= 0.0:
        return None
    return float(np.sum(np.abs(actuals - preds)) / denom)


def _selection_loss(actuals: NDArray[np.float64], preds: NDArray[np.float64]) -> float:
    wape = _compute_wape(actuals, preds)
    if wape is not None:
        return wape
    return float(np.mean(np.abs(actuals - preds)))


def _rolling_errors(
    series: NDArray[np.float64],
    method: str,
    horizon: int,
) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    n = len(series)
    if n < 2:
        return np.zeros(0, dtype=np.float64), np.zeros(0, dtype=np.float64)
    steps = min(horizon, n - 1)
    start = n - steps
    actuals = np.empty(steps, dtype=np.float64)
    preds = np.empty(steps, dtype=np.float64)
    for offset, t in enumerate(range(start, n)):
        actuals[offset] = float(series[t])
        preds[offset] = predict_with_method(series[:t], method)
    return actuals, preds


def _select_best_method(
    prefix: NDArray[np.float64],
    candidates: tuple[str, ...],
    *,
    select_horizon: int = 4,
) -> tuple[str, NDArray[np.float64]]:
    """Select candidate minimizing causal rolling WAPE strictly within ``prefix``."""
    if len(prefix) < 2:
        return candidates[0], np.zeros(0, dtype=np.float64)

    best_method = candidates[0]
    best_loss = math.inf
    best_residuals = np.zeros(0, dtype=np.float64)
    for method in candidates:
        actuals, preds = _rolling_errors(prefix, method, select_horizon)
        loss = _selection_loss(actuals, preds)
        if loss + 1e-12 < best_loss:
            best_loss = loss
            best_method = method
            best_residuals = actuals - preds
    return best_method, best_residuals


def _causal_ses_predictions(
    series: NDArray[np.float64],
    outer_indices: list[int],
    *,
    select_horizon: int = 4,
) -> NDArray[np.float64]:
    ses_methods = tuple(f"ses:{alpha:.1f}" for alpha in SES_ALPHAS)
    preds = np.empty(len(outer_indices), dtype=np.float64)
    for offset, t in enumerate(outer_indices):
        chosen, _ = _select_best_method(series[:t], ses_methods, select_horizon=select_horizon)
        preds[offset] = predict_with_method(series[:t], chosen)
    return preds


def _causal_nested_selected(
    series: NDArray[np.float64],
    outer_indices: list[int],
    candidates: tuple[str, ...],
    *,
    select_horizon: int = 4,
) -> tuple[NDArray[np.float64], list[str], list[float]]:
    preds = np.empty(len(outer_indices), dtype=np.float64)
    chosen_methods: list[str] = []
    causal_sigmas: list[float] = []
    for offset, t in enumerate(outer_indices):
        prefix = series[:t]
        chosen, inner_residuals = _select_best_method(
            prefix, candidates, select_horizon=select_horizon
        )
        preds[offset] = predict_with_method(prefix, chosen)
        chosen_methods.append(chosen)
        sigma_val = (
            float(np.sqrt(np.mean(np.square(inner_residuals)))) if inner_residuals.size else 0.0
        )
        causal_sigmas.append(sigma_val)
    return preds, chosen_methods, causal_sigmas


def _pooled_accuracy(
    actuals_list: list[NDArray[np.float64]],
    preds_list: list[NDArray[np.float64]],
    train_prefixes: list[NDArray[np.float64]],
) -> tuple[float | None, float | None]:
    if not actuals_list:
        return None, None
    all_actuals = np.concatenate(actuals_list)
    all_preds = np.concatenate(preds_list)
    wape = _compute_wape(all_actuals, all_preds)
    mae_out = float(np.mean(np.abs(all_actuals - all_preds)))

    naive_diffs: list[NDArray[np.float64]] = []
    for prefix in train_prefixes:
        if len(prefix) >= 2:
            naive_diffs.append(np.abs(np.diff(prefix)))
    if not naive_diffs:
        return wape, None
    mae_naive_in = float(np.mean(np.concatenate(naive_diffs)))
    if mae_naive_in <= 0.0:
        return wape, None
    return wape, float(mae_out / mae_naive_in)


@dataclass(frozen=True)
class MethodEvalRow:
    method: str
    wape: float | None
    mase: float | None
    series_count: int
    observation_count: int


@dataclass(frozen=True)
class CoverageSummary:
    formula_label: str
    z_value: float
    all_products_coverage: float
    all_products_covered: int
    all_products_total: int
    sold_products_coverage: float | None
    sold_products_covered: int
    sold_products_total: int
    nonzero_actual_coverage: float | None
    nonzero_actual_covered: int
    nonzero_actual_total: int


@dataclass(frozen=True)
class DataProfile:
    total_categories: int
    categories_never_sold: int
    categories_with_sales: int
    category_selling_weeks_distribution: dict[str, int]
    min_nonzero_selling_weeks: int | None
    max_nonzero_selling_weeks: int | None
    categories_zero_in_eval: int
    categories_zero_in_last_week: int
    total_products: int
    products_zero_forecast: int
    eval_product_week_zero_rate: float | None
    eval_product_week_nonzero_count: int
    eval_product_week_mean_nonzero: float | None


@dataclass(frozen=True)
class CategoryForecastResult:
    category_id: int
    category_name: str
    selected_method: str
    forecast_weekly: float
    forecast_2w: float
    sigma_weekly: float
    backtest_wape: float | None
    naive_backtest_wape: float | None
    beats_or_ties_naive: bool | None
    history_weekly: tuple[float, ...]


@dataclass(frozen=True)
class ProductForecastResult:
    product_id: int
    product_name: str
    category_id: int
    category_name: str
    unit_price: float
    category_share: float
    forecast_weekly: float
    forecast_2w: float
    sigma_weekly: float
    sigma_daily: float
    avg_daily_demand: float
    units_last_8w: int
    selected_method: str


@dataclass(frozen=True)
class ForecastBundle:
    window_meta: dict[str, Any]
    eval_horizon: int
    eval_week_labels: tuple[str, ...]
    category_metrics: tuple[MethodEvalRow, ...]
    product_metrics: tuple[MethodEvalRow, ...]
    coverage_comparison: tuple[CoverageSummary, ...]
    categories_beating_naive: int
    categories_worse_than_naive: int
    categories_zero_eval: int
    data_profile: DataProfile
    category_forecasts: tuple[CategoryForecastResult, ...]
    product_forecasts: tuple[ProductForecastResult, ...]


def forecast_catalog_demand(
    weekly: WeeklySalesData,
    *,
    eval_horizon: int = 4,
    select_horizon: int = 4,
    z_value: float = 1.65,
    include_product_eval: bool = True,
) -> ForecastBundle:
    """Run causal nested backtest, category selection, and T3 product disaggregation."""
    num_cats, num_weeks = weekly.category_matrix.shape
    eff_eval = min(eval_horizon, max(1, num_weeks - 2)) if num_weeks >= 3 else 1
    outer_indices = (
        list(range(num_weeks - eff_eval, num_weeks)) if num_weeks > eff_eval else [num_weeks - 1]
    )
    eval_labels = tuple(weekly.window_meta.complete_weeks[idx] for idx in outer_indices)

    cat_actuals: list[NDArray[np.float64]] = []
    cat_train_prefixes: list[NDArray[np.float64]] = []
    cat_preds: dict[str, list[NDArray[np.float64]]] = {
        "Naive": [],
        "MA4": [],
        "SES (causal alpha)": [],
        "Selected (Nested Causal)": [],
    }
    cat_causal_forecasts: dict[tuple[int, int], float] = {}
    cat_causal_sigmas: dict[tuple[int, int], float] = {}
    cat_results: list[CategoryForecastResult] = []
    beats_naive_count = 0
    worse_than_naive_count = 0
    zero_eval_count = 0

    for c_idx, cid in enumerate(weekly.category_ids):
        series = weekly.category_matrix[c_idx]
        actual_eval = np.asarray([float(series[t]) for t in outer_indices], dtype=np.float64)
        naive_eval = np.asarray(
            [forecast_naive(series[:t]) for t in outer_indices], dtype=np.float64
        )
        ma4_eval = np.asarray([forecast_ma4(series[:t]) for t in outer_indices], dtype=np.float64)
        ses_eval = _causal_ses_predictions(series, outer_indices, select_horizon=select_horizon)
        sel_eval, _, causal_sigmas = _causal_nested_selected(
            series, outer_indices, CATEGORY_METHODS, select_horizon=select_horizon
        )

        cat_actuals.append(actual_eval)
        cat_train_prefixes.append(series[: outer_indices[0]])
        cat_preds["Naive"].append(naive_eval)
        cat_preds["MA4"].append(ma4_eval)
        cat_preds["SES (causal alpha)"].append(ses_eval)
        cat_preds["Selected (Nested Causal)"].append(sel_eval)

        for pos, t in enumerate(outer_indices):
            cat_causal_forecasts[(cid, t)] = float(sel_eval[pos])
            cat_causal_sigmas[(cid, t)] = float(causal_sigmas[pos])

        prod_method, _ = _select_best_method(
            series, CATEGORY_METHODS, select_horizon=select_horizon
        )
        prod_f_week = predict_with_method(series, prod_method)
        residuals_outer = actual_eval - sel_eval
        sigma_week = float(np.sqrt(np.mean(np.square(residuals_outer))))
        cat_wape = _compute_wape(actual_eval, sel_eval)
        naive_wape = _compute_wape(actual_eval, naive_eval)

        beats: bool | None = None
        if cat_wape is not None and naive_wape is not None:
            if cat_wape <= naive_wape + 1e-12:
                beats_naive_count += 1
                beats = True
            else:
                worse_than_naive_count += 1
                beats = False
        else:
            zero_eval_count += 1

        cat_results.append(
            CategoryForecastResult(
                category_id=cid,
                category_name=weekly.category_names[cid],
                selected_method=prod_method,
                forecast_weekly=prod_f_week,
                forecast_2w=2.0 * prod_f_week,
                sigma_weekly=sigma_week,
                backtest_wape=cat_wape,
                naive_backtest_wape=naive_wape,
                beats_or_ties_naive=beats,
                history_weekly=tuple(float(v) for v in series),
            )
        )

    category_metrics = tuple(
        MethodEvalRow(
            method=label,
            wape=wape,
            mase=mase,
            series_count=num_cats,
            observation_count=num_cats * len(outer_indices),
        )
        for label, preds in cat_preds.items()
        for wape, mase in [_pooled_accuracy(cat_actuals, preds, cat_train_prefixes)]
    )

    cat_result_by_id = {row.category_id: row for row in cat_results}
    prod_index = {pid: idx for idx, pid in enumerate(weekly.product_ids)}
    last_8_start = max(0, num_weeks - 8)

    # Product-level secondary evaluation & T3 empirical coverage check
    prod_actuals: list[NDArray[np.float64]] = []
    prod_train_prefixes: list[NDArray[np.float64]] = []
    prod_preds: dict[str, list[NDArray[np.float64]]] = {
        "Direct Naive": [],
        "Direct MA4": [],
        "Direct SES (causal alpha)": [],
        "Direct Croston": [],
        "Category Top-Down Disaggregation": [],
    }
    cov_new_all = 0
    cov_old_all = 0
    cov_total_all = 0
    cov_new_sold = 0
    cov_old_sold = 0
    cov_total_sold = 0
    cov_new_nonzero = 0
    cov_old_nonzero = 0
    cov_total_nonzero = 0

    product_results: list[ProductForecastResult] = []
    for cid in weekly.category_ids:
        cat_pids = weekly.products_by_category.get(cid, ())
        k_cat = len(cat_pids)
        if k_cat == 0:
            continue
        cat_res = cat_result_by_id[cid]
        cat_total_all_weeks = float(np.sum(weekly.category_matrix[weekly.category_ids.index(cid)]))

        # Pre-compute causal category shares at each outer step t strictly from series[:t]
        cat_totals_before: dict[int, float] = {}
        c_idx = weekly.category_ids.index(cid)
        for t in outer_indices:
            cat_totals_before[t] = float(np.sum(weekly.category_matrix[c_idx, :t]))

        for pid in cat_pids:
            p_idx = prod_index[pid]
            p_series = weekly.product_matrix[p_idx]
            p_info = weekly.product_info[pid]

            if include_product_eval:
                actual_eval = np.asarray(
                    [float(p_series[t]) for t in outer_indices], dtype=np.float64
                )
                naive_eval = np.asarray(
                    [forecast_naive(p_series[:t]) for t in outer_indices], dtype=np.float64
                )
                ma4_eval = np.asarray(
                    [forecast_ma4(p_series[:t]) for t in outer_indices], dtype=np.float64
                )
                ses_eval = _causal_ses_predictions(
                    p_series, outer_indices, select_horizon=select_horizon
                )
                croston_eval = np.asarray(
                    [forecast_croston(p_series[:t]) for t in outer_indices], dtype=np.float64
                )

                topdown_eval = np.empty(len(outer_indices), dtype=np.float64)
                prod_total_before_start = float(np.sum(p_series[: outer_indices[0]])) > 0.0
                for offset, t in enumerate(outer_indices):
                    hist_p_units = float(np.sum(p_series[:t]))
                    share_t = (hist_p_units + 1.0) / (cat_totals_before[t] + float(k_cat))
                    f_i_t = max(0.0, cat_causal_forecasts[(cid, t)] * share_t)
                    topdown_eval[offset] = f_i_t

                    sigma_c_t = cat_causal_sigmas[(cid, t)]
                    sigma_old_t = share_t * sigma_c_t
                    sigma_new_t = math.sqrt((share_t * sigma_c_t) ** 2 + f_i_t)
                    actual_t = float(p_series[t])

                    cov_total_all += 1
                    if actual_t <= f_i_t + z_value * sigma_new_t + 1e-12:
                        cov_new_all += 1
                    if actual_t <= f_i_t + z_value * sigma_old_t + 1e-12:
                        cov_old_all += 1

                    if prod_total_before_start or float(np.sum(p_series)) > 0.0:
                        cov_total_sold += 1
                        if actual_t <= f_i_t + z_value * sigma_new_t + 1e-12:
                            cov_new_sold += 1
                        if actual_t <= f_i_t + z_value * sigma_old_t + 1e-12:
                            cov_old_sold += 1

                    if actual_t > 0.0:
                        cov_total_nonzero += 1
                        if actual_t <= f_i_t + z_value * sigma_new_t + 1e-12:
                            cov_new_nonzero += 1
                        if actual_t <= f_i_t + z_value * sigma_old_t + 1e-12:
                            cov_old_nonzero += 1

                prod_actuals.append(actual_eval)
                prod_train_prefixes.append(p_series[: outer_indices[0]])
                prod_preds["Direct Naive"].append(naive_eval)
                prod_preds["Direct MA4"].append(ma4_eval)
                prod_preds["Direct SES (causal alpha)"].append(ses_eval)
                prod_preds["Direct Croston"].append(croston_eval)
                prod_preds["Category Top-Down Disaggregation"].append(topdown_eval)

            # Final production disaggregation across all complete weeks
            p_total = float(np.sum(p_series))
            share = (p_total + 1.0) / (cat_total_all_weeks + float(k_cat))
            f_week_i = max(0.0, cat_res.forecast_weekly * share)
            # T3: variance includes Poisson/multinomial disaggregation noise F_i
            sigma_week_i = math.sqrt((share * cat_res.sigma_weekly) ** 2 + f_week_i)
            sigma_day_i = sigma_week_i / math.sqrt(7.0)
            units_8w = round(float(np.sum(p_series[last_8_start:])))

            product_results.append(
                ProductForecastResult(
                    product_id=pid,
                    product_name=p_info.name,
                    category_id=cid,
                    category_name=cat_res.category_name,
                    unit_price=p_info.unit_price,
                    category_share=share,
                    forecast_weekly=f_week_i,
                    forecast_2w=2.0 * f_week_i,
                    sigma_weekly=sigma_week_i,
                    sigma_daily=sigma_day_i,
                    avg_daily_demand=f_week_i / 7.0,
                    units_last_8w=units_8w,
                    selected_method=cat_res.selected_method,
                )
            )

    product_metrics = tuple(
        MethodEvalRow(
            method=label,
            wape=wape,
            mase=mase,
            series_count=len(weekly.product_ids),
            observation_count=len(weekly.product_ids) * len(outer_indices),
        )
        for label, preds in prod_preds.items()
        for wape, mase in [_pooled_accuracy(prod_actuals, preds, prod_train_prefixes)]
    )

    coverage_comparison = (
        CoverageSummary(
            formula_label="T3: sqrt((share * sigma_c)^2 + F_i)",
            z_value=z_value,
            all_products_coverage=(cov_new_all / cov_total_all) if cov_total_all else 0.0,
            all_products_covered=cov_new_all,
            all_products_total=cov_total_all,
            sold_products_coverage=(cov_new_sold / cov_total_sold) if cov_total_sold else None,
            sold_products_covered=cov_new_sold,
            sold_products_total=cov_total_sold,
            nonzero_actual_coverage=(
                (cov_new_nonzero / cov_total_nonzero) if cov_total_nonzero else None
            ),
            nonzero_actual_covered=cov_new_nonzero,
            nonzero_actual_total=cov_total_nonzero,
        ),
        CoverageSummary(
            formula_label="Baseline: share * sigma_c (old)",
            z_value=z_value,
            all_products_coverage=(cov_old_all / cov_total_all) if cov_total_all else 0.0,
            all_products_covered=cov_old_all,
            all_products_total=cov_total_all,
            sold_products_coverage=(cov_old_sold / cov_total_sold) if cov_total_sold else None,
            sold_products_covered=cov_old_sold,
            sold_products_total=cov_total_sold,
            nonzero_actual_coverage=(
                (cov_old_nonzero / cov_total_nonzero) if cov_total_nonzero else None
            ),
            nonzero_actual_covered=cov_old_nonzero,
            nonzero_actual_total=cov_total_nonzero,
        ),
    )

    selling_weeks_per_cat = np.sum(weekly.category_matrix > 0.0, axis=1)
    cat_dist = {
        str(k): int(np.sum(selling_weeks_per_cat == k))
        for k in sorted({int(v) for v in selling_weeks_per_cat})
    }
    nonzero_cat_weeks = [int(v) for v in selling_weeks_per_cat if v > 0]
    eval_pw = weekly.product_matrix[:, outer_indices] if weekly.product_matrix.size else np.empty(0)
    eval_pw_nonzero_vals = eval_pw[eval_pw > 0.0] if eval_pw.size else np.empty(0)
    eval_pw_total = int(eval_pw.size)
    eval_pw_nonzero = int(eval_pw_nonzero_vals.size)

    data_profile = DataProfile(
        total_categories=num_cats,
        categories_never_sold=int(np.sum(selling_weeks_per_cat == 0)),
        categories_with_sales=int(np.sum(selling_weeks_per_cat > 0)),
        category_selling_weeks_distribution=cat_dist,
        min_nonzero_selling_weeks=min(nonzero_cat_weeks) if nonzero_cat_weeks else None,
        max_nonzero_selling_weeks=max(nonzero_cat_weeks) if nonzero_cat_weeks else None,
        categories_zero_in_eval=zero_eval_count,
        categories_zero_in_last_week=int(np.sum(weekly.category_matrix[:, -1] <= 0.0))
        if num_weeks > 0
        else num_cats,
        total_products=len(product_results),
        products_zero_forecast=sum(1 for item in product_results if item.forecast_weekly <= 0.0),
        eval_product_week_zero_rate=(
            float((eval_pw_total - eval_pw_nonzero) / eval_pw_total) if eval_pw_total else None
        ),
        eval_product_week_nonzero_count=eval_pw_nonzero,
        eval_product_week_mean_nonzero=(
            float(np.mean(eval_pw_nonzero_vals)) if eval_pw_nonzero else None
        ),
    )

    meta = weekly.window_meta
    window_dict: dict[str, Any] = {
        "as_of_sales": meta.as_of_sales,
        "first_complete_week": meta.first_complete_week,
        "last_complete_week": meta.last_complete_week,
        "complete_weeks": list(meta.complete_weeks),
        "dropped_weeks": list(meta.dropped_weeks),
        "organic_orders": meta.organic_orders,
        "excluded_trap_orders": meta.excluded_trap_orders,
        "source_note": meta.source_note,
    }

    return ForecastBundle(
        window_meta=window_dict,
        eval_horizon=eff_eval,
        eval_week_labels=eval_labels,
        category_metrics=category_metrics,
        product_metrics=product_metrics,
        coverage_comparison=coverage_comparison,
        categories_beating_naive=beats_naive_count,
        categories_worse_than_naive=worse_than_naive_count,
        categories_zero_eval=zero_eval_count,
        data_profile=data_profile,
        category_forecasts=tuple(cat_results),
        product_forecasts=tuple(sorted(product_results, key=lambda item: item.product_id)),
    )
