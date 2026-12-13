"""FastAPI transport for the Hybrid runtime; contract matches the chatbot's ai.client.js."""

from __future__ import annotations

import json
import logging
import os
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, cast

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import JSONResponse, Response
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest

from hybrid_recsys.insights import (
    ForecastBundle,
    InsightsCache,
    PostgresInsightsLoader,
    WeeklySalesData,
    analyze_category_trends,
    build_weekly_matrix,
    extract_organic_combos,
    forecast_catalog_demand,
)
from hybrid_recsys.serving.history import OrderHistoryProvider, PostgresSource
from hybrid_recsys.serving.metrics import (
    CANDIDATE_COUNT,
    FALLBACK_ITEMS,
    HISTORY_SOURCE,
    INFERENCE_SECONDS,
    READY,
    RELATED_REQUESTS,
    RELATED_SECONDS,
    REQUESTS,
)
from hybrid_recsys.serving.runtime import HybridRuntime
from hybrid_recsys.serving.schemas import (
    BoughtTogetherItem,
    CategoryForecastItem,
    CategoryTrendItem,
    HealthResponse,
    InsightsCombosResponse,
    InsightsForecastResponse,
    InsightsReorderInputsResponse,
    InsightsTrendsResponse,
    ModelCardResponse,
    OrganicComboPairItem,
    ProductRanking,
    RecommendRequest,
    RecommendResponse,
    RelatedRequest,
    RelatedResponse,
    ReorderInputItem,
    SimilarItem,
    WindowMetaResponse,
)

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Settings:
    bundle_path: Path | None
    order_database_url: str | None
    model_card_path: Path | None = None
    history_timeout_ms: int = 100
    history_ttl_seconds: float = 300.0
    insights_db_url: str | None = None
    insights_catalog_db_url: str | None = None
    insights_cache_ttl_seconds: float = 600.0
    lead_time_days: int = 7
    host: str = "0.0.0.0"
    port: int = 8000
    workers: int = 1

    @classmethod
    def from_env(cls) -> Settings:
        bundle = os.environ.get("AI_MODEL_BUNDLE_PATH")
        model_card = os.environ.get("AI_MODEL_CARD_PATH")
        order_url = os.environ.get("ORDER_DATABASE_URL") or None
        insights_url = os.environ.get("INSIGHTS_DB_URL") or order_url
        catalog_url = (
            os.environ.get("INSIGHTS_CATALOG_DB_URL")
            or os.environ.get("CATALOG_DATABASE_URL")
            or None
        )
        return cls(
            bundle_path=Path(bundle) if bundle else None,
            order_database_url=order_url,
            model_card_path=Path(model_card) if model_card else None,
            history_timeout_ms=int(os.environ.get("AI_HISTORY_TIMEOUT_MS", "100")),
            history_ttl_seconds=float(os.environ.get("AI_HISTORY_TTL_SECONDS", "300")),
            insights_db_url=insights_url,
            insights_catalog_db_url=catalog_url,
            insights_cache_ttl_seconds=float(os.environ.get("INSIGHTS_CACHE_TTL_SECONDS", "600")),
            lead_time_days=max(1, int(os.environ.get("LEAD_TIME_DAYS", "7"))),
            host=os.environ.get("AI_HOST", "0.0.0.0"),
            port=int(os.environ.get("AI_PORT", "8000")),
            workers=int(os.environ.get("AI_WORKERS", "1")),
        )


def _load_offline_model_card(path: Path | None) -> dict[str, Any] | None:
    if path is None or not path.is_file():
        return None
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else {"data": loaded}
    except (OSError, ValueError) as error:
        logger.warning("failed to read AI_MODEL_CARD_PATH (%s): %s", path, error)
        return None


