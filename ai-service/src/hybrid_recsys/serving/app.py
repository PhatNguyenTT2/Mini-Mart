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

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse, Response
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest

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
    HealthResponse,
    ModelCardResponse,
    ProductRanking,
    RecommendRequest,
    RecommendResponse,
    RelatedRequest,
    RelatedResponse,
    SimilarItem,
)

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Settings:
    bundle_path: Path | None
    order_database_url: str | None
    model_card_path: Path | None = None
    history_timeout_ms: int = 100
    history_ttl_seconds: float = 300.0
    host: str = "0.0.0.0"
    port: int = 8000
    workers: int = 1

    @classmethod
    def from_env(cls) -> Settings:
        bundle = os.environ.get("AI_MODEL_BUNDLE_PATH")
        model_card = os.environ.get("AI_MODEL_CARD_PATH")
        return cls(
            bundle_path=Path(bundle) if bundle else None,
            order_database_url=os.environ.get("ORDER_DATABASE_URL") or None,
            model_card_path=Path(model_card) if model_card else None,
            history_timeout_ms=int(os.environ.get("AI_HISTORY_TIMEOUT_MS", "100")),
            history_ttl_seconds=float(os.environ.get("AI_HISTORY_TTL_SECONDS", "300")),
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


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.runtime = None
        app.state.history = None
        app.state.load_error = None
        source = None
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
