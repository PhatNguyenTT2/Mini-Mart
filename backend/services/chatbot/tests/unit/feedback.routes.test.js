jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const feedbackRoutes = require('../../src/routes/feedback.routes');

describe('feedback.routes metadata whitelist & security', () => {
  let hybridService;
  let app;

  beforeEach(() => {
    hybridService = {
      recordFeedback: jest.fn().mockResolvedValue(undefined)
    };
    app = express();
    app.use(express.json());
    app.use('/api/chatbot', feedbackRoutes(hybridService, null));
  });

  it('keeps only whitelisted metadata keys and strips simulated/revenue/orderId/cancelled', async () => {
    const token = jwt.sign({ customerId: 601, id: 601 }, process.env.JWT_SECRET || 'dev-secret');
    const validUuid = '11111111-2222-4333-8444-555555555555';

    const res = await request(app)
      .post('/api/chatbot/feedback')
      .set('Authorization', `Bearer ${token}`)
      .send({
        userId: 999,
        productId: 2130,
        storeId: 1,
        source: 'hybrid_ai',
        action: 'hovered',
        dwellTimeMs: 1850,
        metadata: {
          surface: 'home',
          requestId: validUuid.toUpperCase(),
          position: 3,
          simulated: true,
          revenue: 999999,
          orderId: 'ORD-HACK',
          cancelled: false,
          evil: 'drop table'
        }
      });

    expect(res.status).toBe(201);
    expect(hybridService.recordFeedback).toHaveBeenCalledWith(
      601,
      2130,
      1,
      'hybrid_ai',
      'hovered',
      null,
      null,
      {
        surface: 'home',
        requestId: validUuid,
        position: 3,
        dwellTimeMs: 1850
      },
      1
    );
  });

  it('drops invalid surface, non-UUID requestId, out-of-range position and out-of-range dwellTimeMs', async () => {
    const res = await request(app)
      .post('/api/chatbot/feedback')
      .send({
        productId: 2130,
        storeId: 1,
        source: 'apriori',
        action: 'clicked',
        dwellTimeMs: 9999999,
        metadata: {
          surface: 'unknown_surface',
          requestId: 'not-a-uuid',
          position: 99,
          simulated: 'true',
          revenue: 500
        }
      });

    expect(res.status).toBe(201);
    expect(hybridService.recordFeedback).toHaveBeenCalledWith(
      null,
      2130,
      1,
      'apriori',
      'clicked',
      null,
      null,
      null,
      1
    );
  });

  it('keeps valid dwellTimeMs inside metadata when sent only inside metadata', async () => {
    const res = await request(app)
      .post('/api/chatbot/feedback')
      .send({
        productId: 2130,
        storeId: 1,
        source: 'content',
        action: 'hovered',
        metadata: {
          surface: 'cart',
          position: 2,
          dwellTimeMs: 2100.4
        }
      });

    expect(res.status).toBe(201);
    expect(hybridService.recordFeedback).toHaveBeenCalledWith(
      null,
      2130,
      1,
      'content',
      'hovered',
      null,
      null,
      {
        surface: 'cart',
        position: 2,
        dwellTimeMs: 2100
      },
      1
    );
  });

  it('ignores spoofed body userId on POST /api/chatbot/feedback (uses JWT customerId or null when unauthenticated)', async () => {
    const token = jwt.sign({ customerId: 601, id: 601 }, process.env.JWT_SECRET || 'dev-secret');

    const authRes = await request(app)
      .post('/api/chatbot/feedback')
      .set('Authorization', `Bearer ${token}`)
      .send({
        userId: 999,
        productId: 2130,
        storeId: 1,
        source: 'hybrid_ai',
        action: 'clicked'
      });

    expect(authRes.status).toBe(201);
    expect(hybridService.recordFeedback).toHaveBeenNthCalledWith(
      1, 601, 2130, 1, 'hybrid_ai', 'clicked', null, null, null, 1
    );

    const anonRes = await request(app)
      .post('/api/chatbot/feedback')
      .send({
        userId: 999,
        productId: 2130,
        storeId: 1,
        source: 'hybrid_ai',
        action: 'clicked'
      });

    expect(anonRes.status).toBe(201);
    expect(hybridService.recordFeedback).toHaveBeenNthCalledWith(
      2, null, 2130, 1, 'hybrid_ai', 'clicked', null, null, null, 1
    );

    const badTokenRes = await request(app)
      .post('/api/chatbot/feedback')
      .set('Authorization', 'Bearer bad.token.value')
      .send({
        userId: 999,
        productId: 2130,
        storeId: 1,
        source: 'hybrid_ai',
        action: 'clicked'
      });

    expect(badTokenRes.status).toBe(201);
    expect(hybridService.recordFeedback).toHaveBeenNthCalledWith(
      3, null, 2130, 1, 'hybrid_ai', 'clicked', null, null, null, 1
    );
  });
});