def create_app(
    settings: Settings | None = None,
    *,
    insights_loader: Any | None = None,
) -> FastAPI:
    settings = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.runtime = None
        app.state.history = None
        app.state.load_error = None
        app.state.insights_loader = insights_loader
        app.state.insights_cache = InsightsCache(ttl_seconds=settings.insights_cache_ttl_seconds)
        source = None
        if (
            insights_loader is None
            and settings.insights_db_url
            and settings.insights_catalog_db_url
        ):
            try:
                app.state.insights_loader = PostgresInsightsLoader(
                    settings.insights_db_url,
                    settings.insights_catalog_db_url,
                )
            except Exception as error:
                logger.warning("insights loader disabled: %s", error)
                app.state.insights_loader = None
        try:
            if settings.bundle_path is None:
                raise FileNotFoundError("AI_MODEL_BUNDLE_PATH is not configured")
            runtime = HybridRuntime.load(settings.bundle_path.resolve())
            if settings.order_database_url:
                source = PostgresSource(settings.order_database_url, settings.history_timeout_ms)
                source.start()

            def bundle_history(user_id: int) -> tuple[int, ...] | None:
                return runtime.bundle_history(user_id)

            app.state.history = OrderHistoryProvider(
                source, bundle_history, ttl_seconds=settings.history_ttl_seconds
            )
            app.state.runtime = runtime
            READY.set(1)
            logger.info("bundle %s loaded (%s)", runtime.bundle_id, runtime.model_version)
        except Exception as error:
            app.state.load_error = str(error)
            READY.set(0)
            logger.error("model bundle not loaded: %s", error)
        yield
        if source is not None:
            source.close()
        app.state.runtime = None
        READY.set(0)

    application = FastAPI(title="Mini-Mart AI Service", version="1.0.0", lifespan=lifespan)

    @application.get("/health/live", response_model=HealthResponse)
    def live() -> HealthResponse:
        return HealthResponse(status="live", ready=application.state.runtime is not None)

    def readiness() -> HealthResponse | JSONResponse:
        runtime = cast(HybridRuntime | None, application.state.runtime)
        if runtime is None:
            return JSONResponse(
                status_code=503,
                content=HealthResponse(status="not_ready", ready=False).model_dump(),
            )
        return HealthResponse(
            status="ready",
            ready=True,
            model_version=runtime.model_version,
            bundle_id=runtime.bundle_id,
        )

    application.get("/health/ready", response_model=HealthResponse)(readiness)
    application.get("/health", response_model=HealthResponse)(readiness)

    @application.post(
        "/recommend",
        response_model=RecommendResponse,
        response_model_exclude_none=True,
    )
    def recommend(request: RecommendRequest) -> RecommendResponse:
        runtime = cast(HybridRuntime | None, application.state.runtime)
        provider = cast(OrderHistoryProvider | None, application.state.history)
        if runtime is None or provider is None:
            REQUESTS.labels(status="unavailable").inc()
            raise HTTPException(status_code=503, detail="model bundle is not ready")
        started = time.perf_counter()
        CANDIDATE_COUNT.observe(len(request.candidate_product_ids))
        history = provider.get(request.store_id, request.user_id)
        # Bundle history and user embeddings belong to the bundle's store only.
        same_store = request.store_id == runtime.store_id
        user_id = request.user_id if same_store else None
        if not same_store and history.source == "bundle":
            history = history.__class__((), "none")
        result = runtime.score(
            user_id,
            request.candidate_product_ids,
            history=history.product_ids,
            context_product_id=request.context_product_id,
            context_product_ids=request.context_product_ids,
            explain=request.explain,
            exclude_history=request.exclude_history,
        )
        elapsed = time.perf_counter() - started
        HISTORY_SOURCE.labels(source=history.source).inc()
        FALLBACK_ITEMS.inc(len(result.fallback_items))
        INFERENCE_SECONDS.observe(elapsed)
        REQUESTS.labels(status="ok").inc()
        return RecommendResponse(
            rankings=[
                ProductRanking(
                    product_id=row.product_id,
                    rank=row.rank,
                    ai_score=row.score,
                    deep_z=row.deep_z,
                    rule_z=row.rule_z,
                    because_product_id=row.because_product_id,
                    because_kind=cast(Literal["context", "history"] | None, row.because_kind),
                )
                for row in result.rankings
            ],
            inference_ms=round(elapsed * 1000, 3),
            model_version=runtime.model_version,
            bundle_id=runtime.bundle_id,
            history_source=history.source,
            rule_weight_lambda=runtime.rule_weight_lambda if request.explain else None,
            fallback_items=list(result.fallback_items),
        )

    @application.post("/related", response_model=RelatedResponse)
    def related(request: RelatedRequest) -> RelatedResponse:
        runtime = cast(HybridRuntime | None, application.state.runtime)
        if runtime is None:
            RELATED_REQUESTS.labels(status="unavailable").inc()
            raise HTTPException(status_code=503, detail="model bundle is not ready")
        started = time.perf_counter()
        in_catalog = (
            request.store_id == runtime.store_id and request.product_id in runtime.item_index
        )
        if not in_catalog:
            elapsed = time.perf_counter() - started
            RELATED_SECONDS.observe(elapsed)
            RELATED_REQUESTS.labels(status="ok").inc()
            return RelatedResponse(
                bought_together=[],
                similar=[],
                in_catalog=False,
                bundle_id=runtime.bundle_id,
                inference_ms=round(elapsed * 1000, 3),
            )
        allowed = (
            set(request.candidate_product_ids)
            if request.candidate_product_ids is not None
            else None
        )
        bought_together = [
            BoughtTogetherItem(product_id=pid, confidence=conf)
            for pid, conf in runtime.rules_for(request.product_id, allowed=allowed)[: request.k]
        ]
        similar = [
            SimilarItem(product_id=pid, similarity=sim)
            for pid, sim in runtime.similar_items(request.product_id, request.k, allowed=allowed)
        ]
        elapsed = time.perf_counter() - started
        RELATED_SECONDS.observe(elapsed)
        RELATED_REQUESTS.labels(status="ok").inc()
        return RelatedResponse(
            bought_together=bought_together,
            similar=similar,
            in_catalog=True,
            bundle_id=runtime.bundle_id,
            inference_ms=round(elapsed * 1000, 3),
        )

    @application.get("/model-card", response_model=ModelCardResponse)
    def model_card() -> ModelCardResponse:
        runtime = cast(HybridRuntime | None, application.state.runtime)
        if runtime is None:
            raise HTTPException(status_code=503, detail="model bundle is not ready")
        source = runtime.manifest.get("source")
        dataset_id = source.get("dataset_id") if isinstance(source, dict) else None
        return ModelCardResponse(
            model_version=runtime.model_version,
            bundle_id=runtime.bundle_id,
            dataset_id=str(dataset_id) if dataset_id is not None else None,
            store_id=int(runtime.store_id),
            num_items=int(runtime.manifest.get("num_items", len(runtime.arrays.raw_item_ids))),
            num_users=int(runtime.manifest.get("num_users", len(runtime.arrays.raw_user_ids))),
            rule_weight_lambda=float(runtime.rule_weight_lambda),
            offline_metrics=_load_offline_model_card(settings.model_card_path),
        )

    def _get_weekly_sales(store_id: int, max_weeks: int) -> WeeklySalesData:
        loader = application.state.insights_loader
        if loader is None:
            raise HTTPException(
                status_code=503, detail="insights database loader is not configured"
            )
        cache = cast(InsightsCache, application.state.insights_cache)
        key = f"weekly:{max_weeks}"
        cached = cast(WeeklySalesData | None, cache.get(key, store_id))
        if cached is not None:
            return cached
        try:
            snapshot = loader.load(store_id)
            weekly = build_weekly_matrix(snapshot, max_weeks=max_weeks)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            logger.warning("insights query failed for store %s: %s", store_id, exc)
            raise HTTPException(status_code=503, detail="insights query failed") from exc
        cache.put(key, store_id, weekly)
        return weekly

    def _get_forecast_bundle(store_id: int, max_weeks: int) -> ForecastBundle:
        cache = cast(InsightsCache, application.state.insights_cache)
        key = f"forecast_bundle:{max_weeks}"
        cached = cast(ForecastBundle | None, cache.get(key, store_id))
        if cached is not None:
            return cached
        weekly = _get_weekly_sales(store_id, max_weeks)
        bundle = forecast_catalog_demand(weekly, include_product_eval=False)
        cache.put(key, store_id, bundle)
        return bundle

    @application.get("/insights/forecast", response_model=InsightsForecastResponse)
    def insights_forecast(
        store_id: int = Query(default=1, gt=0),
        max_weeks: int = Query(default=26, ge=2, le=52),
    ) -> InsightsForecastResponse:
        cache = cast(InsightsCache, application.state.insights_cache)
        cache_key = f"forecast_resp:{max_weeks}"
        cached = cast(InsightsForecastResponse | None, cache.get(cache_key, store_id))
        if cached is not None:
            return cached
        bundle = _get_forecast_bundle(store_id, max_weeks)
        resp = InsightsForecastResponse(
            store_id=store_id,
            max_weeks=max_weeks,
            window_meta=WindowMetaResponse(**bundle.window_meta),
            eval_horizon=bundle.eval_horizon,
            eval_week_labels=list(bundle.eval_week_labels),
            categories_beating_naive=bundle.categories_beating_naive,
            categories_worse_than_naive=bundle.categories_worse_than_naive,
            categories_zero_eval=bundle.categories_zero_eval,
            category_forecasts=[
                CategoryForecastItem(
                    category_id=item.category_id,
                    category_name=item.category_name,
                    selected_method=item.selected_method,
                    forecast_weekly=item.forecast_weekly,
                    forecast_2w=item.forecast_2w,
                    sigma_weekly=item.sigma_weekly,
                    backtest_wape=item.backtest_wape,
                    naive_backtest_wape=item.naive_backtest_wape,
                    beats_or_ties_naive=item.beats_or_ties_naive,
                    history_weekly=list(item.history_weekly),
                )
                for item in bundle.category_forecasts
            ],
        )
        cache.put(cache_key, store_id, resp)
        return resp

    @application.get("/insights/trends", response_model=InsightsTrendsResponse)
    def insights_trends(
        store_id: int = Query(default=1, gt=0),
        max_weeks: int = Query(default=26, ge=2, le=52),
    ) -> InsightsTrendsResponse:
        cache = cast(InsightsCache, application.state.insights_cache)
        cache_key = f"trends_resp:{max_weeks}"
        cached = cast(InsightsTrendsResponse | None, cache.get(cache_key, store_id))
        if cached is not None:
            return cached
        weekly = _get_weekly_sales(store_id, max_weeks)
        trends = analyze_category_trends(weekly)
        resp = InsightsTrendsResponse(
            store_id=store_id,
            max_weeks=max_weeks,
            window_meta=WindowMetaResponse(**trends.window_meta),
            recent_weeks=list(trends.recent_weeks),
            prior_weeks=list(trends.prior_weeks),
            rising_count=trends.rising_count,
            declining_count=trends.declining_count,
            stable_count=trends.stable_count,
            categories=[
                CategoryTrendItem(
                    category_id=item.category_id,
                    category_name=item.category_name,
                    last_4w_units=item.last_4w_units,
                    prev_4w_units=item.prev_4w_units,
                    pct_change=item.pct_change,
                    trend_note=item.trend_note,
                    p_value=item.p_value,
                    p_holm=item.p_holm,
                    trend=cast(Literal["rising", "declining", "stable"], item.trend),
                    history_weekly=list(item.history_weekly),
                )
                for item in trends.categories
            ],
        )
        cache.put(cache_key, store_id, resp)
        return resp

    @application.get("/insights/reorder-inputs", response_model=InsightsReorderInputsResponse)
    def insights_reorder_inputs(
        store_id: int = Query(default=1, gt=0),
        max_weeks: int = Query(default=26, ge=2, le=52),
    ) -> InsightsReorderInputsResponse:
        cache = cast(InsightsCache, application.state.insights_cache)
        cache_key = f"reorder_resp:{max_weeks}"
        cached = cast(InsightsReorderInputsResponse | None, cache.get(cache_key, store_id))
        if cached is not None:
            return cached
        bundle = _get_forecast_bundle(store_id, max_weeks)
        resp = InsightsReorderInputsResponse(
            store_id=store_id,
            max_weeks=max_weeks,
            lead_time_days=settings.lead_time_days,
            window_meta=WindowMetaResponse(**bundle.window_meta),
            products=[
                ReorderInputItem(
                    product_id=item.product_id,
                    product_name=item.product_name,
                    category_id=item.category_id,
                    category_name=item.category_name,
                    unit_price=item.unit_price,
                    category_share=item.category_share,
                    forecast_weekly=item.forecast_weekly,
                    forecast_2w=item.forecast_2w,
                    sigma_weekly=item.sigma_weekly,
                    sigma_daily=item.sigma_daily,
                    avg_daily_demand=item.avg_daily_demand,
                    units_last_8w=item.units_last_8w,
                    selected_method=item.selected_method,
                )
                for item in bundle.product_forecasts
            ],
        )
        cache.put(cache_key, store_id, resp)
        return resp

    @application.get("/insights/combos", response_model=InsightsCombosResponse)
    def insights_combos(
        store_id: int = Query(default=1, gt=0),
        max_weeks: int = Query(default=26, ge=2, le=52),
        min_co_count: int = Query(default=5, ge=1, le=500),
        limit: int = Query(default=200, ge=1, le=500),
    ) -> InsightsCombosResponse:
        cache = cast(InsightsCache, application.state.insights_cache)
        cache_key = f"combos_resp:{max_weeks}:{min_co_count}:{limit}"
        cached = cast(InsightsCombosResponse | None, cache.get(cache_key, store_id))
        if cached is not None:
            return cached
        weekly = _get_weekly_sales(store_id, max_weeks)
        combos = extract_organic_combos(weekly, min_co_count=min_co_count, limit=limit)
        resp = InsightsCombosResponse(
            store_id=store_id,
            window_meta=WindowMetaResponse(**combos.window_meta),
            total_organic_orders=combos.total_organic_orders,
            qualifying_pairs=combos.qualifying_pairs,
            pairs=[
                OrganicComboPairItem(
                    product_a_id=item.product_a_id,
                    product_a_name=item.product_a_name,
                    category_a_id=item.category_a_id,
                    category_a_name=item.category_a_name,
                    unit_price_a=item.unit_price_a,
                    product_b_id=item.product_b_id,
                    product_b_name=item.product_b_name,
                    category_b_id=item.category_b_id,
                    category_b_name=item.category_b_name,
                    unit_price_b=item.unit_price_b,
                    co_count=item.co_count,
                    count_a=item.count_a,
                    count_b=item.count_b,
                    support=item.support,
                    confidence_a_to_b=item.confidence_a_to_b,
                    confidence_b_to_a=item.confidence_b_to_a,
                    max_confidence=item.max_confidence,
                    lift=item.lift,
                )
                for item in combos.pairs
            ],
        )
        cache.put(cache_key, store_id, resp)
        return resp

    @application.get("/metrics")
    def metrics() -> Response:
        return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)

    return application


def main() -> None:
    import uvicorn

    logging.basicConfig(level=os.environ.get("AI_LOG_LEVEL", "INFO"))
    settings = Settings.from_env()
    uvicorn.run(
        "hybrid_recsys.serving.app:create_app",
        factory=True,
        host=settings.host,
        port=settings.port,
        workers=settings.workers,
    )


if __name__ == "__main__":
    main()
