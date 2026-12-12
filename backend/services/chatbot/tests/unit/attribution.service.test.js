jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const AttributionService = require('../../src/services/attribution.service');

/**
 * Minimal in-memory PostgreSQL table double implementing the exact SQL queries
 * used by AttributionService (including uq_feedback_purchase_order ON CONFLICT DO NOTHING).
 */
function createInMemoryFeedbackPool(initialRows = []) {
  let nextId = initialRows.length + 1;
  const rows = initialRows.map((r, idx) => ({
    id: r.id ?? idx + 1,
    user_id: r.user_id,
    product_id: r.product_id,
    store_id: r.store_id ?? 1,
    source: r.source,
    action: r.action,
    metadata: r.metadata ? { ...r.metadata } : null,
    created_at: r.created_at || new Date()
  }));

  function activeRevenue(storeId = 1) {
    return rows
      .filter(
        r =>
          r.store_id === storeId &&
          r.action === 'purchased' &&
          r.metadata?.cancelled !== true &&
          String(r.metadata?.cancelled) !== 'true'
      )
      .reduce((acc, r) => acc + Number(r.metadata?.revenue || 0), 0);
  }

  const pool = {
    rows,
    activeRevenue,
    query: jest.fn(async (sql, params = []) => {
      if (sql.includes('SELECT DISTINCT ON (product_id)')) {
        const [userId, storeId, productIds, windowDays] = params;
        const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000;
        const pidSet = new Set(productIds.map(Number));
        const filtered = rows
          .filter(
            r =>
              Number(r.user_id) === Number(userId) &&
              Number(r.store_id) === Number(storeId) &&
              pidSet.has(Number(r.product_id)) &&
              ['clicked', 'added_to_cart'].includes(r.action) &&
              r.source !== 'organic' &&
              String(r.metadata?.simulated || 'false') !== 'true' &&
              new Date(r.created_at).getTime() > cutoff
          )
          .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

        const seen = new Set();
        const deduped = [];
        for (const row of filtered) {
          if (!seen.has(row.product_id)) {
            seen.add(row.product_id);
            deduped.push({ product_id: row.product_id, source: row.source, metadata: row.metadata });
          }
        }
        return { rows: deduped };
      }

      if (sql.includes("INSERT INTO recommendation_feedback") && sql.includes("ON CONFLICT")) {
        const [userId, productId, storeId, source, metaJson] = params;
        const metadata = JSON.parse(metaJson);
        const orderId = metadata.orderId;
        const duplicate = rows.some(
          r =>
            r.action === 'purchased' &&
            Number(r.store_id) === Number(storeId) &&
            Number(r.product_id) === Number(productId) &&
            r.metadata?.orderId === orderId
        );
        if (duplicate) {
          return { rows: [] };
        }
        const inserted = {
          id: nextId++,
          user_id: Number(userId),
          product_id: Number(productId),
          store_id: Number(storeId),
          source,
          action: 'purchased',
          metadata,
          created_at: new Date()
        };
        rows.push(inserted);
        return { rows: [{ id: inserted.id }] };
      }

      if (sql.includes("UPDATE recommendation_feedback") && sql.includes("'{cancelled}'")) {
        const [storeId, orderIdStr] = params;
        const updated = [];
        for (const row of rows) {
          if (
            Number(row.store_id) === Number(storeId) &&
            row.action === 'purchased' &&
            String(row.metadata?.orderId || '') === String(orderIdStr) &&
            String(row.metadata?.cancelled || 'false') !== 'true'
          ) {
            row.metadata = { ...(row.metadata || {}), cancelled: true };
            updated.push({ id: row.id, product_id: row.product_id });
          }
        }
        return { rows: updated };
      }

      throw new Error(`Unexpected SQL in mock pool: ${sql}`);
    })
  };

  return pool;
}

