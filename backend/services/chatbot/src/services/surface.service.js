const crypto = require('crypto');
const logger = require('../../../../shared/common/logger');

const DEFAULT_SURFACE_TIMEOUT_MS = 800;
const DEFAULT_INVENTORY_TTL_MS = 60000;
const FALLBACK_CANDIDATE_CAP = 300;
const MAX_AI_CANDIDATES = 5000;

class SurfaceService {
  constructor({
    aiClient,
    hybridService,
    apiClient,
    pool = null,
    copurchaseRepo = null,
    surfaceTimeoutMs = null,
    inventoryCacheTtlMs = DEFAULT_INVENTORY_TTL_MS
  }) {
    this.aiClient = aiClient;
    this.hybridService = hybridService;
    this.apiClient = apiClient;
    this.pool = pool;
    this.copurchaseRepo = copurchaseRepo;

    const envSurfaceTimeout = Number(process.env.AI_SURFACE_TIMEOUT_MS);
    this.surfaceTimeoutMs = surfaceTimeoutMs
      ?? (Number.isFinite(envSurfaceTimeout) && envSurfaceTimeout > 0
        ? envSurfaceTimeout
        : DEFAULT_SURFACE_TIMEOUT_MS);
    this.inventoryCacheTtlMs = inventoryCacheTtlMs;
    this._inventoryCache = new Map();
  }

  async getInStockProductIds(storeId) {
    const normalizedStoreId = Number(storeId) || 1;
    const now = Date.now();
    const cached = this._inventoryCache.get(normalizedStoreId);
    if (cached && cached.expiresAt > now) {
      return cached.ids;
    }

    let items = null;
    if (this.apiClient?.getStoreInventory) {
      try {
        const res = await this.apiClient.getStoreInventory(normalizedStoreId);
        if (res?.success && Array.isArray(res.data)) {
          items = res.data;
        }
      } catch (err) {
        logger.warn({ err: err.message, storeId: normalizedStoreId }, 'SurfaceService: getStoreInventory failed');
      }
    }

    if (items === null && this.apiClient?.getInventoryPublicSummary) {
      try {
        const res = await this.apiClient.getInventoryPublicSummary(normalizedStoreId);
        if (res?.success && Array.isArray(res.data)) {
          items = res.data;
        }
      } catch (err) {
        logger.warn({ err: err.message, storeId: normalizedStoreId }, 'SurfaceService: getInventoryPublicSummary failed');
      }
    }

    if (items === null) {
      return null;
    }

    const ids = [...new Set(
      items
        .filter(item => Number(item.quantityOnShelf) > 0)
        .map(item => Number(item.productId ?? item.product_id ?? item.id))
        .filter(id => Number.isInteger(id) && id > 0)
    )];

    this._inventoryCache.set(normalizedStoreId, {
      ids,
      expiresAt: now + this.inventoryCacheTtlMs
    });
    return ids;
  }

  deriveReason(ranking, historySource = 'none', ruleWeightLambda = 0.5) {
    const lam = Number.isFinite(Number(ruleWeightLambda)) ? Number(ruleWeightLambda) : 0.5;
    const hasBecause = ranking?.because_product_id != null
      && Number.isFinite(Number(ranking?.rule_z))
      && Number.isFinite(Number(ranking?.deep_z));

    if (hasBecause) {
      const ruleContribution = lam * Number(ranking.rule_z);
      if (ruleContribution >= Number(ranking.deep_z)) {
        const reasonProductId = Number(ranking.because_product_id);
        return {
          reason: ranking.because_kind === 'context' ? 'bought_with' : 'because_you_bought',
          reasonProductId
        };
      }
    }

    if (!historySource || historySource === 'none') {
      return { reason: 'popular', reasonProductId: null };
    }

    if (Number.isFinite(Number(ranking?.deep_z))) {
      return { reason: 'taste', reasonProductId: null };
    }

    return { reason: 'popular', reasonProductId: null };
  }

