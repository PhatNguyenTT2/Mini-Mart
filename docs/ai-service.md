# AI Service ↔ Chatbot integration

`ai-service/` holds the recommendation core `hybrid_recsys`: a decoupled Hybrid of a two-tower
Deep branch and association rules (see [`ai-service/README.md`](../ai-service/README.md)), and the
HTTP service the chatbot calls.

## Status

| Item | State |
|------|-------|
| Model and evaluation core | ✅ unit tests + lint in CI (job `ai-service`) |
| HTTP serving (`/recommend`, `/health*`, `/metrics`) | ✅ `hybrid_recsys.serving`, numpy runtime, no torch |
| Bundle export + verify | ✅ `tools/export_bundle.py`, SHA-256 manifest checked at load |
| Docker image | ✅ `ai-service/Dockerfile`, Docker smoke test in CI, in the `deploy-backend.yml` matrix |
| Compose | ✅ always started; chatbot does **not** `depends_on` it |
| Bundle trained on Mini-Mart data | ⏳ waiting on the paper pipeline's `deep-s42` checkpoint (see `ai-service/tools/train_bundle.md`) |

Without a bundle, the service answers `503` on `/health/ready` and `/recommend`. The chatbot then
uses its built-in fallback (content, CF, Apriori, personalization).

## Contract (`backend/services/chatbot/src/services/ai.client.js`)

`POST {AI_SERVICE_URL}/recommend` with a 300 ms SLA and a circuit breaker. `null` means "use fallback".

- **Request:** `{store_id, user_id?, persona_cluster? (0-7, accepted but unused), candidate_product_ids[1..256], context_product_id?}`
- **Response:** `{rankings[{product_id, ai_score, rank}], inference_ms, model_version, bundle_id, history_source, fallback_items}`.
  Every candidate appears exactly once.

## Scoring

1. History: distinct products from delivered and paid orders (`sale_order` + `sale_order_detail`) of
   this customer in this store. Source is `ORDER_DATABASE_URL` (read-only session, 100 ms statement
   timeout, TLS off localhost: `verify-full` when `ORDER_DATABASE_SSLROOTCERT` points to the CA file, e.g. the Supabase root certificate, otherwise `require`; 5-minute TTL cache). If the DB is unavailable or not
   configured, the TRAIN+VAL history stored in the bundle is used instead.
2. `u = normalize(tower([user_emb ; mean(item_vectors[history])]))`. An unknown user gets the mean user embedding.
3. `deep = item_vectors[candidates] @ u`. `rule` = summed pair-rule confidence from the history plus `context_product_id`.
4. `score = z(deep) + λ·z(rule)` over the in-catalog candidates. Ties are broken by ascending id.
   Candidates outside the catalog rank last and are listed in `fallback_items`. They are never dropped.
5. For a store other than the bundle's, no user embedding or bundle history is used.

## Running

```bash
# bundle at backend/.ai-model-bundle (git-ignored) or AI_MODEL_BUNDLE_PATH
docker compose up -d ai-service
curl localhost:8000/health/ready
```

Locally, without Docker: `pip install -e "ai-service[serve]"`, then
`AI_MODEL_BUNDLE_PATH=<dir> ai-serve`.

Metrics: `ai_inference_seconds` (latency histogram), `ai_history_source_total{source}`,
`ai_fallback_items_total`, `ai_recommend_requests_total{status}`, `ai_model_ready`.

The chatbot labels AI-ranked results with source `hybrid_ai`. Older feedback rows still use `two_tower_onnx`.
