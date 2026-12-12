const express = require('express');
const jwt = require('jsonwebtoken');
const logger = require('../../../../shared/common/logger');

const VALID_SURFACES = new Set(['home', 'pdp', 'cart', 'substitute']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sanitizeFeedbackMetadata(rawMetadata, topLevelDwellTimeMs) {
  const src = rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)
    ? rawMetadata
    : {};
  const clean = {};

  if (typeof src.surface === 'string' && VALID_SURFACES.has(src.surface)) {
    clean.surface = src.surface;
  }
  if (typeof src.requestId === 'string') {
    const rid = src.requestId.trim();
    if (UUID_RE.test(rid)) {
      clean.requestId = rid.toLowerCase();
    }
  }
  if (src.position !== undefined && src.position !== null && src.position !== '') {
    const pos = Number(src.position);
    if (Number.isInteger(pos) && pos >= 1 && pos <= 50) {
      clean.position = pos;
    }
  }
  const dwellCandidate = src.dwellTimeMs !== undefined ? src.dwellTimeMs : topLevelDwellTimeMs;
  if (dwellCandidate !== undefined && dwellCandidate !== null && dwellCandidate !== '') {
    const dwell = Math.round(Number(dwellCandidate));
    if (Number.isInteger(dwell) && dwell >= 0 && dwell <= 600000) {
      clean.dwellTimeMs = dwell;
    }
  }

  return Object.keys(clean).length > 0 ? clean : null;
}

function extractOptionalCustomerId(authHeader, fallbackToUserId = false) {
  if (!authHeader?.startsWith('Bearer ')) {
    return null;
  }
  try {
    const decoded = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET || 'dev-secret');
    if (fallbackToUserId) {
      return decoded.customerId || decoded.id || null;
    }
    return decoded.customerId || null;
  } catch {
    return null;
  }
}

/**
 * Feedback & Recommendation Surface routes
 *
 * @param {object} hybridService - HybridRecommendationService instance
 * @param {object|null} surfaceService - SurfaceService instance
 */
module.exports = function feedbackRoutes(hybridService, surfaceService = null) {
  const router = express.Router();
  /**
   * POST /api/chatbot/recommendations
   * Body: { storeId, candidateIds?, limit?, surface?, contextProductIds? }
   * User identity is extracted strictly from verified JWT.
   */
  router.post('/recommendations', async (req, res, next) => {
    try {
      const storeId = Number(req.body?.storeId);
      const limit = Math.min(Math.max(Number(req.body?.limit) || 10, 1), 50);
      const rawSurface = typeof req.body?.surface === 'string' ? req.body.surface : 'home';
      const surface = VALID_SURFACES.has(rawSurface) ? rawSurface : 'home';

      const hasCandidateIds = Array.isArray(req.body?.candidateIds) && req.body.candidateIds.length > 0;
      const candidateIds = hasCandidateIds
        ? [...new Set(req.body.candidateIds.map(Number))]
            .filter(id => Number.isInteger(id) && id > 0)
            .slice(0, 5000)
        : null;

      if (!Number.isInteger(storeId) || storeId <= 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'Valid positive storeId is required' }
        });
      }

      if (hasCandidateIds && candidateIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'candidateIds must contain valid positive integers' }
        });
      }

      const contextProductIds = Array.isArray(req.body?.contextProductIds)
        ? [...new Set(req.body.contextProductIds.map(Number))]
            .filter(id => Number.isInteger(id) && id > 0)
            .slice(0, 100)
        : [];

      const userId = extractOptionalCustomerId(req.headers.authorization, false);

      if (surfaceService) {
        const result = await surfaceService.recommend({
          storeId,
          userId,
          candidateIds,
          limit,
          surface,
          contextProductIds
        });
        return res.json({ success: true, data: result });
      }

      if (!candidateIds || candidateIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'storeId and a non-empty candidateIds array are required' }
        });
      }

      const ranked = await hybridService.score(
        candidateIds.map(id => ({ product_id: id })),
        userId,
        storeId,
        'retail',
        { isGeneralRecQuery: true }
      );
      const items = ranked.slice(0, limit).map(r => ({
        productId: Number(r.product_id),
        score: Number(r.final_score),
        source: r.topSource || 'content',
        reason: 'popular',
        reasonProductId: null
      }));
      return res.json({
        success: true,
        data: { items, personalized: userId !== null, surface, requestId: null }
      });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * GET /api/chatbot/related/:productId?storeId=1&k=10&surface=pdp
   */
  router.get('/related/:productId', async (req, res, next) => {
    try {
      const productId = Number(req.params.productId);
      const storeId = req.query.storeId !== undefined ? Number(req.query.storeId) : 1;
      const k = req.query.k !== undefined ? Number(req.query.k) : 10;
      const rawSurface = typeof req.query.surface === 'string' ? req.query.surface : 'pdp';
      const surface = VALID_SURFACES.has(rawSurface) ? rawSurface : 'pdp';

      if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(storeId) || storeId <= 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'Valid positive productId and storeId are required' }
        });
      }

      if (!surfaceService) {
        return res.status(503).json({
          success: false,
          error: { message: 'Related recommendation service unavailable' }
        });
      }

      const userId = extractOptionalCustomerId(req.headers.authorization, false);
      const data = await surfaceService.getRelated({
        productId,
        storeId,
        k: Math.min(Math.max(Number(k) || 10, 1), 50),
        surface,
        userId
      });

      return res.json({ success: true, data });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * POST /api/chatbot/feedback
   * User identity is extracted strictly from JWT (never trusted from request body).
   */
  router.post('/feedback', async (req, res, next) => {
    try {
      const { productId, storeId, source, action, sessionId, sequenceOrder, score, dwellTimeMs, metadata } = req.body || {};
      const userId = extractOptionalCustomerId(req.headers.authorization, true);

      if (!productId || !storeId || !source || !action) {
        return res.status(400).json({
          success: false,
          error: { message: 'Missing required fields: productId, storeId, source, action' }
        });
      }

      const validSources = ['content', 'cf', 'apriori', 'session', 'organic', 'hybrid_ai', 'two_tower_onnx'];
      const validActions = ['recommended', 'hovered', 'clicked', 'added_to_cart', 'purchased'];

      if (!validSources.includes(source)) {
        return res.status(400).json({
          success: false,
          error: { message: `Invalid source. Must be one of: ${validSources.join(', ')}` }
        });
      }
      if (!validActions.includes(action)) {
        return res.status(400).json({
          success: false,
          error: { message: `Invalid action. Must be one of: ${validActions.join(', ')}` }
        });
      }

      const cleanMetadata = sanitizeFeedbackMetadata(metadata, dwellTimeMs);

      await hybridService.recordFeedback(
        userId || null,
        productId,
        storeId,
        source,
        action,
        sessionId || null,
        score ?? null,
        cleanMetadata,
        sequenceOrder ? parseInt(sequenceOrder, 10) : 1
      );

      logger.info({ userId, productId, source, action }, 'Feedback recorded');
      return res.status(201).json({ success: true });
    } catch (err) {
      return next(err);
    }
  });

  return router;
};