  async _selectFallbackCandidates(storeId, candidates) {
    if (candidates.length <= FALLBACK_CANDIDATE_CAP) {
      return candidates;
    }

    if (this.pool) {
      try {
        const { rows } = await this.pool.query(
          `SELECT product_id
           FROM product_order_frequency
           WHERE store_id = $1 AND product_id = ANY($2::bigint[])
           ORDER BY order_count DESC, product_id ASC
           LIMIT $3`,
          [storeId, candidates, FALLBACK_CANDIDATE_CAP]
        );
        const prioritized = rows
          .map(row => Number(row.product_id))
          .filter(id => Number.isInteger(id) && id > 0);
        if (prioritized.length >= FALLBACK_CANDIDATE_CAP) {
          return prioritized.slice(0, FALLBACK_CANDIDATE_CAP);
        }
        const seen = new Set(prioritized);
        for (const id of candidates) {
          if (!seen.has(id)) {
            prioritized.push(id);
            seen.add(id);
            if (prioritized.length >= FALLBACK_CANDIDATE_CAP) break;
          }
        }
        return prioritized;
      } catch (err) {
        logger.warn({ err: err.message, storeId }, 'SurfaceService: product_order_frequency query failed');
      }
    }

    return candidates.slice(0, FALLBACK_CANDIDATE_CAP);
  }

  _recordImpressionsFireAndForget(items, { userId, storeId, surface, requestId }) {
    if (!this.hybridService?.recordFeedback || !items.length) return;
    items.forEach((item, index) => {
      void this.hybridService.recordFeedback(
        userId ?? null,
        item.productId,
        storeId,
        item.source,
        'recommended',
        null,
        item.score,
        { surface, requestId, position: index + 1 }
      );
    });
  }

  async recommend({
    storeId,
    userId = null,
    candidateIds = null,
    limit = 10,
    surface = 'home',
    contextProductIds = []
  }) {
    const normalizedStoreId = Number(storeId);
    const normalizedLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
    const normalizedContextIds = [...new Set(
      (Array.isArray(contextProductIds) ? contextProductIds : [])
        .map(Number)
        .filter(id => Number.isInteger(id) && id > 0)
    )].slice(0, 100);
    const contextSet = new Set(normalizedContextIds);
    const requestId = crypto.randomUUID();

    const inStockIds = await this.getInStockProductIds(normalizedStoreId);
    const inStockSet = inStockIds ? new Set(inStockIds) : null;

    let candidates;
    if (Array.isArray(candidateIds) && candidateIds.length > 0) {
      const uniqueInput = [...new Set(candidateIds.map(Number))]
        .filter(id => Number.isInteger(id) && id > 0);
      candidates = inStockSet ? uniqueInput.filter(id => inStockSet.has(id)) : uniqueInput;
    } else {
      candidates = inStockIds ? [...inStockIds] : [];
    }

    if (surface === 'cart' || surface === 'substitute') {
      candidates = candidates.filter(id => !contextSet.has(id));
    }

    candidates = candidates.slice(0, MAX_AI_CANDIDATES);
    if (candidates.length === 0) {
      return {
        items: [],
        requestId,
        personalized: userId !== null,
        surface
      };
    }

    const candidateSet = new Set(candidates);
    let items = null;

    if (this.aiClient?.scoreProductsDetailed) {
      const aiRes = await this.aiClient.scoreProductsDetailed({
        storeId: normalizedStoreId,
        userId: userId ?? null,
        candidateProductIds: candidates,
        contextProductIds: normalizedContextIds,
        explain: true,
        excludeHistory: surface === 'home' && userId !== null,
        timeoutMs: this.surfaceTimeoutMs
      });

      if (aiRes && Array.isArray(aiRes.rankings) && aiRes.rankings.length > 0) {
        items = aiRes.rankings
          .filter(r => candidateSet.has(Number(r.product_id)))
          .slice(0, normalizedLimit)
          .map(r => {
            const { reason, reasonProductId } = this.deriveReason(
              r,
              aiRes.historySource,
              aiRes.ruleWeightLambda
            );
            return {
              productId: Number(r.product_id),
              score: Number(r.ai_score),
              source: 'hybrid_ai',
              reason,
              reasonProductId
            };
          });
      }
    }

    if (items === null) {
      const cappedCandidates = await this._selectFallbackCandidates(normalizedStoreId, candidates);
      const fallbackInput = cappedCandidates.map(id => ({ product_id: id }));
      const ranked = await this.hybridService.score(
        fallbackInput,
        userId ?? null,
        normalizedStoreId,
        'retail',
        {
          isGeneralRecQuery: surface === 'home',
          contextProductId: normalizedContextIds[0] ?? null,
          skipAi: true
        }
      );

      items = (ranked || [])
        .filter(r => candidateSet.has(Number(r.product_id)))
        .slice(0, normalizedLimit)
        .map(r => ({
          productId: Number(r.product_id),
          score: Number(r.final_score) || 0,
          source: r.topSource && r.topSource !== 'hybrid_ai' ? r.topSource : 'content',
          reason: 'popular',
          reasonProductId: null
        }));
    }

    this._recordImpressionsFireAndForget(items, {
      userId,
      storeId: normalizedStoreId,
      surface,
      requestId
    });

    return {
      items,
      requestId,
      personalized: userId !== null,
      surface
    };
  }

