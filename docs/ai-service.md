# AI Service ↔ Chatbot integration

`ai-service/` holds the recommendation core `hybrid_recsys`: a decoupled Hybrid of a two-tower
Deep branch and association rules (see [`ai-service/README.md`](../ai-service/README.md)), and the
FastAPI HTTP service (`hybrid_recsys.serving`) consumed by `chatbot` and offline/local insight workflows.

## Status

| Item | State |
|------|-------|
| Model and evaluation core | ✅ unit tests + `ruff` lint/format in CI (`ai-service`) |
| HTTP serving (`/recommend`, `/related`, `/model-card`, `/health*`, `/metrics`) | ✅ `hybrid_recsys.serving`, NumPy runtime (no PyTorch at serving) |
| Store Insights API (`/insights/forecast`, `/trends`, `/reorder-inputs`, `/combos`) | ✅ Read-only Postgres loader (local-host guarded, 10-minute cache) |
| Bundle export + verify | ✅ `tools/export_bundle.py`, SHA-256 manifest checked at load |
| Docker image | ✅ `ai-service/Dockerfile`, built with `docker-compose.yml` |
| Bundle (`hybrid-deep-s42`) | ✅ Exported for local compose (`backend/.ai-model-bundle`, git-ignored) |

Without a bundle, the service answers `503` on `/health/ready`, `/recommend`, `/related`, and `/model-card`. The `chatbot` service then uses its built-in fallback (`co_purchase_stats`, `product_order_frequency`, and Hybrid Ensemble).

---

## Core Recommendation Contracts

### 1. `POST /recommend` (with `context_product_ids`, `explain`, and `rule_weight_lambda`)

Called by `chatbot` (`ai.client.js`):
- **Chat path (`scoreProducts`):** 300 ms timeout (`AI_TIMEOUT_MS`), independent circuit breaker `'recommend'`.
- **Storefront surfaces (`scoreProductsDetailed`):** 800 ms timeout (`AI_SURFACE_TIMEOUT_MS`), sets `explain: true` and passes up to 100 unique positive `context_product_ids`.
- `candidate_product_ids`: 1 to 5,000 unique positive integers (storefront surfaces filter in-stock items server-side before calling).

**Example Request:**

```json
{
  "store_id": 1,
  "user_id": 601,
  "candidate_product_ids": [2130, 2118, 2558, 3001],
  "context_product_ids": [2130],
  "explain": true
}
```

**Example Response (`200 OK`):**

```json
{
  "rankings": [
    {
      "product_id": 2118,
      "rank": 1,
      "ai_score": 1.8421,
      "deep_z": 0.412,
      "rule_z": 2.8602,
      "because_product_id": 2130,
      "because_kind": "context"
    }
  ],
  "inference_ms": 1.42,
  "model_version": "hybrid-deep-s42",
  "bundle_id": "75b1bb4b492b656a",
  "history_source": "order_db",
  "rule_weight_lambda": 0.5,
  "fallback_items": []
}
```

Note:
- `rule_weight_lambda`, `deep_z`, `rule_z`, `because_product_id`, and `because_kind` are included when `explain: true` (non-null attribution fields only when pair confidence > 0).
- `because_kind` is `"context"` when the highest contributing pair rule came from `context_product_id` / `context_product_ids`, or `"history"` when it came from the customer's purchased items.

#### Reason Code Mapping in `chatbot` & Storefront (`surface.service.js` / `recommendationReason.js`)

`SurfaceService.deriveReason` compares weighted rule contribution $\lambda \cdot \text{rule\_z}$ against $\text{deep\_z}$ so the explanation always matches the actual fused score $\text{deep\_z} + \lambda \cdot \text{rule\_z}$:

| Condition | Backend `reason` Code | UI Vietnamese Label |
|---|---|---|
| `because_product_id != null` and `lambda * rule_z >= deep_z` and `because_kind === 'context'` | `bought_with` | `Thường mua cùng <tên SP>` |
| `because_product_id != null` and `lambda * rule_z >= deep_z` and `because_kind === 'history'` | `because_you_bought` | `Vì bạn đã mua <tên SP>` |
| `history_source !== 'none'` and finite `deep_z` (deep tower dominates) | `taste` | `Hợp sở thích của bạn` |
| Anonymous guest (`history_source === 'none'`) or fallback ranking | `popular` | `Đang được mua nhiều` |
| Out-of-stock / PDP similarity shelf (`SurfaceService.getRelated`) | `similar` | `Sản phẩm tương tự` / `Sản phẩm thay thế tương tự` |