describe('AttributionService (2.1, S1, S2)', () => {
  it('never attributes revenue when user only has recommended impressions (no click/add_to_cart)', async () => {
    const pool = createInMemoryFeedbackPool([
      {
        user_id: 601,
        product_id: 2130,
        store_id: 1,
        source: 'hybrid_ai',
        action: 'recommended',
        metadata: { surface: 'home', requestId: '11111111-2222-4333-8444-555555555555', position: 1 }
      }
    ]);
    const service = new AttributionService({ pool, attributionWindowDays: 7 });

    const res = await service.handleOrderEvent({
      data: {
        orderId: 5001,
        storeId: 1,
        customerId: 601,
        items: [{ productId: 2130, quantity: 2, unitPrice: 18500 }]
      }
    });

    expect(res.attributedCount).toBe(0);
    expect(pool.rows.filter(r => r.action === 'purchased')).toHaveLength(0);
  });

  it('attributes revenue summed across batches with surface/requestId/position on clicked/added_to_cart', async () => {
    const reqId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const pool = createInMemoryFeedbackPool([
      {
        user_id: 601,
        product_id: 2130,
        store_id: 1,
        source: 'hybrid_ai',
        action: 'clicked',
        metadata: { surface: 'home', requestId: reqId, position: 2 },
        created_at: new Date(Date.now() - 60_000)
      },
      {
        user_id: 601,
        product_id: 2130,
        store_id: 1,
        source: 'hybrid_ai',
        action: 'added_to_cart',
        metadata: { surface: 'home', requestId: reqId, position: 2 },
        created_at: new Date(Date.now() - 10_000)
      }
    ]);
    const service = new AttributionService({ pool, attributionWindowDays: 7 });

    const res = await service.handleOrderEvent({
      data: {
        orderId: 5002,
        storeId: 1,
        customerId: 601,
        items: [
          { productId: 2130, batchId: 1, quantity: 2, unitPrice: 15000 },
          { productId: 2130, batchId: 2, quantity: 1, unitPrice: 15000 }
        ]
      }
    });

    expect(res.attributedCount).toBe(1);
    const purchased = pool.rows.filter(r => r.action === 'purchased');
    expect(purchased).toHaveLength(1);
    expect(purchased[0].metadata).toEqual({
      revenue: 45000,
      orderId: '5002',
      attributionWindowDays: 7,
      surface: 'home',
      requestId: reqId,
      position: 2
    });
  });

  it('blocks duplicate purchased rows across ORDER_SHIPPING + ORDER_COMPLETED via ON CONFLICT DO NOTHING (S2)', async () => {
    const pool = createInMemoryFeedbackPool([
      {
        user_id: 601,
        product_id: 2130,
        store_id: 1,
        source: 'apriori',
        action: 'clicked',
        metadata: { surface: 'pdp', position: 1 }
      }
    ]);
    const service = new AttributionService({ pool });
    const event = {
      data: {
        orderId: 5003,
        storeId: 1,
        customerId: 601,
        items: [{ productId: 2130, quantity: 1, unitPrice: 20000 }]
      }
    };

    const first = await service.handleOrderEvent(event);
    const second = await service.handleOrderEvent(event);

    expect(first.attributedCount).toBe(1);
    expect(second.attributedCount).toBe(0);
    expect(pool.rows.filter(r => r.action === 'purchased')).toHaveLength(1);
    expect(pool.activeRevenue(1)).toBe(20000);
  });

  it('marks purchased rows cancelled on ORDER_CANCELLED after ORDER_SHIPPING so revenue drops to 0 (S1)', async () => {
    const pool = createInMemoryFeedbackPool([
      {
        user_id: 601,
        product_id: 2130,
        store_id: 1,
        source: 'hybrid_ai',
        action: 'added_to_cart',
        metadata: { surface: 'cart', position: 1 }
      }
    ]);
    const service = new AttributionService({ pool });

    await service.handleOrderEvent({
      data: {
        orderId: 5004,
        storeId: 1,
        customerId: 601,
        items: [{ productId: 2130, quantity: 3, unitPrice: 12000 }]
      }
    });
    expect(pool.activeRevenue(1)).toBe(36000);

    const cancelRes = await service.handleOrderCancelled({
      data: {
        orderId: 5004,
        storeId: 1,
        items: [{ batchId: 9, locationId: 1, quantity: 3 }]
      }
    });

    expect(cancelRes.cancelledCount).toBe(1);
    const purchased = pool.rows.filter(r => r.action === 'purchased');
    expect(purchased).toHaveLength(1);
    expect(purchased[0].metadata.cancelled).toBe(true);
    expect(pool.activeRevenue(1)).toBe(0);
  });
});