  async _fallbackRelated(productId, storeId, k, inStockIds) {
    if (!this.pool) {
      return { boughtTogether: [], similar: [] };
    }

    const inStockParam = Array.isArray(inStockIds) && inStockIds.length > 0 ? inStockIds : null;
    let boughtTogether = [];
    let similar = [];

    try {
      const coQuery = inStockParam
        ? `
          SELECT partner_id AS product_id, confidence, lift, co_purchase_count
          FROM (
            SELECT product_id_b AS partner_id, COALESCE(confidence_ab, 0) AS confidence,
                   COALESCE(lift, 0) AS lift, co_purchase_count
            FROM co_purchase_stats
            WHERE product_id_a = $1 AND store_id = $2
            UNION ALL
            SELECT product_id_a AS partner_id, COALESCE(confidence_ba, 0) AS confidence,
                   COALESCE(lift, 0) AS lift, co_purchase_count
            FROM co_purchase_stats
            WHERE product_id_b = $1 AND store_id = $2
          ) pairs
          WHERE partner_id = ANY($3::bigint[]) AND partner_id <> $1
          ORDER BY confidence DESC, lift DESC, co_purchase_count DESC, partner_id ASC
          LIMIT $4
        `
        : `
          SELECT partner_id AS product_id, confidence, lift, co_purchase_count
          FROM (
            SELECT product_id_b AS partner_id, COALESCE(confidence_ab, 0) AS confidence,
                   COALESCE(lift, 0) AS lift, co_purchase_count
            FROM co_purchase_stats
            WHERE product_id_a = $1 AND store_id = $2
            UNION ALL
            SELECT product_id_a AS partner_id, COALESCE(confidence_ba, 0) AS confidence,
                   COALESCE(lift, 0) AS lift, co_purchase_count
            FROM co_purchase_stats
            WHERE product_id_b = $1 AND store_id = $2
          ) pairs
          WHERE partner_id <> $1
          ORDER BY confidence DESC, lift DESC, co_purchase_count DESC, partner_id ASC
          LIMIT $3
        `;
      const coParams = inStockParam
        ? [productId, storeId, inStockParam, k]
        : [productId, storeId, k];
      const { rows: coRows } = await this.pool.query(coQuery, coParams);
      boughtTogether = coRows.map(r => ({
        productId: Number(r.product_id),
        confidence: Number(r.confidence) || 0
      }));
    } catch (err) {
      logger.warn({ err: err.message, productId, storeId }, 'SurfaceService: fallback co_purchase query failed');
    }

    try {
      const simQuery = inStockParam
        ? `
          SELECT p.product_id
          FROM product_knowledge_base p
          JOIN product_knowledge_base anchor
            ON anchor.product_id = $1 AND anchor.store_id = $2
          WHERE p.store_id = $2
            AND p.product_id <> $1
            AND p.category_name = anchor.category_name
            AND p.is_in_stock = TRUE
            AND p.product_id = ANY($3::bigint[])
          ORDER BY p.quantity_on_shelf DESC, p.product_id ASC
          LIMIT $4
        `
        : `
          SELECT p.product_id
          FROM product_knowledge_base p
          JOIN product_knowledge_base anchor
            ON anchor.product_id = $1 AND anchor.store_id = $2
          WHERE p.store_id = $2
            AND p.product_id <> $1
            AND p.category_name = anchor.category_name
            AND p.is_in_stock = TRUE
          ORDER BY p.quantity_on_shelf DESC, p.product_id ASC
          LIMIT $3
        `;
      const simParams = inStockParam
        ? [productId, storeId, inStockParam, k]
        : [productId, storeId, k];
      const { rows: simRows } = await this.pool.query(simQuery, simParams);
      similar = simRows.map(r => ({
        productId: Number(r.product_id),
        similarity: 0.5
      }));
    } catch (err) {
      logger.warn({ err: err.message, productId, storeId }, 'SurfaceService: fallback category similarity query failed');
    }

    return { boughtTogether, similar };
  }

