'use strict';

jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const logger = require('../../../../shared/common/logger');
const NightlyBatchPipeline = require('../../src/jobs/nightly-batch');

describe('NightlyBatchPipeline (_runApriori with read-only orderPool & safe fallback)', () => {
  let pool;
  let hybridService;
  let cfService;
  let weightLearner;
  let copurchaseRepo;

  beforeEach(() => {
    jest.clearAllMocks();
    pool = {
      query: jest.fn()
    };
    hybridService = { warmUp: jest.fn().mockResolvedValue(undefined) };
    cfService = { computeItemSimilarities: jest.fn().mockResolvedValue({ pairsInserted: 0 }) };
    weightLearner = { learn: jest.fn().mockResolvedValue({ skipped: true, feedbackCount: 0 }) };
    copurchaseRepo = {};
  });

  it('queries read-only orderPool excluding semantic_trap and recomputes shared Apriori metrics', async () => {
    const orderPool = {
      query: jest.fn().mockResolvedValue({
        rows: [
          { order_id: 1, product_id: 2081 },
          { order_id: 1, product_id: 2086 },
          { order_id: 2, product_id: 2081 },
          { order_id: 2, product_id: 2086 },
          { order_id: 3, product_id: 2086 },
          { order_id: 4, product_id: 9999 }
        ]
      })
    };

    pool.query.mockImplementation((sql) => {
      if (sql.includes('SELECT id, product_id_a')) {
        return Promise.resolve({
          rows: [{ id: 10, product_id_a: 2081, product_id_b: 2086, store_id: 1, co_purchase_count: 2 }]
        });
      }
      return Promise.resolve({ rows: [] });
    });

    const batch = new NightlyBatchPipeline({
      pool,
      orderPool,
      hybridService,
      cfService,
      weightLearner,
      copurchaseRepo
    });

    const result = await batch.run(1);

    expect(orderPool.query).toHaveBeenCalledTimes(1);
    const [orderSql, orderParams] = orderPool.query.mock.calls[0];
    expect(orderSql).toContain("o.benchmark_kind IS DISTINCT FROM 'semantic_trap'");
    expect(orderSql).toContain("o.status = 'delivered'");
    expect(orderSql).toContain("o.payment_status = 'paid'");
    expect(orderParams).toEqual([1]);

    expect(result.failCount).toBe(0);
    expect(result.apriori).toEqual(
      expect.objectContaining({
        status: 'success',
        pairsUpdated: 1,
        totalOrders: 4,
        productFrequencies: 3
      })
    );

    const freqCall = pool.query.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO product_order_frequency')
    );
    expect(freqCall).toBeDefined();
    expect(freqCall[1]).toEqual([2081, 1, 2, 2086, 1, 3, 9999, 1, 1]);

    const updateCall = pool.query.mock.calls.find(([sql]) =>
      sql.includes('UPDATE co_purchase_stats AS cs')
    );
    expect(updateCall).toBeDefined();
    // support=0.5, confidence_ab=1, confidence_ba=0.6667, lift=1.3333, totalOrders=4
    expect(updateCall[1]).toEqual([10, 0.5, 1, 0.6667, 1.3333, 4]);
  });

  it('fallback path does NOT overwrite product_order_frequency or co_purchase_stats when orderPool is null', async () => {
    const batch = new NightlyBatchPipeline({
      pool,
      orderPool: null,
      hybridService,
      cfService,
      weightLearner,
      copurchaseRepo
    });

    const result = await batch.run(1);

    expect(result.failCount).toBe(0);
    expect(result.apriori).toEqual(
      expect.objectContaining({
        status: 'skipped',
        skipped: true,
        reason: 'order_db_unavailable',
        pairsUpdated: 0,
        totalOrders: 0
      })
    );
    expect(pool.query).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'skipped', reason: 'order_db_unavailable' }),
      expect.any(String)
    );
  });

  it('fallback path does NOT overwrite tables when orderPool query fails', async () => {
    const orderPool = {
      query: jest.fn().mockRejectedValue(new Error('connection refused'))
    };
    const batch = new NightlyBatchPipeline({
      pool,
      orderPool,
      hybridService,
      cfService,
      weightLearner,
      copurchaseRepo
    });

    const result = await batch.run(1);

    expect(result.failCount).toBe(0);
    expect(result.apriori).toEqual(
      expect.objectContaining({
        status: 'skipped',
        skipped: true,
        reason: 'order_db_query_failed',
        pairsUpdated: 0,
        totalOrders: 0
      })
    );
    expect(pool.query).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'skipped', reason: 'order_db_query_failed' }),
      expect.any(String)
    );
  });
});
