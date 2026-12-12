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

const statsRoutes = require('../../src/routes/stats.routes');
const WeightLearner = require('../../src/services/weight-learner');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';

function makeToken(permissions) {
  return jwt.sign({ id: 10, role: 'manager', permissions }, JWT_SECRET);
}

/**
 * In-memory PostgreSQL double supporting /stats/recommendations, /stats/feedback-stream,
 * /admin/simulated-feedback, /admin/force-learn, WeightLearner, and /admin/reset-demo.
 */
function createStatsPoolDouble(initialFeedback = []) {
  let nextId = initialFeedback.length + 1;
  const rows = initialFeedback.map((r, idx) => ({
    id: r.id ?? idx + 1,
    user_id: r.user_id ?? 601,
    product_id: r.product_id ?? 2130,
    store_id: r.store_id ?? 1,
    source: r.source ?? 'hybrid_ai',
    action: r.action ?? 'recommended',
    recommendation_score: r.recommendation_score ?? 0.8,
    metadata: r.metadata ? { ...r.metadata } : null,
    created_at: r.created_at || new Date()
  }));

  const weightsHistory = [];
  let weightsRow = { store_id: 1, alpha: 0.4, beta: 0.25, gamma: 0.25, delta: 0.1 };

  function matchFilters(r, { storeId, days, surface, simulated }) {
    if (Number(r.store_id) !== Number(storeId)) return false;
    if (days !== undefined) {
      const cutoff = Date.now() - Number(days) * 24 * 60 * 60 * 1000;
      if (new Date(r.created_at).getTime() <= cutoff) return false;
    }
    const rowSurface = r.metadata?.surface ? String(r.metadata.surface) : '';
    if (surface === 'chat') {
      if (rowSurface !== '') return false;
    } else if (surface && surface !== 'all') {
      if (rowSurface !== surface) return false;
    }
    const isSim = String(r.metadata?.simulated || 'false') === 'true';
    if (simulated === 'exclude' && isSim) return false;
    if (simulated === 'only' && !isSim) return false;
    return true;
  }

  function extractFiltersFromSql(sql, params, hasDays = true) {
    let idx = hasDays ? 2 : 1;
    let surface = 'all';
    let simulated = 'include';
    if (sql.includes("AND COALESCE(metadata->>'surface', '') = ''")) {
      surface = 'chat';
    } else if (sql.includes("metadata->>'surface' = $")) {
      surface = params[idx++];
    }
    if (sql.includes("COALESCE(metadata->>'simulated', 'false') <> 'true'")) {
      simulated = 'exclude';
    } else if (sql.includes("metadata->>'simulated' = 'true'")) {
      simulated = 'only';
    }
    return { surface, simulated };
  }

  const executeQuery = async (sql, params = []) => {
    // 1. /stats/recommendations — actionStats
    if (sql.includes('SELECT action, COUNT(*)::int AS count')) {
      const [storeId, days] = params;
      const { surface, simulated } = extractFiltersFromSql(sql, params, true);
      const counts = {};
      for (const r of rows) {
        if (!matchFilters(r, { storeId, days, surface, simulated })) continue;
        if (r.source === 'organic') continue;
        if (r.action === 'purchased' && String(r.metadata?.cancelled || 'false') === 'true') continue;
        counts[r.action] = (counts[r.action] || 0) + 1;
      }
      return { rows: Object.entries(counts).map(([action, count]) => ({ action, count })) };
    }

    // 2. WeightLearner & /stats/recommendations — sourceStats
    if (sql.includes("source IN ('content', 'cf', 'apriori')")) {
      // WeightLearner stats query
      const [storeId] = params;
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      const grouped = new Map();
      for (const r of rows) {
        if (
          Number(r.store_id) !== Number(storeId) ||
          !['content', 'cf', 'apriori'].includes(r.source) ||
          new Date(r.created_at).getTime() <= cutoff
        ) {
          continue;
        }
        if (!grouped.has(r.source)) {
          grouped.set(r.source, {
            source: r.source,
            recommended: 0,
            purchased: 0,
            clicked: 0,
            added_to_cart: 0,
            hovered: 0,
            simulated_count: 0
          });
        }
        const g = grouped.get(r.source);
        if (r.action === 'recommended') g.recommended++;
        if (r.action === 'clicked') g.clicked++;
        if (r.action === 'added_to_cart') g.added_to_cart++;
        if (r.action === 'hovered') g.hovered++;
        if (r.action === 'purchased' && String(r.metadata?.cancelled || 'false') !== 'true') {
          g.purchased++;
        }
        if (String(r.metadata?.simulated || 'false') === 'true') {
          g.simulated_count++;
        }
      }
      return { rows: Array.from(grouped.values()) };
    }

    if (sql.includes('SELECT source,') && sql.includes('FROM recommendation_feedback')) {
      const [storeId, days] = params;

      const { surface, simulated } = extractFiltersFromSql(sql, params, true);
      const aiOnly = sql.includes("source != 'organic'");
      const grouped = new Map();
      for (const r of rows) {
        if (!matchFilters(r, { storeId, days, surface, simulated })) continue;
        if (aiOnly && r.source === 'organic') continue;
        if (!grouped.has(r.source)) {
          grouped.set(r.source, {
            source: r.source,
            recommended: 0,
            hovered: 0,
            clicked: 0,
            added_to_cart: 0,
            purchased: 0
          });
        }
        const g = grouped.get(r.source);
        if (r.action === 'recommended') g.recommended++;
        if (r.action === 'hovered') g.hovered++;
        if (r.action === 'clicked') g.clicked++;
        if (r.action === 'added_to_cart') g.added_to_cart++;
        if (r.action === 'purchased' && String(r.metadata?.cancelled || 'false') !== 'true') g.purchased++;
      }
      return { rows: Array.from(grouped.values()) };
    }

    // 3. /stats/recommendations — bySurface
    if (sql.includes('AS surface,') && sql.includes('GROUP BY 1, source')) {
      const [storeId, days] = params;
      const { surface, simulated } = extractFiltersFromSql(sql, params, true);
      const grouped = new Map();
      for (const r of rows) {
        if (!matchFilters(r, { storeId, days, surface, simulated })) continue;
        if (r.source === 'organic') continue;
        const surf = r.metadata?.surface ? String(r.metadata.surface) : 'chat';
        const key = `${surf}::${r.source}`;
        if (!grouped.has(key)) {
          grouped.set(key, {
            surface: surf,
            source: r.source,
            recommended: 0,
            clicked: 0,
            added_to_cart: 0,
            purchased: 0,
            revenue: 0
          });
        }
        const g = grouped.get(key);
        if (r.action === 'recommended') g.recommended++;
        if (r.action === 'clicked') g.clicked++;
        if (r.action === 'added_to_cart') g.added_to_cart++;
        if (r.action === 'purchased' && String(r.metadata?.cancelled || 'false') !== 'true') {
          g.purchased++;
          g.revenue += Number(r.metadata?.revenue || 0);
        }
      }
      return { rows: Array.from(grouped.values()) };
    }

    // 4. /stats/recommendations — revenue7d
    if (sql.includes('AS revenue_7d')) {
      const [storeId] = params;
      const { surface, simulated } = extractFiltersFromSql(sql, params, false);
      let sum = 0;
      for (const r of rows) {
        if (!matchFilters(r, { storeId, days: 7, surface, simulated })) continue;
        if (r.source === 'organic') continue;
        if (r.action === 'purchased' && String(r.metadata?.cancelled || 'false') !== 'true') {
          sum += Number(r.metadata?.revenue || 0);
        }
      }
      return { rows: [{ revenue_7d: sum }] };
    }

    // 5. /stats/feedback-stream
    if (sql.includes('FROM recommendation_feedback rf')) {
      const storeId = params[0];
      const limit = params[params.length - 1];
      let sourceFilter = null;
      if (sql.includes('AND rf.source = $2')) {
        sourceFilter = params[1];
      }
      let simMode = 'include';
      if (sql.includes("COALESCE(rf.metadata->>'simulated', 'false') <> 'true'")) simMode = 'exclude';
      if (sql.includes("rf.metadata->>'simulated' = 'true'")) simMode = 'only';

      const out = rows
        .filter(r => {
          if (Number(r.store_id) !== Number(storeId)) return false;
          if (sourceFilter && r.source !== sourceFilter) return false;
          const isSim = String(r.metadata?.simulated || 'false') === 'true';
          if (simMode === 'exclude' && isSim) return false;
          if (simMode === 'only' && !isSim) return false;
          return true;
        })
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
        .slice(0, limit)
        .map(r => ({
          id: r.id,
          user_id: r.user_id,
          product_id: r.product_id,
          source: r.source,
          action: r.action,
          recommendation_score: r.recommendation_score,
          metadata: r.metadata,
          created_at: r.created_at,
          product_info: null
        }));
      return { rows: out };
    }

    // 6. POST /admin/simulated-feedback bulk multi-row INSERT
    if (sql.includes('INSERT INTO recommendation_feedback') && !sql.includes('ensemble_weights')) {
      const tupleSize = 7;
      let count = 0;
      for (let i = 0; i < params.length; i += tupleSize) {
        rows.push({
          id: nextId++,
          user_id: params[i],
          product_id: params[i + 1],
          store_id: params[i + 2],
          source: params[i + 3],
          action: params[i + 4],
          recommendation_score: params[i + 5],
          metadata: JSON.parse(params[i + 6]),
          created_at: new Date()
        });
        count++;
      }
      return { rowCount: count, rows: [] };
    }

    // 7. POST /admin/reset-demo DELETE
    if (sql.startsWith('DELETE FROM recommendation_feedback')) {
      const storeId = params[0];
      const keepOnlySim = sql.includes("COALESCE(metadata->>'simulated', 'false') <> 'true'");
      let deleted = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (Number(rows[i].store_id) !== Number(storeId)) continue;
        const isSim = String(rows[i].metadata?.simulated || 'false') === 'true';
        if (keepOnlySim && isSim) continue;
        rows.splice(i, 1);
        deleted++;
      }
      return { rowCount: deleted, rows: [] };
    }

    // WeightLearner + transaction statements
    if (sql.includes('SELECT alpha, beta, gamma, delta FROM ensemble_weights')) {
      return { rows: [weightsRow] };
    }
    if (sql.includes('AS organic_count')) {
      return { rows: [{ organic_count: 0 }] };
    }
    if (sql.includes('AS fresh_count')) {
      const storeId = params[0];
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      const fresh = rows.filter(
        r =>
          Number(r.store_id) === Number(storeId) &&
          ['content', 'cf', 'apriori'].includes(r.source) &&
          r.action !== 'recommended' &&
          !(r.action === 'purchased' && String(r.metadata?.cancelled || 'false') === 'true') &&
          new Date(r.created_at).getTime() > cutoff
      ).length;
      return { rows: [{ fresh_count: fresh }] };
    }
    if (sql.includes('INSERT INTO ensemble_weights (')) {
      weightsRow = {
        store_id: params[0],
        alpha: params[1],
        beta: params[2],
        gamma: params[3],
        delta: params[4]
      };
      return { rowCount: 1, rows: [] };
    }
    if (sql.includes('INSERT INTO ensemble_weights_history')) {
      weightsHistory.push({
        storeId: params[0],
        alpha: params[1],
        beta: params[2],
        gamma: params[3],
        delta: params[4],
        feedbackCount: params[5],
        triggerType: params[6]
      });
      return { rowCount: 1, rows: [] };
    }
    if (sql.startsWith('DELETE FROM ensemble_weights_history')) {
      weightsHistory.length = 0;
      return { rowCount: 0, rows: [] };
    }
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [] };
    }

    throw new Error(`Unhandled SQL in stats test double: ${sql}`);
  };

  return {
    rows,
    weightsHistory,
    query: jest.fn(executeQuery),
    connect: jest.fn(async () => ({
      query: jest.fn(executeQuery),
      release: jest.fn()
    }))
  };
}

