"""Low-cardinality Prometheus metrics for the serving path."""

from prometheus_client import Counter, Gauge, Histogram

REQUESTS = Counter("ai_recommend_requests_total", "Recommendation requests", ["status"])
INFERENCE_SECONDS = Histogram(
    "ai_inference_seconds",
    "Scoring latency inside /recommend (history lookup included)",
    buckets=(0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.5),
)
CANDIDATE_COUNT = Histogram(
    "ai_candidate_count",
    "Candidates per request",
    buckets=(1, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 5000),
)
HISTORY_SOURCE = Counter("ai_history_source_total", "Where user history came from", ["source"])
FALLBACK_ITEMS = Counter("ai_fallback_items_total", "Candidates outside the bundle catalog")
READY = Gauge("ai_model_ready", "Whether a verified model bundle is loaded")
RELATED_REQUESTS = Counter("ai_related_requests_total", "Related item requests", ["status"])
RELATED_SECONDS = Histogram(
    "ai_related_seconds",
    "Scoring latency inside /related",
    buckets=(0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1),
)
