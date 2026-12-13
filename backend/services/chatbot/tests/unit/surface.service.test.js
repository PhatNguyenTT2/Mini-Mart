jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const SurfaceService = require('../../src/services/surface.service');
const feedbackRoutes = require('../../src/routes/feedback.routes');

describe('SurfaceService & Recommendation Routes', () => {
  let aiClient;
  let hybridService;
  let apiClient;
  let pool;
  let service;

  beforeEach(() => {
    aiClient = {
      scoreProductsDetailed: jest.fn(),
      getRelated: jest.fn()
    };
    hybridService = {
      score: jest.fn(),
      recordFeedback: jest.fn().mockResolvedValue(undefined)
    };
    apiClient = {
      getStoreInventory: jest.fn().mockResolvedValue({
        success: true,
        data: [
          { productId: 1001, quantityOnShelf: 10 },
          { productId: 1002, quantityOnShelf: 5 },
          { productId: 1003, quantityOnShelf: 0 },
          { productId: 1004, quantityOnShelf: 8 }
        ]
      })
    };
    pool = {
      query: jest.fn().mockResolvedValue({ rows: [] })
    };
    service = new SurfaceService({
      aiClient,
      hybridService,
      apiClient,
      pool,
      surfaceTimeoutMs: 800,
      inventoryCacheTtlMs: 60000
    });
  });

  describe('deriveReason (R1 & R2)', () => {
    it('compares lambda * rule_z against deep_z instead of raw rule_z', () => {
      // deep_z=0.6, rule_z=0.9, lambda=0.5 => 0.45 < 0.6 => taste (NOT bought_with)
      const rTaste = service.deriveReason(
        { deep_z: 0.6, rule_z: 0.9, because_product_id: 1002, because_kind: 'context' },
        'order_db',
        0.5
      );
      expect(rTaste).toEqual({ reason: 'taste', reasonProductId: null });

      // deep_z=0.6, rule_z=1.4, lambda=0.5 => 0.70 >= 0.6 => bought_with
      const rBoughtWith = service.deriveReason(
        { deep_z: 0.6, rule_z: 1.4, because_product_id: 1002, because_kind: 'context' },
        'order_db',
        0.5
      );
      expect(rBoughtWith).toEqual({ reason: 'bought_with', reasonProductId: 1002 });

      // history attribution when lambda * rule_z >= deep_z
      const rHistory = service.deriveReason(
        { deep_z: 0.2, rule_z: 0.8, because_product_id: 1001, because_kind: 'history' },
        'order_db',
        0.5
      );
      expect(rHistory).toEqual({ reason: 'because_you_bought', reasonProductId: 1001 });
    });

    it('returns popular when historySource is none and no because_product_id', () => {
      const res = service.deriveReason(
        { deep_z: -0.4, rule_z: 0, because_product_id: null, because_kind: null },
        'none',
        0.5
      );
      expect(res).toEqual({ reason: 'popular', reasonProductId: null });
    });
  });

  describe('inventory caching, filtering & R4/R5', () => {
    it('uses 60s cached in-stock inventory when candidateIds is omitted (R4)', async () => {
      aiClient.scoreProductsDetailed.mockResolvedValue({
        rankings: [
          { product_id: 1002, rank: 1, ai_score: 1.5, deep_z: 1.0, rule_z: 0.0 },
          { product_id: 1001, rank: 2, ai_score: 0.8, deep_z: 0.4, rule_z: 0.0 }
        ],
        historySource: 'order_db',
        ruleWeightLambda: 0.5
      });

      const first = await service.recommend({ storeId: 1, userId: 601, surface: 'home', limit: 5 });
      const second = await service.recommend({ storeId: 1, userId: 601, surface: 'home', limit: 5 });

      expect(apiClient.getStoreInventory).toHaveBeenCalledTimes(1);
      expect(aiClient.scoreProductsDetailed).toHaveBeenCalledWith(
        expect.objectContaining({
          candidateProductIds: [1001, 1002, 1004],
          explain: true,
          excludeHistory: true,
          timeoutMs: 800
        })
      );
      expect(first.requestId).toBeTruthy();
      expect(first.items.map(i => i.productId)).toEqual([1002, 1001]);
      expect(second.items).toHaveLength(2);
      expect(hybridService.recordFeedback).toHaveBeenCalledWith(
        601,
        1002,
        1,
        'hybrid_ai',
        'recommended',
        null,
        1.5,
        expect.objectContaining({ surface: 'home', requestId: first.requestId, position: 1 })
      );
    });

    it('intersects explicit candidateIds with in-stock products (R4)', async () => {
      aiClient.scoreProductsDetailed.mockResolvedValue({
        rankings: [{ product_id: 1001, rank: 1, ai_score: 1.0, deep_z: 0.5, rule_z: 0.0 }],
        historySource: 'none',
        ruleWeightLambda: 0.5
      });

      await service.recommend({
        storeId: 1,
        candidateIds: [1001, 1003], // 1003 is OOS
        surface: 'home'
      });

      expect(aiClient.scoreProductsDetailed).toHaveBeenCalledWith(
        expect.objectContaining({ candidateProductIds: [1001] })
      );
    });

    it('caps fallback candidates at 300 and filters fallback results back to valid candidates (R5)', async () => {
      const largeInventory = Array.from({ length: 5000 }, (_, i) => ({
        productId: i + 1,
        quantityOnShelf: 5
      }));
      apiClient.getStoreInventory.mockResolvedValueOnce({ success: true, data: largeInventory });
      pool.query.mockResolvedValueOnce({
        rows: Array.from({ length: 300 }, (_, i) => ({ product_id: 5000 - i }))
      });
      aiClient.scoreProductsDetailed.mockResolvedValueOnce(null);
      hybridService.score.mockResolvedValueOnce([
        { product_id: 5000, final_score: 0.9, topSource: 'content' },
        { product_id: 999999, final_score: 0.8, topSource: 'cf' }, // OOS / injected outside candidate set
        { product_id: 4999, final_score: 0.7, topSource: 'apriori' }
      ]);

      const res = await service.recommend({ storeId: 1, userId: null, limit: 5, surface: 'home' });

      expect(hybridService.score).toHaveBeenCalledWith(
        expect.any(Array),
        null,
        1,
        'retail',
        expect.objectContaining({ skipAi: true })
      );
      const passedCandidates = hybridService.score.mock.calls[0][0];
      expect(passedCandidates.length).toBeLessThanOrEqual(300);
      expect(res.items.map(i => i.productId)).toEqual([5000, 4999]);
      expect(res.items.every(i => i.reason === 'popular')).toBe(true);
    });
  });

  describe('getRelated & fallbacks', () => {
    it('filters /related results by in-stock inventory and records surface impressions', async () => {
      aiClient.getRelated.mockResolvedValueOnce({
        boughtTogether: [
          { product_id: 1002, confidence: 0.68 },
          { product_id: 1003, confidence: 0.9 } // OOS
        ],
        similar: [
          { product_id: 1004, similarity: 0.85 },
          { product_id: 1003, similarity: 0.99 } // OOS
        ]
      });

      const res = await service.getRelated({ productId: 1001, storeId: 1, k: 5, surface: 'pdp', userId: 601 });

      expect(res.source).toBe('hybrid_ai');
      expect(res.boughtTogether).toEqual([{ productId: 1002, confidence: 0.68 }]);
      expect(res.similar).toEqual([{ productId: 1004, similarity: 0.85 }]);
      expect(hybridService.recordFeedback).toHaveBeenCalledWith(
        601,
        1002,
        1,
        'apriori',
        'recommended',
        null,
        0.68,
        expect.objectContaining({ surface: 'pdp', requestId: res.requestId })
      );
    });

    it('falls back to co_purchase_stats and product_knowledge_base when AI returns null', async () => {
      aiClient.getRelated.mockResolvedValueOnce(null);
      pool.query
        .mockResolvedValueOnce({ rows: [{ product_id: 1002, confidence: 0.52 }] })
        .mockResolvedValueOnce({ rows: [{ product_id: 1004 }] });

      const res = await service.getRelated({ productId: 1001, storeId: 1, k: 5, surface: 'substitute' });

      expect(res.source).toBe('fallback');
      expect(res.boughtTogether).toEqual([{ productId: 1002, confidence: 0.52 }]);
      expect(res.similar).toEqual([{ productId: 1004, similarity: 0.5 }]);
    });

    it('falls back to DB related items when AI reports inCatalog=false (out-of-bundle)', async () => {
      aiClient.getRelated.mockResolvedValueOnce({
        boughtTogether: [],
        similar: [],
        inCatalog: false
      });
      pool.query
        .mockResolvedValueOnce({ rows: [{ product_id: 1002, confidence: 0.45 }] })
        .mockResolvedValueOnce({ rows: [{ product_id: 1004 }] });

      const res = await service.getRelated({ productId: 4999, storeId: 1, k: 5, surface: 'pdp', userId: 601 });

      expect(res.source).toBe('fallback');
      expect(res.boughtTogether).toEqual([{ productId: 1002, confidence: 0.45 }]);
      expect(res.similar).toEqual([{ productId: 1004, similarity: 0.5 }]);
    });
  });

  describe('Routes security & contract', () => {
    let app;

    beforeEach(() => {
      app = express();
      app.use(express.json());
      app.use('/api/chatbot', feedbackRoutes(hybridService, service));
    });

    it('ignores body userId on /recommendations and /feedback, extracting strictly from JWT', async () => {
      aiClient.scoreProductsDetailed.mockResolvedValueOnce({
        rankings: [{ product_id: 1001, rank: 1, ai_score: 1.2, deep_z: 0.8, rule_z: 0.1 }],
        historySource: 'none',
        ruleWeightLambda: 0.5
      });

      // Spoofed userId in body without JWT must be ranked as anonymous (null)
      const anonRes = await request(app)
        .post('/api/chatbot/recommendations')
        .send({ storeId: 1, userId: 999, surface: 'home', limit: 5 });

      expect(anonRes.status).toBe(200);
      expect(anonRes.body.data.personalized).toBe(false);
      expect(aiClient.scoreProductsDetailed).toHaveBeenCalledWith(
        expect.objectContaining({ userId: null })
      );

      // Spoofed userId on /feedback with JWT for customerId=601 must use 601
      const token = jwt.sign({ customerId: 601, id: 601 }, process.env.JWT_SECRET || 'dev-secret');
      const fbRes = await request(app)
        .post('/api/chatbot/feedback')
        .set('Authorization', `Bearer ${token}`)
        .send({ userId: 999, productId: 1001, storeId: 1, source: 'hybrid_ai', action: 'clicked' });

      expect(fbRes.status).toBe(201);
      expect(hybridService.recordFeedback).toHaveBeenCalledWith(
        601,
        1001,
        1,
        'hybrid_ai',
        'clicked',
        null,
        null,
        null,
        1
      );
    });

    it('uses JWT customerId on /recommendations when authenticated and ignores invalid tokens or spoofed body userId', async () => {
      aiClient.scoreProductsDetailed.mockResolvedValue({
        rankings: [{ product_id: 1001, rank: 1, ai_score: 1.4, deep_z: 0.9, rule_z: 0.1 }],
        historySource: 'order_db',
        ruleWeightLambda: 0.5
      });

      const token = jwt.sign({ customerId: 601, id: 601 }, process.env.JWT_SECRET || 'dev-secret');
      const authRes = await request(app)
        .post('/api/chatbot/recommendations')
        .set('Authorization', `Bearer ${token}`)
        .send({ storeId: 1, userId: 999, surface: 'home', limit: 5 });

      expect(authRes.status).toBe(200);
      expect(authRes.body.data.personalized).toBe(true);
      expect(aiClient.scoreProductsDetailed).toHaveBeenLastCalledWith(
        expect.objectContaining({ userId: 601 })
      );

      const badJwtRes = await request(app)
        .post('/api/chatbot/recommendations')
        .set('Authorization', 'Bearer invalid.jwt.token')
        .send({ storeId: 1, userId: 999, surface: 'home', limit: 5 });

      expect(badJwtRes.status).toBe(200);
      expect(badJwtRes.body.data.personalized).toBe(false);
      expect(aiClient.scoreProductsDetailed).toHaveBeenLastCalledWith(
        expect.objectContaining({ userId: null })
      );
    });

    it('serves GET /api/chatbot/related/:productId and validates bad params', async () => {
      aiClient.getRelated.mockResolvedValueOnce({
        boughtTogether: [{ product_id: 1002, confidence: 0.7 }],
        similar: [{ product_id: 1004, similarity: 0.9 }]
      });

      const okRes = await request(app).get('/api/chatbot/related/1001?storeId=1&k=5');
      expect(okRes.status).toBe(200);
      expect(okRes.body.data.source).toBe('hybrid_ai');

      const badRes = await request(app).get('/api/chatbot/related/0?storeId=1');
      expect(badRes.status).toBe(400);
    });

    it('enables excludeHistory only for authenticated home surface (E2)', async () => {
      aiClient.scoreProductsDetailed.mockResolvedValue({
        rankings: [{ product_id: 1001, rank: 1, ai_score: 1.0, deep_z: 0.4, rule_z: 0.0 }],
        historySource: 'order_db',
        ruleWeightLambda: 0.5
      });

      await service.recommend({ storeId: 1, userId: null, surface: 'home', limit: 5 });
      expect(aiClient.scoreProductsDetailed).toHaveBeenLastCalledWith(
        expect.objectContaining({ excludeHistory: false })
      );

      await service.recommend({ storeId: 1, userId: 700, surface: 'cart', contextProductIds: [1002], limit: 5 });
      expect(aiClient.scoreProductsDetailed).toHaveBeenLastCalledWith(
        expect.objectContaining({ excludeHistory: false })
      );

      await service.recommend({ storeId: 1, userId: 700, surface: 'home', limit: 5 });
      expect(aiClient.scoreProductsDetailed).toHaveBeenLastCalledWith(
        expect.objectContaining({ excludeHistory: true })
      );
    });
  });
});
