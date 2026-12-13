"""Validated HTTP request and response models."""

from __future__ import annotations

import math
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator


class RecommendRequest(BaseModel):
    store_id: int = Field(gt=0)
    user_id: int | None = Field(default=None, gt=0)
    persona_cluster: int | None = Field(default=None, ge=0, le=7)
    candidate_product_ids: list[int] = Field(min_length=1, max_length=5000)
    context_product_id: int | None = Field(default=None, gt=0)
    context_product_ids: list[int] = Field(default_factory=list, max_length=100)
    explain: bool = False
    exclude_history: bool = False

    @field_validator("candidate_product_ids")
    @classmethod
    def validate_candidates(cls, values: list[int]) -> list[int]:
        if any(value <= 0 for value in values):
            raise ValueError("candidate IDs must be positive")
        if len(values) != len(set(values)):
            raise ValueError("candidate IDs must be unique")
        return values

    @field_validator("context_product_ids")
    @classmethod
    def validate_context_product_ids(cls, values: list[int]) -> list[int]:
        if any(value <= 0 for value in values):
            raise ValueError("context product IDs must be positive")
        return values


class ProductRanking(BaseModel):
    product_id: int
    rank: int = Field(gt=0)
    ai_score: float
    deep_z: float | None = None
    rule_z: float | None = None
    because_product_id: int | None = None
    because_kind: Literal["context", "history"] | None = None

    @field_validator("ai_score")
    @classmethod
    def validate_score(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("score must be finite")
        return value


class RecommendResponse(BaseModel):
    rankings: list[ProductRanking]
    inference_ms: float = Field(ge=0)
    model_version: str
    bundle_id: str
    history_source: str
    rule_weight_lambda: float | None = None
    fallback_items: list[int] = Field(default_factory=list)


class HealthResponse(BaseModel):
    status: str
    ready: bool
    model_version: str | None = None
    bundle_id: str | None = None


class RelatedRequest(BaseModel):
    store_id: int = Field(gt=0)
    product_id: int = Field(gt=0)
    k: int = Field(default=10, ge=1, le=50)
    candidate_product_ids: list[int] | None = Field(default=None, max_length=5000)

    @field_validator("candidate_product_ids")
    @classmethod
    def validate_related_candidates(cls, values: list[int] | None) -> list[int] | None:
        if values is not None and any(value <= 0 for value in values):
            raise ValueError("candidate IDs must be positive")
        return values


class BoughtTogetherItem(BaseModel):
    product_id: int
    confidence: float


class SimilarItem(BaseModel):
    product_id: int
    similarity: float


class RelatedResponse(BaseModel):
    bought_together: list[BoughtTogetherItem]
    similar: list[SimilarItem]
    in_catalog: bool
    bundle_id: str
    inference_ms: float = Field(ge=0)


class ModelCardResponse(BaseModel):
    model_version: str
    bundle_id: str
    dataset_id: str | None = None
    store_id: int
    num_items: int
    num_users: int
    rule_weight_lambda: float
    offline_metrics: dict[str, Any] | None = None


class WindowMetaResponse(BaseModel):
    as_of_sales: str
    first_complete_week: str
    last_complete_week: str
    complete_weeks: list[str]
    dropped_weeks: list[str]
    organic_orders: int
    excluded_trap_orders: int
    source_note: str


class CategoryForecastItem(BaseModel):
    category_id: int
    category_name: str
    selected_method: str
    forecast_weekly: float
    forecast_2w: float
    sigma_weekly: float
    backtest_wape: float | None = None
    naive_backtest_wape: float | None = None
    beats_or_ties_naive: bool | None = None
    history_weekly: list[float]


class InsightsForecastResponse(BaseModel):
    store_id: int
    max_weeks: int
    window_meta: WindowMetaResponse
    eval_horizon: int
    eval_week_labels: list[str]
    categories_beating_naive: int
    categories_worse_than_naive: int
    categories_zero_eval: int = 0
    category_forecasts: list[CategoryForecastItem]


class CategoryTrendItem(BaseModel):
    category_id: int
    category_name: str
    last_4w_units: int
    prev_4w_units: int
    pct_change: float | None = None
    trend_note: str | None = None
    p_value: float
    p_holm: float
    trend: Literal["rising", "declining", "stable"]
    history_weekly: list[int]


class InsightsTrendsResponse(BaseModel):
    store_id: int
    max_weeks: int
    window_meta: WindowMetaResponse
    recent_weeks: list[str]
    prior_weeks: list[str]
    rising_count: int
    declining_count: int
    stable_count: int
    categories: list[CategoryTrendItem]


class ReorderInputItem(BaseModel):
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


class InsightsReorderInputsResponse(BaseModel):
    store_id: int
    max_weeks: int
    lead_time_days: int
    window_meta: WindowMetaResponse
    products: list[ReorderInputItem]


class OrganicComboPairItem(BaseModel):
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


class InsightsCombosResponse(BaseModel):
    store_id: int
    window_meta: WindowMetaResponse
    total_organic_orders: int
    qualifying_pairs: int
    pairs: list[OrganicComboPairItem]
