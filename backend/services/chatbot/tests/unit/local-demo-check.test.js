'use strict';

const {
  parseArgs,
  resolveDbConfigs,
  runDemoCheck
} = require('../../../../scripts/local-demo-check');

function createMockPools({
  shelfRows = [
    { product_id: 2019, qty_on_shelf: 46 },
    { product_id: 3031, qty_on_shelf: 41 },
    { product_id: 2783, qty_on_shelf: 0 }
  ],
  activeDiscountedBatches = 0,
  organicOrders = 3,
  trapOrders = 0,
  purchasedIds = [101, 102, 103],
  allPurchasedIds = [101, 102, 103],
  inStockIds = [101, 102, 103],
  trapPairs = 0,
  pairCoCount = 18,
  realFeedback = 0,
  simulatedFeedback = 2069
} = {}) {
  const inventoryPool = {
    query: jest.fn().mockImplementation((sql) => {
      if (sql.includes('discount_percentage > 0')) {
        return Promise.resolve({ rows: [{ active_discounted_batches: activeDiscountedBatches }] });
      }
      if (sql.includes('in_stock_ids')) {
        return Promise.resolve({ rows: [{ in_stock_ids: inStockIds }] });
      }
      return Promise.resolve({ rows: shelfRows });
    })
  };

  const orderPool = {
    query: jest.fn().mockResolvedValue({
      rows: [{
        organic_orders: organicOrders,
        trap_orders: trapOrders,
        purchased_product_ids: purchasedIds,
        all_purchased_product_ids: allPurchasedIds
      }]
    })
  };

  const chatbotPool = {
    query: jest.fn().mockImplementation((sql) => {
      if (sql.includes('FROM co_purchase_stats')) {
        return Promise.resolve({
          rows: [{ total_pairs: 7043, trap_pairs: trapPairs, pair_co_count: pairCoCount }]
        });
      }
      return Promise.resolve({
        rows: [{ real_count: realFeedback, simulated_count: simulatedFeedback }]
      });
    })
  };

  return { orderPool, inventoryPool, chatbotPool };
}

describe('local-demo-check (--check read-only preconditions)', () => {
  it('parses CLI flags accurately and uses Option 1 defaults', () => {
    expect(parseArgs(['--check'])).toEqual({
      check: true,
      storeId: 1,
      customerId: 3034,
      sceneBId: 3031,
      sceneDId: 2783,
      sceneEId: 2019,
      sceneEPartnerId: 2004,
      allowRealFeedback: false
    });

    expect(parseArgs([
      '--check',
      '--store-id', '2',
      '--customer-id', '86',
      '--scene-b-id', '3001',
      '--scene-d-id', '3002',
      '--scene-e-id', '3003',
      '--scene-e-partner-id', '3004',
      '--allow-real-feedback'
    ])).toEqual({
      check: true,
      storeId: 2,
      customerId: 86,
      sceneBId: 3001,
      sceneDId: 3002,
      sceneEId: 3003,
      sceneEPartnerId: 3004,
      allowRealFeedback: true
    });
  });

  it('rejects non-local DB URL via assertLocalDbUrl', () => {
    expect(() =>
      resolveDbConfigs({
        ORDER_DATABASE_URL: 'postgresql://user:pass@db.supabase.co:5432/order_db',
        INVENTORY_DATABASE_URL: 'postgresql://user:pass@localhost:5432/inventory_db',
        CHATBOT_DATABASE_URL: 'postgresql://user:pass@localhost:5432/chatbot_db'
      })
    ).toThrow(/Refusing/i);
  });

  it('passes when all Scene A-E preconditions and clean DB checks pass (read-only queries only)', async () => {
    const { orderPool, inventoryPool, chatbotPool } = createMockPools();
    const res = await runDemoCheck({
      orderPool,
      inventoryPool,
      chatbotPool,
      log: () => {}
    });

    expect(res.allPassed).toBe(true);
    expect(res.checks.every((c) => c.pass)).toBe(true);

    for (const call of [...orderPool.query.mock.calls, ...inventoryPool.query.mock.calls, ...chatbotPool.query.mock.calls]) {
      expect(call[0]).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER)\b/i);
    }
  });

  it('fails Scene D check when product #2783 is back in stock', async () => {
    const { orderPool, inventoryPool, chatbotPool } = createMockPools({
      shelfRows: [
        { product_id: 2019, qty_on_shelf: 46 },
        { product_id: 3031, qty_on_shelf: 41 },
        { product_id: 2783, qty_on_shelf: 5 }
      ]
    });
    const res = await runDemoCheck({
      orderPool,
      inventoryPool,
      chatbotPool,
      log: () => {}
    });

    expect(res.allPassed).toBe(false);
    const sceneD = res.checks.find((c) => c.scene === 'D');
    expect(sceneD.pass).toBe(false);
  });

  it('fails Scene A check when customer has fewer than 2 Buy Again in-stock items', async () => {
    const { orderPool, inventoryPool, chatbotPool } = createMockPools({
      inStockIds: [101]
    });
    const res = await runDemoCheck({
      orderPool,
      inventoryPool,
      chatbotPool,
      log: () => {}
    });

    expect(res.allPassed).toBe(false);
    const sceneA = res.checks.find((c) => c.scene === 'A');
    expect(sceneA.pass).toBe(false);
  });

  it('fails Scene A-Trap check when customer has semantic_trap orders (E1)', async () => {
    const { orderPool, inventoryPool, chatbotPool } = createMockPools({
      trapOrders: 1
    });
    const res = await runDemoCheck({
      orderPool,
      inventoryPool,
      chatbotPool,
      log: () => {}
    });

    expect(res.allPassed).toBe(false);
    const sceneATrap = res.checks.find((c) => c.scene === 'A-Trap');
    expect(sceneATrap.pass).toBe(false);
  });

  it('fails Scene A-BuyAgain check when in-stock Buy Again contains trap product IDs 1001-1022 (E1)', async () => {
    const { orderPool, inventoryPool, chatbotPool } = createMockPools({
      allPurchasedIds: [101, 102, 1001],
      inStockIds: [101, 102, 1001]
    });
    const res = await runDemoCheck({
      orderPool,
      inventoryPool,
      chatbotPool,
      log: () => {}
    });

    expect(res.allPassed).toBe(false);
    const sceneABuyAgain = res.checks.find((c) => c.scene === 'A-BuyAgain');
    expect(sceneABuyAgain.pass).toBe(false);
  });
});
