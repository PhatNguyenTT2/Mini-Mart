"""Store insights package: read-only organic sales analytics without TEST/VAL leakage."""

from hybrid_recsys.insights.combos import (
    CombosBundle,
    OrganicComboPair,
    extract_organic_combos,
)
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
    DataProfile,
    ForecastBundle,
    MethodEvalRow,
    ProductForecastResult,
    forecast_catalog_demand,
)
from hybrid_recsys.insights.trends import (
    CategoryTrendResult,
    TrendsBundle,
    analyze_category_trends,
    two_sided_rate_ratio_pvalue,
)

__all__ = [
    "LOCAL_INSIGHTS_HOSTS",
    "CategoryForecastResult",
    "CategoryInfo",
    "CategoryTrendResult",
    "CombosBundle",
    "CoverageSummary",
    "DataProfile",
    "ForecastBundle",
    "InsightsCache",
    "InsightsSnapshot",
    "MethodEvalRow",
    "OrderLine",
    "OrganicComboPair",
    "PostgresInsightsLoader",
    "ProductForecastResult",
    "ProductInfo",
    "TrendsBundle",
    "WeeklySalesData",
    "WindowMeta",
    "analyze_category_trends",
    "build_weekly_matrix",
    "extract_organic_combos",
    "forecast_catalog_demand",
    "two_sided_rate_ratio_pvalue",
    "validate_local_db_url",
]