---

### 2. `POST /related` (Bought Together & Item Embedding Similarity)

Independent circuit breaker `'related'` in `ai.client.js` (so errors on `/related` never trip chat or `/recommend` breakers).

**Example Request:**

```json
{
  "store_id": 1,
  "product_id": 2130,
  "k": 10,
  "candidate_product_ids": [2118, 2120, 2558]
}
```

- `k`: integer `1..50` (default `10`).
- `candidate_product_ids`: optional allowlist of up to `5,000` positive IDs (used to filter to currently in-stock items).

**Example Response (`200 OK`):**

```json
{
  "bought_together": [
    { "product_id": 2118, "confidence": 0.68 }
  ],
  "similar": [
    { "product_id": 2120, "similarity": 0.8421 }
  ],
  "in_catalog": true,
  "bundle_id": "75b1bb4b492b656a",
  "inference_ms": 0.58
}
```

When `in_catalog` is `false` (for the ~4.83% of shelf items not in the frozen TRAIN bundle, or another store), `ai-service` returns `200` with empty arrays and `chatbot`'s `SurfaceService.getRelated` transparently falls back to `co_purchase_stats` (rebuilt from organic orders) and `product_knowledge_base` vector similarity (`source = "fallback"`).

---

### 3. `GET /model-card`

Returns active bundle metadata and optional offline benchmark summary.

**Example Response (`200 OK`):**

```json
{
  "model_version": "hybrid-deep-s42",
  "bundle_id": "75b1bb4b492b656a",
  "dataset_id": "benchmark-v5-s42-7f40639b0d-1ace202aaa-canonical-v5.1-family-view",
  "store_id": 1,
  "num_items": 4950,
  "num_users": 4994,
  "rule_weight_lambda": 0.5,
  "offline_metrics": null
}
```

`offline_metrics` is `null` by default unless `AI_MODEL_CARD_PATH` points to an optional JSON file; leave unset for the defense (official numbers are the thesis TEST tables).

---

## Store Insights Endpoints (`ai-service` + `chatbot` Proxy)

All 4 Insights endpoints query **complete Monday–Sunday ISO weeks** anchored at `MAX(order_date)` (`benchmark_kind = 'organic'`, `status = 'delivered'`, `payment_status = 'paid'`, excluding `semantic_trap` and demo orders) and cache responses per store in `InsightsCache` (default `600s`). In `chatbot`, manager/admin routes (`GET /api/chatbot/insights/*` requiring `view_reports`; batch discount `POST` requiring `manage_inventory`) extract `storeId` strictly from the verified JWT.

Query parameters common to `/insights/forecast`, `/insights/trends`, `/insights/reorder-inputs`:
- `store_id` (int > 0, default `1`)
- `max_weeks` (int `2..52`, default `26`)

### 4. `GET /insights/forecast?store_id=1&max_weeks=26`

Causal nested category-level backtest (`Naive`, `MA4`, `SES alpha 0.1..0.9`) returning weekly forecast, 2-week horizon forecast, `sigma_weekly`, and active-category WAPE comparison against Naive (`beats_or_ties_naive = null` when actual sales sum to `0` over the eval horizon).

**Example Response (abbreviated):**

```json
{
  "store_id": 1,
  "max_weeks": 26,
  "window_meta": {
    "as_of_sales": "2026-12-03",
    "first_complete_week": "2026-06-29",
    "last_complete_week": "2026-11-23",
    "complete_weeks": ["2026-06-29", "..."],
    "dropped_weeks": ["2026-06-22", "2026-11-30"],
    "organic_orders": 14250,
    "excluded_trap_orders": 750,
    "source_note": "Orders filtered by status='delivered', payment_status='paid', benchmark_kind='organic'."
  },
  "eval_horizon": 4,
  "eval_week_labels": ["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23"],
  "categories_beating_naive": 10,
  "categories_worse_than_naive": 5,
  "categories_zero_eval": 39,
  "category_forecasts": [
    {
      "category_id": 14,
      "category_name": "Bia",
      "selected_method": "naive",
      "forecast_weekly": 0.0,
      "forecast_2w": 0.0,
      "sigma_weekly": 120.45,
      "backtest_wape": 1.1604,
      "naive_backtest_wape": 1.1604,
      "beats_or_ties_naive": true,
      "history_weekly": [0.0, "..."]
    }
  ]
}
```

