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