  async getRelated({
    productId,
    storeId = 1,
    k = 10,
    surface = 'pdp',
    userId = null
  }) {
    const normalizedProductId = Number(productId);
    const normalizedStoreId = Number(storeId) || 1;
    const normalizedK = Math.min(Math.max(Number(k) || 10, 1), 50);
    const requestId = crypto.randomUUID();

    const inStockIds = await this.getInStockProductIds(normalizedStoreId);
    const inStockSet = inStockIds ? new Set(inStockIds) : null;

    let boughtTogether = [];
    let similar = [];
    let source = 'fallback';

    if (this.aiClient?.getRelated) {
      const aiRes = await this.aiClient.getRelated({
        storeId: normalizedStoreId,
        productId: normalizedProductId,
        k: normalizedK,
        candidateProductIds: inStockIds,
        timeoutMs: this.surfaceTimeoutMs
      });

      if (aiRes && aiRes.inCatalog !== false) {
        source = 'hybrid_ai';
        boughtTogether = (aiRes.boughtTogether || [])
          .map(item => ({
            productId: Number(item.product_id),
            confidence: Number(item.confidence)
          }))
          .filter(item => item.productId !== normalizedProductId && (!inStockSet || inStockSet.has(item.productId)))
          .slice(0, normalizedK);

        similar = (aiRes.similar || [])
          .map(item => ({
            productId: Number(item.product_id),
            similarity: Number(item.similarity)
          }))
          .filter(item => item.productId !== normalizedProductId && (!inStockSet || inStockSet.has(item.productId)))
          .slice(0, normalizedK);
      }
    }

    if (source === 'fallback') {
      const fb = await this._fallbackRelated(normalizedProductId, normalizedStoreId, normalizedK, inStockIds);
      boughtTogether = fb.boughtTogether;
      similar = fb.similar;
    }

    const impressionItems = [
      ...boughtTogether.map(item => ({
        productId: item.productId,
        score: item.confidence,
        source: 'apriori'
      })),
      ...similar.map(item => ({
        productId: item.productId,
        score: item.similarity,
        source: source === 'hybrid_ai' ? 'hybrid_ai' : 'content'
      }))
    ];

    this._recordImpressionsFireAndForget(impressionItems, {
      userId,
      storeId: normalizedStoreId,
      surface,
      requestId
    });

    return {
      boughtTogether,
      similar,
      source,
      requestId
    };
  }
}

module.exports = SurfaceService;
