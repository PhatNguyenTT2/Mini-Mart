jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const InsightsService = require('../../src/services/insights.service');

describe('InsightsService (Phase 3)', () => {
  const fixedClock = () => new Date('2026-12-12T10:00:00.000Z');

  function makeClients() {
    const aiClient = {
      getInsightsReorderInputs: jest.fn(),
      getInsightsTrends: jest.fn(),
      getInsightsCombos: jest.fn()
    };
    const apiClient = {
      getStoreInventory: jest.fn(),
      getActiveBatches: jest.fn(),
      updateBatch: jest.fn(),
      bulkUpdateBatches: jest.fn()
    };
    return { aiClient, apiClient, service: new InsightsService({ aiClient, apiClient, clock: fixedClock }) };
  }

  test('getReorderSuggestions uses daily Q2+T3 formula, sorts OOS first, and preserves dual dates', async () => {
    const { aiClient, apiClient, service } = makeClients();
    aiClient.getInsightsReorderInputs.mockResolvedValue({
      store_id: 1,
      lead_time_days: 7,
      window_meta: {
        as_of_sales: '2026-12-03',
        excluded_trap_orders: 750
      },
      products: [
        {
          product_id: 10,
          product_name: 'Low Stock Beer',
          category_id: 1,
          category_name: 'Do uong',
          unit_price: 20000,
          forecast_weekly: 14,
          sigma_weekly: 10,
          sigma_daily: 10 / Math.sqrt(7),
          avg_daily_demand: 2,
          units_last_8w: 16,
          selected_method: 'ses:0.2'
        },
        {
          product_id: 20,
          product_name: 'OOS Milk',
          category_id: 2,
          category_name: 'Sua',
          unit_price: 30000,
          forecast_weekly: 7,
          sigma_weekly: 4,
          sigma_daily: 4 / Math.sqrt(7),
          avg_daily_demand: 1,
          units_last_8w: 8,
          selected_method: 'naive'
        },
        {
          product_id: 30,
          product_name: 'OOS Zero Forecast Item',
          category_id: 3,
          category_name: 'Mi',
          unit_price: 5000,
          forecast_weekly: 0,
          sigma_weekly: 0,
          sigma_daily: 0,
          avg_daily_demand: 0,
          units_last_8w: 0,
          selected_method: 'naive'
        }
      ]
    });
    apiClient.getStoreInventory.mockResolvedValue({
      success: true,
      data: [
        { productId: '10', quantityOnHand: 2, quantityOnShelf: 2, quantityReserved: 0 },
        { productId: '20', quantityOnHand: 0, quantityOnShelf: 0, quantityReserved: 0 },
        { productId: '30', quantityOnHand: 0, quantityOnShelf: 0, quantityReserved: 0 }
      ]
    });
    apiClient.getActiveBatches.mockResolvedValue({
      success: true,
      data: [
        { product_id: 10, cost_price: 12000, quantity: 4 },
        { product_id: 20, cost_price: 20000, quantity: 0 }
      ]
    });

    const result = await service.getReorderSuggestions(1, { leadTimeDays: 7 });

    expect(result.asOfSales).toBe('2026-12-03');
    expect(result.asOfInventory).toBe('2026-12-12');
    expect(result.leadTimeDays).toBe(7);
    expect(result.summary.outOfStockCount).toBe(1);
    expect(result.summary.outOfStockNoForecastCount).toBe(1);
    expect(result.summary.lowStockCount).toBe(1);
    expect(result.items).toHaveLength(2);
    // OOS sorted strictly first
    expect(result.items[0].productId).toBe(20);
    expect(result.items[0].status).toBe('out_of_stock');
    // For L=7: reorderPoint(OOS Milk) = ceil(7 + 1.65 * 4) = ceil(13.6) = 14
    expect(result.items[0].reorderPoint).toBe(14);
    expect(result.items[0].needToOrder).toBe(14);
    expect(result.items[0].estimatedCost).toBe(14 * 20000);
    // For L=7: reorderPoint(Low Stock Beer) = ceil(14 + 1.65 * 10) = ceil(30.5) = 31, current=4 -> need=27
    expect(result.items[1].productId).toBe(10);
    expect(result.items[1].safetyStock).toBeCloseTo(16.5, 1);
    expect(result.items[1].reorderPoint).toBe(31);
    expect(result.items[1].needToOrder).toBe(27);
  });

  test('getTrendsAndRisks anchors expiring batches at asOfInventory (T5), computes discount tiers, and sorts slow movers by stock value', async () => {
    const { aiClient, apiClient, service } = makeClients();
    aiClient.getInsightsTrends.mockResolvedValue({
      window_meta: { as_of_sales: '2026-12-03', excluded_trap_orders: 750 },
      recent_weeks: ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23'],
      prior_weeks: ['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26'],
      rising_count: 0,
      declining_count: 0,
      stable_count: 1,
      categories: [
        {
          category_id: 1,
          category_name: 'Do uong',
          last_4w_units: 100,
          prev_4w_units: 95,
          pct_change: 0.0526,
          trend_note: null,
          p_value: 0.72,
          p_holm: 1.0,
          trend: 'stable',
          history_weekly: [25, 25, 24, 26]
        },
        {
          category_id: 2,
          category_name: 'Trai cay',
          last_4w_units: 500,
          prev_4w_units: 0,
          pct_change: null,
          trend_note: 'new',
          p_value: 1e-12,
          p_holm: 2e-12,
          trend: 'rising',
          history_weekly: [0, 0, 0, 500]
        }
      ]
    });
    aiClient.getInsightsReorderInputs.mockResolvedValue({
      window_meta: { as_of_sales: '2026-12-03', excluded_trap_orders: 750 },
      products: [
        {
          product_id: 101,
          product_name: 'Slow Expensive',
          category_id: 1,
          category_name: 'Do uong',
          unit_price: 50000,
          avg_daily_demand: 0.05,
          units_last_8w: 1
        },
        {
          product_id: 102,
          product_name: 'Slow Cheap',
          category_id: 1,
          category_name: 'Do uong',
          unit_price: 5000,
          avg_daily_demand: 0.1,
          units_last_8w: 2
        }
      ]
    });
    apiClient.getStoreInventory.mockResolvedValue({
      success: true,
      data: [
        { product_id: 101, total_on_hand: 30, total_on_shelf: 20 },
        { product_id: 102, total_on_hand: 10, total_on_shelf: 10 }
      ]
    });
    apiClient.getActiveBatches.mockResolvedValue({
      success: true,
      data: [
        // today = 2026-12-12 -> 2026-12-17 is +5d (30%), 2026-12-24 is +12d (20%), 2027-01-01 is +20d (10%), 2026-12-08 is -4d (expired, skipped)
        { id: 501, product_id: 101, cost_price: 40000, unit_price: 50000, quantity: 10, expiry_date: '2026-12-17', discount_percentage: 0, promotion_applied: 'none' },
        { id: 502, product_id: 101, cost_price: 40000, unit_price: 50000, quantity: 10, expiry_date: '2026-12-24', discount_percentage: 0, promotion_applied: 'none' },
        { id: 503, product_id: 102, cost_price: 3000, unit_price: 5000, quantity: 20, expiry_date: '2027-01-01', discount_percentage: 0, promotion_applied: 'none' },
        { id: 504, product_id: 102, cost_price: 3000, unit_price: 5000, quantity: 5, expiry_date: '2026-12-08', discount_percentage: 0, promotion_applied: 'none' }
      ]
    });

    const data = await service.getTrendsAndRisks(1);
    expect(data.asOfSales).toBe('2026-12-03');
    expect(data.asOfInventory).toBe('2026-12-12');
    expect(data.summary.hasSignificantTrends).toBe(false);
    expect(data.categories[0].pHolm).toBe(1.0);
    expect(data.categories[1].pctChange).toBeNull();
    expect(data.categories[1].trendNote).toBe('new');
    // Slow movers sorted descending by tied-up stock value
    expect(data.slowMovers.map((m) => m.productId)).toEqual([101, 102]);
    expect(data.slowMovers[0].stockValue).toBe(50 * 40000);
    // Expiring tiers checked against asOfInventory = 2026-12-12
    expect(data.expiringBatches.map((b) => [b.batchId, b.daysToExpiry, b.recommendedDiscount])).toEqual([
      [501, 5, 30],
      [502, 12, 20],
      [503, 20, 10]
    ]);
  });

  test('applyBatchDiscount updates ONLY the single target batch and validates range', async () => {
    const { apiClient, service } = makeClients();
    apiClient.updateBatch.mockResolvedValue({
      success: true,
      data: { id: 501, product_id: 101, discount_percentage: 30, promotion_applied: 'perishable' }
    });

    const res = await service.applyBatchDiscount(1, 501, 30, { authHeader: 'Bearer mgr' });
    expect(res).toEqual({
      batchId: 501,
      productId: 101,
      discountPercentage: 30,
      promotionApplied: 'perishable'
    });
    expect(apiClient.updateBatch).toHaveBeenCalledWith(
      501,
      { discount_percentage: 30, promotion_applied: 'perishable' },
      { storeId: 1, authHeader: 'Bearer mgr' }
    );
    expect(apiClient.bulkUpdateBatches).not.toHaveBeenCalled();

    await expect(service.applyBatchDiscount(1, 501, 80)).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.applyBatchDiscount(1, -1, 20)).rejects.toMatchObject({ statusCode: 400 });
  });

  test('getComboSuggestions filters out zero-shelf items and caps 2 combos per SKU', async () => {
    const { aiClient, apiClient, service } = makeClients();
    aiClient.getInsightsCombos.mockResolvedValue({
      window_meta: { as_of_sales: '2026-12-03', excluded_trap_orders: 750 },
      total_organic_orders: 14250,
      pairs: [
        { product_a_id: 1, product_a_name: 'A', category_a_name: 'C', unit_price_a: 10000, product_b_id: 2, product_b_name: 'B', category_b_name: 'C', unit_price_b: 10000, co_count: 30, lift: 2.5, max_confidence: 0.4 },
        { product_a_id: 1, product_a_name: 'A', category_a_name: 'C', unit_price_a: 10000, product_b_id: 3, product_b_name: 'C', category_b_name: 'C', unit_price_b: 20000, co_count: 25, lift: 2.1, max_confidence: 0.3 },
        // 3rd pair involving product 1 must be capped
        { product_a_id: 1, product_a_name: 'A', category_a_name: 'C', unit_price_a: 10000, product_b_id: 4, product_b_name: 'D', category_b_name: 'C', unit_price_b: 15000, co_count: 22, lift: 1.9, max_confidence: 0.25 },
        // Out of shelf pair must be skipped
        { product_a_id: 4, product_a_name: 'D', category_a_name: 'C', unit_price_a: 15000, product_b_id: 5, product_b_name: 'OOS Shelf', category_b_name: 'C', unit_price_b: 15000, co_count: 20, lift: 1.8, max_confidence: 0.2 }
      ]
    });
    apiClient.getStoreInventory.mockResolvedValue({
      success: true,
      data: [
        { product_id: 1, total_on_shelf: 5, total_on_hand: 10 },
        { product_id: 2, total_on_shelf: 4, total_on_hand: 0 },
        { product_id: 3, total_on_shelf: 3, total_on_hand: 0 },
        { product_id: 4, total_on_shelf: 6, total_on_hand: 0 },
        { product_id: 5, total_on_shelf: 0, total_on_hand: 10 }
      ]
    });

    const data = await service.getComboSuggestions(1);
    expect(data.combos).toHaveLength(2);
    expect(data.combos.map((c) => [c.productA.productId, c.productB.productId])).toEqual([
      [1, 2],
      [1, 3]
    ]);
    expect(data.combos[0].regularPrice).toBe(20000);
    expect(data.combos[0].comboPrice).toBe(19000);
  });

  test('throws 503 when AI insights endpoint returns null', async () => {
    const { aiClient, apiClient, service } = makeClients();
    aiClient.getInsightsReorderInputs.mockResolvedValue(null);
    apiClient.getStoreInventory.mockResolvedValue({ success: true, data: [] });
    apiClient.getActiveBatches.mockResolvedValue({ success: true, data: [] });

    await expect(service.getReorderSuggestions(1)).rejects.toMatchObject({ statusCode: 503 });
  });
});