### 5. `GET /insights/trends?store_id=1&max_weeks=26`

Two-sided rate comparison (`last_4w_units` vs `prev_4w_units`) across all categories with Holm-Bonferroni correction (`p_holm`) on all 54 categories. When `prev_4w_units == 0` and `last_4w_units > 0`, `pct_change` is `null` and `trend_note` is `"new"` (rendered as `"Mới xuất hiện (0 → N)"`).

**Example Response (abbreviated):**

```json
{
  "store_id": 1,
  "max_weeks": 26,
  "window_meta": { "as_of_sales": "2026-12-03", "...": "..." },
  "recent_weeks": ["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23"],
  "prior_weeks": ["2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26"],
  "rising_count": 15,
  "declining_count": 10,
  "stable_count": 29,
  "categories": [
    {
      "category_id": 89,
      "category_name": "Nước tăng lực, bù khoáng",
      "last_4w_units": 1314,
      "prev_4w_units": 0,
      "pct_change": null,
      "trend_note": "new",
      "p_value": 0.0,
      "p_holm": 0.0,
      "trend": "rising",
      "history_weekly": [0, "..."]
    }
  ]
}
```

### 6. `GET /insights/reorder-inputs?store_id=1&max_weeks=26`

Computes top-down smoothed product shares and daily demand uncertainty ($\sigma_{\text{week}, i} = \sqrt{(w_i \sigma_c)^2 + F_i}$, $\sigma_{\text{daily}, i} = \sigma_{\text{week}, i} / \sqrt{7}$) so `chatbot` computes dynamic reorder point $R = \lceil F_{\text{daily}} \cdot L + 1.65 \cdot \sigma_{\text{daily}} \sqrt{L} \rceil$ against live inventory (`chatbot` also reports `summary.outOfStockNoForecastCount` when SKU stock is 0 and `forecast_weekly == 0`).

**Example Response (abbreviated):**

```json
{
  "store_id": 1,
  "max_weeks": 26,
  "lead_time_days": 7,
  "window_meta": { "as_of_sales": "2026-12-03", "...": "..." },
  "products": [
    {
      "product_id": 2558,
      "product_name": "Cà rốt Đạt Lạt đặc biệt lốc 6 lon 330ml",
      "category_id": 5,
      "category_name": "Rau củ",
      "unit_price": 120000.0,
      "category_share": 0.0412,
      "forecast_weekly": 18.4,
      "forecast_2w": 36.8,
      "sigma_weekly": 7.64,
      "sigma_daily": 2.8876,
      "avg_daily_demand": 2.6286,
      "units_last_8w": 148,
      "selected_method": "naive"
    }
  ]
}
```

### 7. `GET /insights/combos?store_id=1&max_weeks=26&min_co_count=5&limit=200`

Mines canonical co-purchase pairs directly from organic `order_db` baskets (does not read `co_purchase_stats`). Additional query params: `min_co_count` (`1..500`, default `5`), `limit` (`1..500`, default `200`).

**Example Response (abbreviated):**

```json
{
  "store_id": 1,
  "window_meta": { "as_of_sales": "2026-12-03", "...": "..." },
  "total_organic_orders": 14250,
  "qualifying_pairs": 7043,
  "pairs": [
    {
      "product_a_id": 2081,
      "product_a_name": "Tã quần em bé Bobby siêu thấm L68 (9- cao cấp chai 1 lít",
      "category_a_id": 171,
      "category_a_name": "Tã bỉm cho bé",
      "unit_price_a": 1040400.0,
      "product_b_id": 2086,
      "product_b_name": "Tã dán Huggies Dry size M đặc biệt gói 200g",
      "category_b_id": 171,
      "category_b_name": "Tã bỉm cho bé",
      "unit_price_b": 280000.0,
      "co_count": 30,
      "count_a": 30,
      "count_b": 36,
      "support": 0.002105,
      "confidence_a_to_b": 1.0,
      "confidence_b_to_a": 0.8333,
      "max_confidence": 1.0,
      "lift": 395.8333
    }
  ]
}
```

---

## Scoring (`/recommend`)