function buildApp(pool, hybridService, weightLearner = null) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/chatbot', statsRoutes({ pool, hybridService, nightlyBatch: null, weightLearner }));
  app.use((err, req, res, next) => {
    res.status(err.statusCode || err.status || 500).json({
      success: false,
      error: { message: err.message }
    });
  });
  return app;
}

describe('stats.routes (2.2, Q3, S1, S6, S8)', () => {
  const viewToken = makeToken(['view_reports']);
  const adminToken = makeToken(['view_reports', 'manager_setting']);

  it('creates isolated router instances per mount (no module-level singleton leak)', async () => {
    const poolA = createStatsPoolDouble();
    const poolB = createStatsPoolDouble();
    const hybridA = { getWeights: () => ({ alpha: 0.4, beta: 0.25, gamma: 0.25, delta: 0.1 }), aiClient: { getModelCard: jest.fn().mockResolvedValue({ bundle_id: 'A' }) } };
    const hybridB = { getWeights: () => ({ alpha: 0.4, beta: 0.25, gamma: 0.25, delta: 0.1 }), aiClient: { getModelCard: jest.fn().mockResolvedValue({ bundle_id: 'B' }) } };

    const appA = buildApp(poolA, hybridA);
    const appB = buildApp(poolB, hybridB);

    const resA = await request(appA).get('/api/chatbot/stats/model-card').set('Authorization', `Bearer ${viewToken}`);
    const resB = await request(appB).get('/api/chatbot/stats/model-card').set('Authorization', `Bearer ${viewToken}`);

    expect(resA.body.data.bundle_id).toBe('A');
    expect(resB.body.data.bundle_id).toBe('B');
  });

  it('filters /stats/recommendations by surface & simulated, excludes cancelled revenue (S1), and returns null on zero denominators', async () => {
    const pool = createStatsPoolDouble([
      // Real home impression + click + purchase (active)
      { source: 'hybrid_ai', action: 'recommended', metadata: { surface: 'home', position: 1 } },
      { source: 'hybrid_ai', action: 'clicked', metadata: { surface: 'home', position: 1 } },
      { source: 'hybrid_ai', action: 'purchased', metadata: { surface: 'home', revenue: 45000, orderId: 'O1' } },
      // Real cart impression + cancelled purchase (excluded by S1)
      { source: 'apriori', action: 'recommended', metadata: { surface: 'cart', position: 1 } },
      { source: 'apriori', action: 'purchased', metadata: { surface: 'cart', revenue: 99000, orderId: 'O2', cancelled: true } },
      // Real chat (empty metadata) impression
      { source: 'content', action: 'recommended', metadata: null },
      // Simulated home impression + click
      { source: 'hybrid_ai', action: 'recommended', metadata: { surface: 'home', simulated: true, arm: 'hybrid', position: 1 } },
      { source: 'hybrid_ai', action: 'clicked', metadata: { surface: 'home', simulated: true, arm: 'hybrid', position: 1 } }
    ]);
    const hybridService = { getWeights: () => ({ alpha: 0.4, beta: 0.25, gamma: 0.25, delta: 0.1 }) };
    const app = buildApp(pool, hybridService);

    // Default simulated=exclude, surface=all
    const realRes = await request(app)
      .get('/api/chatbot/stats/recommendations?storeId=1')
      .set('Authorization', `Bearer ${viewToken}`);

    expect(realRes.status).toBe(200);
    expect(realRes.body.data.funnel).toEqual({
      totalRecommended: 3,
      totalHovered: 0,
      totalClicked: 1,
      totalAddedToCart: 0,
      totalPurchased: 1
    });
    expect(realRes.body.data.revenue7d).toBe(45000);
    const cartRow = realRes.body.data.bySurface.find(r => r.surface === 'cart');
    expect(cartRow.purchased).toBe(0);
    expect(cartRow.revenue).toBe(0);
    expect(cartRow.atcRate).toBeNull();
    expect(cartRow.cvr).toBeNull();
    expect(realRes.body.data.bySurface.some(r => r.surface === 'chat')).toBe(true);

    // Filter surface=chat
    const chatRes = await request(app)
      .get('/api/chatbot/stats/recommendations?storeId=1&surface=chat')
      .set('Authorization', `Bearer ${viewToken}`);
    expect(chatRes.body.data.funnel.totalRecommended).toBe(1);
    expect(chatRes.body.data.bySurface.every(r => r.surface === 'chat')).toBe(true);

    // Filter simulated=only
    const simRes = await request(app)
      .get('/api/chatbot/stats/recommendations?storeId=1&simulated=only')
      .set('Authorization', `Bearer ${viewToken}`);
    expect(simRes.body.data.funnel.totalRecommended).toBe(1);
    expect(simRes.body.data.funnel.totalClicked).toBe(1);
    expect(simRes.body.data.revenue7d).toBe(0);
    expect(simRes.body.data.bySurface).toHaveLength(1);
    expect(simRes.body.data.bySurface[0].surface).toBe('home');
  });

  it('serves /stats/model-card with view_reports only and supports hybrid_ai + simulated filter on /stats/feedback-stream (Q3)', async () => {
    const pool = createStatsPoolDouble([
      { product_id: 2130, source: 'hybrid_ai', action: 'clicked', recommendation_score: 1.4, metadata: { surface: 'home', position: 1 } },
      { product_id: 2131, source: 'hybrid_ai', action: 'recommended', recommendation_score: 0.9, metadata: { surface: 'home', position: 2, simulated: true } }
    ]);
    const hybridService = {
      getWeights: () => ({}),
      aiClient: {
        getModelCard: jest.fn().mockResolvedValue({
          model_version: 'hybrid-deep-s42',
          bundle_id: '75b1bb4b492b656a',
          offline_metrics: null
        })
      }
    };
    const app = buildApp(pool, hybridService);

    const cardRes = await request(app)
      .get('/api/chatbot/stats/model-card')
      .set('Authorization', `Bearer ${viewToken}`);
    expect(cardRes.status).toBe(200);
    expect(cardRes.body.data.bundle_id).toBe('75b1bb4b492b656a');

    const streamReal = await request(app)
      .get('/api/chatbot/stats/feedback-stream?storeId=1&source=hybrid_ai')
      .set('Authorization', `Bearer ${viewToken}`);
    expect(streamReal.status).toBe(200);
    expect(streamReal.body.data.feedbacks).toHaveLength(1);
    expect(streamReal.body.data.feedbacks[0].productId).toBe(2130);
    expect(streamReal.body.data.feedbacks[0].surface).toBe('home');
    expect(streamReal.body.data.feedbacks[0].simulated).toBe(false);

    const streamSim = await request(app)
      .get('/api/chatbot/stats/feedback-stream?storeId=1&source=hybrid_ai&simulated=only')
      .set('Authorization', `Bearer ${viewToken}`);
    expect(streamSim.body.data.feedbacks).toHaveLength(1);
    expect(streamSim.body.data.feedbacks[0].productId).toBe(2131);
    expect(streamSim.body.data.feedbacks[0].simulated).toBe(true);
  });

  it('enforces single multi-row SQL INSERT, validation, and permission on /admin/simulated-feedback (S6)', async () => {
    const pool = createStatsPoolDouble();
    const recordFeedback = jest.fn();
    const app = buildApp(pool, { getWeights: () => ({}), recordFeedback });
    const reqId = '11111111-2222-4333-8444-555555555555';

    // view_reports without manager_setting -> 403
    const forbid = await request(app)
      .post('/api/chatbot/admin/simulated-feedback')
      .set('Authorization', `Bearer ${viewToken}`)
      .send({ storeId: 1, items: [] });
    expect(forbid.status).toBe(403);

    // Reject purchased / revenue / >1000 / userId > 5000
    const badAction = await request(app)
      .post('/api/chatbot/admin/simulated-feedback')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        storeId: 1,
        items: [{ userId: 1, productId: 2130, source: 'hybrid_ai', action: 'purchased', metadata: { arm: 'hybrid', requestId: reqId, position: 1 } }]
      });
    expect(badAction.status).toBe(400);

    const badRevenue = await request(app)
      .post('/api/chatbot/admin/simulated-feedback')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        storeId: 1,
        items: [{ userId: 1, productId: 2130, source: 'hybrid_ai', action: 'clicked', revenue: 1000, metadata: { arm: 'hybrid', requestId: reqId, position: 1 } }]
      });
    expect(badRevenue.status).toBe(400);

    const badUser = await request(app)
      .post('/api/chatbot/admin/simulated-feedback')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        storeId: 1,
        items: [{ userId: 5001, productId: 2130, source: 'hybrid_ai', action: 'clicked', metadata: { arm: 'hybrid', requestId: reqId, position: 1 } }]
      });
    expect(badUser.status).toBe(400);

    const tooMany = Array.from({ length: 1001 }, () => ({
      userId: 1, productId: 2130, source: 'hybrid_ai', action: 'recommended', metadata: { arm: 'hybrid', requestId: reqId, position: 1 }
    }));
    const badBatch = await request(app)
      .post('/api/chatbot/admin/simulated-feedback')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ storeId: 1, items: tooMany });
    expect(badBatch.status).toBe(400);

    // Valid batch: 1 multi-row INSERT, never recordFeedback, hard-forces simulated=true & surface='home'
    const ok = await request(app)
      .post('/api/chatbot/admin/simulated-feedback')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        storeId: 1,
        items: [
          { userId: 12, productId: 2130, source: 'hybrid_ai', action: 'recommended', score: 1.5, metadata: { simulated: false, surface: 'cart', arm: 'hybrid', requestId: reqId, position: 1 } },
          { userId: 12, productId: 2130, source: 'hybrid_ai', action: 'clicked', score: 1.5, metadata: { arm: 'hybrid', requestId: reqId, position: 1 } }
        ]
      });

    expect(ok.status).toBe(201);
    expect(ok.body.data.insertedCount).toBe(2);
    expect(recordFeedback).not.toHaveBeenCalled();
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.rows).toHaveLength(2);
    expect(pool.rows[0].metadata).toEqual({
      simulated: true,
      surface: 'home',
      arm: 'hybrid',
      requestId: reqId,
      position: 1
    });
  });

  it('tags WeightLearner runs using simulated feedback as trigger_type=simulated (S8) and preserves simulated rows on /admin/reset-demo', async () => {
    const simRows = Array.from({ length: 20 }, (_, i) => ({
      user_id: i + 1,
      product_id: 2130 + (i % 5),
      store_id: 1,
      source: 'apriori',
      action: 'recommended',
      metadata: { simulated: true, surface: 'home', arm: 'rule_only', position: 1 }
    }));
    simRows.push(
      { user_id: 1, product_id: 2130, store_id: 1, source: 'apriori', action: 'clicked', metadata: { simulated: true, surface: 'home', arm: 'rule_only', position: 1 } },
      { user_id: 2, product_id: 2131, store_id: 1, source: 'apriori', action: 'clicked', metadata: { simulated: true, surface: 'home', arm: 'rule_only', position: 2 } },
      { user_id: 3, product_id: 2132, store_id: 1, source: 'apriori', action: 'clicked', metadata: { simulated: true, surface: 'home', arm: 'rule_only', position: 3 } },
      { user_id: 4, product_id: 2133, store_id: 1, source: 'apriori', action: 'clicked', metadata: { simulated: true, surface: 'home', arm: 'rule_only', position: 4 } },
      { user_id: 5, product_id: 2134, store_id: 1, source: 'apriori', action: 'clicked', metadata: { simulated: true, surface: 'home', arm: 'rule_only', position: 5 } },
      { user_id: 601, product_id: 2130, store_id: 1, source: 'hybrid_ai', action: 'clicked', metadata: { surface: 'home', position: 1 } }
    );

    const pool = createStatsPoolDouble(simRows);
    const weightLearner = new WeightLearner(pool);
    const hybridService = { getWeights: () => ({ alpha: 0.4, beta: 0.25, gamma: 0.25, delta: 0.1 }), warmUp: jest.fn().mockResolvedValue(undefined) };
    const app = buildApp(pool, hybridService, weightLearner);

    const learnRes = await request(app)
      .post('/api/chatbot/admin/force-learn')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ storeId: 1 });

    expect(learnRes.status).toBe(200);
    expect(learnRes.body.data.skipped).toBe(false);
    expect(learnRes.body.data.triggerType).toBe('simulated');
    expect(learnRes.body.data.usedSimulated).toBe(true);
    expect(pool.weightsHistory[0].triggerType).toBe('simulated');

    const resetRes = await request(app)
      .post('/api/chatbot/admin/reset-demo')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ storeId: 1 });

    expect(resetRes.status).toBe(200);
    expect(resetRes.body.data.feedbackCleared).toBe(1);
    expect(pool.rows).toHaveLength(25);
    expect(pool.rows.every(r => r.metadata?.simulated === true)).toBe(true);
  });
});
