jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

jest.mock('../../../../shared/auth-middleware', () => {
  const mockJwt = require('jsonwebtoken');
  return {
    verifyToken: (req, res, next) => {
      const auth = req.headers.authorization;
      if (!auth || !auth.startsWith('Bearer ')) {
        return next({ statusCode: 401, message: 'No token provided' });
      }
      try {
        req.user = mockJwt.verify(auth.slice(7), process.env.JWT_SECRET || 'dev-secret');
        return next();
      } catch {
        return next({ statusCode: 401, message: 'Invalid token' });
      }
    },
    requirePermission: (permissionCode) => (req, res, next) => {
      const perms = req.user?.permissions || [];
      if (!perms.includes(permissionCode)) {
        return next({ statusCode: 403, message: `Permission required: ${permissionCode}` });
      }
      return next();
    }
  };
});

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { ValidationError, AppError } = require('../../../../shared/common/errors');
const insightsRoutes = require('../../src/routes/insights.routes');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';

function makeToken(permissions, role = 'Store Manager') {
  return jwt.sign({ id: 2, role, storeId: 1, permissions }, JWT_SECRET);
}

function buildApp(insightsService) {
  const app = express();
  app.use(express.json());
  app.use('/api/chatbot', insightsRoutes({ insightsService }));
  app.use((err, req, res, _next) => {
    res.status(err.statusCode || 500).json({ success: false, error: err.message });
  });
  return app;
}

describe('insights.routes (RBAC & validation)', () => {
  const mockService = {
    getReorderSuggestions: jest.fn(),
    getTrendsAndRisks: jest.fn(),
    getComboSuggestions: jest.fn(),
    applyBatchDiscount: jest.fn()
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('rejects anonymous (401) and customer lacking view_reports (403)', async () => {
    const app = buildApp(mockService);
    const anonRes = await request(app).get('/api/chatbot/insights/reorder');
    expect(anonRes.status).toBe(401);

    const customerToken = makeToken([], 'customer');
    for (const url of [
      '/api/chatbot/insights/reorder',
      '/api/chatbot/insights/trends',
      '/api/chatbot/insights/combos'
    ]) {
      const res = await request(app).get(url).set('Authorization', `Bearer ${customerToken}`);
      expect(res.status).toBe(403);
    }
    expect(mockService.getReorderSuggestions).not.toHaveBeenCalled();
  });

  test('requires manage_inventory for batch discount POST while view_reports suffices for GET', async () => {
    const app = buildApp(mockService);
    const reportsOnlyToken = makeToken(['view_reports']);
    mockService.getTrendsAndRisks.mockResolvedValue({ categories: [] });

    const getRes = await request(app)
      .get('/api/chatbot/insights/trends')
      .set('Authorization', `Bearer ${reportsOnlyToken}`);
    expect(getRes.status).toBe(200);

    const postForbidden = await request(app)
      .post('/api/chatbot/insights/batches/42/discount')
      .set('Authorization', `Bearer ${reportsOnlyToken}`)
      .send({ discountPercentage: 20 });
    expect(postForbidden.status).toBe(403);

    const managerToken = makeToken(['view_reports', 'manage_inventory']);
    mockService.applyBatchDiscount.mockResolvedValue({
      batchId: 42,
      discountPercentage: 20,
      promotionApplied: 'perishable'
    });
    const postOk = await request(app)
      .post('/api/chatbot/insights/batches/42/discount')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ discountPercentage: 20 });
    expect(postOk.status).toBe(200);
    expect(postOk.body.data.batchId).toBe(42);
  });

  test('surfaces ValidationError (400) and AI unavailability (503)', async () => {
    const app = buildApp(mockService);
    const managerToken = makeToken(['view_reports', 'manage_inventory']);

    mockService.applyBatchDiscount.mockRejectedValue(new ValidationError('invalid pct'));
    const badRes = await request(app)
      .post('/api/chatbot/insights/batches/42/discount')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ discountPercentage: 95 });
    expect(badRes.status).toBe(400);

    mockService.getComboSuggestions.mockRejectedValue(new AppError('AI down', 503));
    const unavailableRes = await request(app)
      .get('/api/chatbot/insights/combos')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(unavailableRes.status).toBe(503);
  });

  test('G3: ignores ?storeId query override and uses JWT storeId; rejects missing storeId with 403', async () => {
    const app = buildApp(mockService);
    const store1Manager = makeToken(['view_reports', 'manage_inventory']);
    mockService.getReorderSuggestions.mockResolvedValue({ storeId: 1, items: [] });
    mockService.getTrendsAndRisks.mockResolvedValue({ storeId: 1, categories: [] });
    mockService.getComboSuggestions.mockResolvedValue({ storeId: 1, combos: [] });
    mockService.applyBatchDiscount.mockResolvedValue({ batchId: 42, discountPercentage: 20 });

    const r1 = await request(app)
      .get('/api/chatbot/insights/reorder?storeId=2')
      .set('Authorization', `Bearer ${store1Manager}`);
    expect(r1.status).toBe(200);
    expect(mockService.getReorderSuggestions).toHaveBeenCalledWith(1, expect.any(Object));

    const r2 = await request(app)
      .get('/api/chatbot/insights/trends?storeId=2')
      .set('Authorization', `Bearer ${store1Manager}`);
    expect(r2.status).toBe(200);
    expect(mockService.getTrendsAndRisks).toHaveBeenCalledWith(1, expect.any(Object));

    const r3 = await request(app)
      .get('/api/chatbot/insights/combos?storeId=2')
      .set('Authorization', `Bearer ${store1Manager}`);
    expect(r3.status).toBe(200);
    expect(mockService.getComboSuggestions).toHaveBeenCalledWith(1, expect.any(Object));

    const r4 = await request(app)
      .post('/api/chatbot/insights/batches/42/discount?storeId=2')
      .set('Authorization', `Bearer ${store1Manager}`)
      .send({ discountPercentage: 20 });
    expect(r4.status).toBe(200);
    expect(mockService.applyBatchDiscount).toHaveBeenCalledWith(1, 42, 20, expect.any(Object));

    const noStoreToken = jwt.sign(
      { id: 9, role: 'Store Manager', permissions: ['view_reports', 'manage_inventory'] },
      JWT_SECRET
    );
    const forbidden = await request(app)
      .get('/api/chatbot/insights/reorder')
      .set('Authorization', `Bearer ${noStoreToken}`);
    expect(forbidden.status).toBe(403);
  });
});