1. History: distinct products from delivered and paid orders (`sale_order` + `sale_order_detail`) of this customer in this store (`ORDER_DATABASE_URL`, read-only session, 100 ms statement timeout, 5-minute TTL cache; falls back to bundle history when DB is unavailable or unconfigured).
2. `u = normalize(tower([user_emb ; mean(item_vectors[history])]))`. Unknown users receive the mean user embedding.
3. `deep = item_vectors[candidates] @ u`. `rule` = summed pair-rule confidence from history plus `context_product_id` / `context_product_ids`.
4. `score = z(deep) + λ·z(rule)` over in-catalog candidates (`λ = 0.5`). Ties break by ascending `product_id`. Candidates outside the catalog rank last and are returned in `fallback_items` (never dropped).
5. For any store other than the bundle's `store_id`, no bundle user embedding or bundle history is used.

---

## Environment Variables (`ai-service` & `chatbot` Client)

| Variable | Service | Default | Purpose |
|---|---|---|---|
| `AI_MODEL_BUNDLE_PATH` | `ai-service` | — | Path to exported bundle directory (`/models/current` in Docker) |
| `AI_MODEL_CARD_PATH` | `ai-service` | `""` | Optional JSON file path for `/model-card` `offline_metrics` |
| `AI_HOST` / `AI_PORT` / `AI_WORKERS` | `ai-service` | `0.0.0.0` / `8000` / `1` | Uvicorn bind configuration |
| `AI_HISTORY_TIMEOUT_MS` / `AI_HISTORY_TTL_SECONDS` | `ai-service` | `100` / `300` | Read-only order history DB query timeout and cache TTL |
| `ORDER_DATABASE_URL` / `ORDER_DATABASE_SSLROOTCERT` | `ai-service`, `chatbot` | — | Read-only order DB URL (plus optional TLS root cert) |
| `INSIGHTS_DB_URL` | `ai-service` | `ORDER_DATABASE_URL` | Read-only order DB URL for Insights (local-host guarded) |
| `INSIGHTS_CATALOG_DB_URL` | `ai-service` | `CATALOG_DATABASE_URL` | Read-only catalog DB URL for Insights (local-host guarded) |
| `INSIGHTS_CACHE_TTL_SECONDS` | `ai-service` | `600` | In-memory cache TTL per store for Insights responses |
| `LEAD_TIME_DAYS` | `ai-service`, `chatbot` | `7` | Supplier lead time $L$ (days) for reorder-point safety stock |
| `AI_TIMEOUT_MS` | `chatbot` | `300` | Chat `/recommend` SLA timeout |
| `AI_SURFACE_TIMEOUT_MS` | `chatbot` | `800` | Surface `/recommend` & `/related` timeout |
| `INSIGHTS_TIMEOUT_MS` | `chatbot` | `5000` | Timeout on `/insights/*` calls with isolated circuit breaker |

---

## Local-Host Database Safety Guard

To prevent offline scripts or Insights loaders from ever mutating or overloading remote/production databases:
- **Python (`ai-service/src/hybrid_recsys/insights/db.py`):** `validate_local_db_url(env_name, raw_url)` accepts only `postgresql://` or `postgres://` URLs whose hostname is in `{"localhost", "127.0.0.1", "::1", "host.docker.internal"}` and opens connections read-only.
- **Node.js (`backend/scripts/local-db-guard.js`):** `assertLocalDbUrl(envName, rawUrl, { allowDockerHostRewrite })` accepts only `localhost` or `127.0.0.1` (optionally rewriting `host.docker.internal -> 127.0.0.1` for host CLI scripts reading `.env.local`), forces `ssl: false`, and throws immediately on any remote host or empty URL.

---

## Running & Metrics

```powershell
# Docker local stack (includes ai-service & chatbot)
Push-Location backend
docker compose --env-file .env.local -f docker-compose.yml up -d
Invoke-WebRequest http://127.0.0.1:8000/health/ready -UseBasicParsing
Pop-Location
```

Prometheus metrics (`/metrics`): `ai_inference_seconds`, `ai_history_source_total{source}`, `ai_fallback_items_total`, `ai_recommend_requests_total{status}`, `ai_model_ready`, `ai_related_requests_total{status}`, `ai_related_seconds`.

The chatbot labels AI-ranked results with source `hybrid_ai`. Older feedback rows still use `two_tower_onnx`.
