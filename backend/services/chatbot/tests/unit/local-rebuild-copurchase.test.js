'use strict';

jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const {
  parseArgs,
  resolveDbConfigs,
  rebuildCoPurchaseStats
} = require('../../../../scripts/local-rebuild-copurchase');

describe('local-rebuild-copurchase script', () => {
  it('rejects non-local database URLs via local-db-guard', () => {
    expect(() =>
      resolveDbConfigs({
        ORDER_DATABASE_URL: 'postgresql://user:pass@db.supabase.co:5432/order_db',
        CHATBOT_DATABASE_URL: 'postgresql://minimart:minimart@127.0.0.1:5432/chatbot_db'
      })
    ).toThrow(/non-local host/i);

    expect(() =>
      resolveDbConfigs({
        ORDER_DATABASE_URL: 'postgresql://minimart:minimart@127.0.0.1:5432/order_db',
        CHATBOT_DATABASE_URL: ''
      })
    ).toThrow(/required/i);
  });

  it('supports --dry-run with zero writes to chatbot_db and filters organic orders in SQL', async () => {
    const orderPool = {
      query: jest.fn().mockResolvedValue({
        rows: [
          { order_id: 101, product_id: 2086 },
          { order_id: 101, product_id: 2081 },
          { order_id: 102, product_id: 2081 },
          { order_id: 102, product_id: 2086 },
          { order_id: 103, product_id: 2081 },
          { order_id: 104, product_id: 9999 }
        ]
      })
    };
    const chatbotPool = {
      connect: jest.fn(),
      query: jest.fn()
    };

    const res = await rebuildCoPurchaseStats({
      orderPool,
      chatbotPool,
      storeId: 1,
      minCount: 2,
      dryRun: true
    });

    expect(orderPool.query).toHaveBeenCalledTimes(1);
    const [sql, params] = orderPool.query.mock.calls[0];
    expect(sql).toContain("o.benchmark_kind = 'organic'");
    expect(sql).toContain("o.status = 'delivered'");
    expect(sql).toContain("o.payment_status = 'paid'");
    expect(params).toEqual([1]);

    expect(chatbotPool.connect).not.toHaveBeenCalled();
    expect(chatbotPool.query).not.toHaveBeenCalled();

    expect(res.dryRun).toBe(true);
    expect(res.totalOrganicOrders).toBe(4);
    expect(res.distinctProducts).toBe(3);
    expect(res.qualifyingPairs).toBe(1);
    expect(res.top10Pairs[0]).toEqual({
      productIdA: 2081,
      productIdB: 2086,
      coPurchaseCount: 2,
      support: 0.5,
      confidenceAB: 0.6667,
      confidenceBA: 1,
      lift: 1.3333,
      totalOrders: 4
    });
  });

  it('rebuilds both co_purchase_stats and product_order_frequency in one transaction', async () => {
    const orderPool = {
      query: jest.fn().mockResolvedValue({
        rows: [
          { order_id: 1, product_id: 10 },
          { order_id: 1, product_id: 20 },
          { order_id: 2, product_id: 10 },
          { order_id: 2, product_id: 20 }
        ]
      })
    };

    const client = {
      query: jest.fn().mockResolvedValue({ rows: [] }),
      release: jest.fn()
    };
    const chatbotPool = {
      connect: jest.fn().mockResolvedValue(client)
    };

    const res = await rebuildCoPurchaseStats({
      orderPool,
      chatbotPool,
      storeId: 1,
      minCount: 2,
      dryRun: false
    });

    expect(res.qualifyingPairs).toBe(1);
    expect(client.release).toHaveBeenCalledTimes(1);

    const executedSql = client.query.mock.calls.map((c) => c[0]);
    expect(executedSql[0]).toBe('BEGIN');
    expect(executedSql[1]).toContain('DELETE FROM co_purchase_stats WHERE store_id = $1');
    expect(executedSql[2]).toContain('INSERT INTO co_purchase_stats');
    expect(executedSql[3]).toContain('DELETE FROM product_order_frequency WHERE store_id = $1');
    expect(executedSql[4]).toContain('INSERT INTO product_order_frequency');
    expect(executedSql[5]).toBe('COMMIT');
  });

  it('rolls back transaction if any write fails', async () => {
    const orderPool = {
      query: jest.fn().mockResolvedValue({
        rows: [
          { order_id: 1, product_id: 10 },
          { order_id: 1, product_id: 20 }
        ]
      })
    };
    const client = {
      query: jest.fn().mockImplementation((sql) => {
        if (sql.includes('INSERT INTO product_order_frequency')) {
          return Promise.reject(new Error('disk full'));
        }
        return Promise.resolve({ rows: [] });
      }),
      release: jest.fn()
    };
    const chatbotPool = {
      connect: jest.fn().mockResolvedValue(client)
    };

    await expect(
      rebuildCoPurchaseStats({ orderPool, chatbotPool, storeId: 1, minCount: 1, dryRun: false })
    ).rejects.toThrow('disk full');

    const executedSql = client.query.mock.calls.map((c) => c[0]);
    expect(executedSql).toContain('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('parses CLI flags safely', () => {
    expect(parseArgs(['--store-id', '2', '--min-count', '3', '--dry-run'])).toEqual({
      storeId: 2,
      minCount: 3,
      dryRun: true
    });
    expect(() => parseArgs(['--store-id', '0'])).toThrow(/store-id/i);
  });
});
