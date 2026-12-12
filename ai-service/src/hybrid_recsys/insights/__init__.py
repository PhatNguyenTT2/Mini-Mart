"""Store insights package: read-only organic sales analytics without TEST/VAL leakage."""

from hybrid_recsys.insights.db import (
    LOCAL_INSIGHTS_HOSTS,
    CategoryInfo,
    InsightsCache,
    InsightsSnapshot,
    OrderLine,
    PostgresInsightsLoader,
    ProductInfo,
    WeeklySalesData,
    WindowMeta,
    build_weekly_matrix,
    validate_local_db_url,
)
from hybrid_recsys.insights.forecast import (
    CategoryForecastResult,
    CoverageSummary,
    ForecastBundle,
    MethodEvalRow,
    ProductForecastResult,
    forecast_catalog_demand,
)

__all__ = [
    "LOCAL_INSIGHTS_HOSTS",
    "CategoryForecastResult",
    "CategoryInfo",
    "CoverageSummary",
    "ForecastBundle",
    "InsightsCache",
    "InsightsSnapshot",
    "MethodEvalRow",
    "OrderLine",
    "PostgresInsightsLoader",
    "ProductForecastResult",
    "ProductInfo",
    "WeeklySalesData",
    "WindowMeta",
    "build_weekly_matrix",
    "forecast_catalog_demand",
    "validate_local_db_url",
]
