jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const ChatService = require('../../src/services/chat.service');
const InsightHandler = require('../../src/services/handlers/insight.handler');

describe('InsightHandler & ChatService RBAC routing', () => {
  function makeMockInsightsService() {
    return {
      getReorderSuggestions: jest.fn().mockResolvedValue({
        asOfSales: '2026-12-03',
        asOfInventory: '2026-12-12',
        summary: { outOfStockCount: 2, outOfStockNoForecastCount: 283, lowStockCount: 5 },
        items: Array.from({ length: 8 }, (_, idx) => ({
          productId: 100 + idx,
          productName: `San pham ${idx + 1}`,
          status: idx < 2 ? 'out_of_stock' : 'low_stock',
          currentStock: idx < 2 ? 0 : idx,
          reorderPoint: 20,
          needToOrder: 20 - (idx < 2 ? 0 : idx),
          estimatedCost: 100000
        }))
      }),
      getTrendsAndRisks: jest.fn().mockResolvedValue({
        asOfSales: '2026-12-03',
        asOfInventory: '2026-12-12',
        summary: { expiringBatchCount: 1, slowMoverCount: 1 },
        categories: [
          { categoryName: 'Rau la', last4wUnits: 100, prev4wUnits: 95, pctChange: 0.05, trendNote: null, pHolm: 1.0, trend: 'stable' }
        ],
        expiringBatches: [
          { batchId: 91, productName: 'Sua tuoi', daysToExpiry: 4, recommendedDiscount: 30 }
        ],
        slowMovers: [
          { productName: 'Gia vi A', currentStock: 80, stockValue: 500000 }
        ]
      }),
      getComboSuggestions: jest.fn().mockResolvedValue({
        asOfSales: '2026-12-03',
        combos: Array.from({ length: 6 }, (_, idx) => ({
          productA: { productName: `SP A${idx}` },
          productB: { productName: `SP B${idx}` },
          coCount: 25 - idx,
          lift: 2.1,
          comboPrice: 45000,
          discountPct: 5
        }))
      })
    };
  }

  test('renders <= 5 rows and internal /reports/insights?tab=... links for managers', async () => {
    const svc = makeMockInsightsService();
    const handler = new InsightHandler(svc);
    const session = { store_id: 1, user_type: 'manager' };

    const reorder = await handler.handleReorder(session);
    expect(reorder.content).toContain('/reports/insights?tab=reorder');
    expect(reorder.content).toContain('2026-12-03');
    expect(reorder.content).toContain('2026-12-12');
    expect(reorder.content).toContain('283 SP hết hàng nhưng danh mục không có bán trong tuần gần nhất. Không đề xuất nhập tự động.');
    expect(reorder.content).toContain('5. **San pham 5**');
    expect(reorder.content).not.toContain('6. **San pham 6**');

    const trends = await handler.handleTrends(session);
    expect(trends.content).toContain('/reports/insights?tab=trends');
    expect(trends.content).toContain('Không có danh mục nào thay đổi có ý nghĩa thống kê');
    expect(trends.content).toContain('Lô #91');

    const combos = await handler.handleCombos(session);
    expect(combos.content).toContain('/reports/insights?tab=combos');
    expect(combos.content).toContain('5. **SP A4 + SP B4**');
    expect(combos.content).not.toContain('6. **SP A5');

    // G4: zero prior-window category renders "Mới xuất hiện (0 -> N)" rather than "+100.0%"
    svc.getTrendsAndRisks.mockResolvedValueOnce({
      asOfSales: '2026-12-03',
      asOfInventory: '2026-12-12',
      summary: { expiringBatchCount: 0, slowMoverCount: 0 },
      categories: [
        { categoryName: 'Trai cay', last4wUnits: 500, prev4wUnits: 0, pctChange: null, trendNote: 'new', pHolm: 0.001, trend: 'rising' }
      ],
      expiringBatches: [],
      slowMovers: []
    });
    const newCatTrends = await handler.handleTrends(session);
    expect(newCatTrends.content).toContain('Mới xuất hiện (0 → 500)');
    expect(newCatTrends.content).not.toContain('+100.0%');
  });

  test('denies customer/employee insight queries cleanly without calling insightsService', async () => {
    const mockChatRepo = {
      findSessionById: jest.fn().mockResolvedValue({
        id: 'sess-1',
        user_id: 601,
        user_type: 'customer',
        store_id: 1,
        is_active: true,
        metadata: {}
      }),
      addMessage: jest.fn().mockResolvedValue({}),
      updateSessionMetadata: jest.fn().mockResolvedValue({})
    };
    const mockInsights = makeMockInsightsService();
    const chatService = new ChatService(mockChatRepo, {}, {}, {}, {}, { insightsService: mockInsights });
    // Bypass NODE_ENV !== 'test' rag guard cleanly when running
    const res = await chatService.sendMessage('sess-1', 'Tuần này nên nhập thêm gì?');

    expect(res.intent).toBe('INSIGHT_UNAUTHORIZED');
    expect(res.reply).toContain('Quản lý cửa hàng');
    expect(mockInsights.getReorderSuggestions).not.toHaveBeenCalled();

    // Verify manager routes directly to INSIGHT_REORDER
    mockChatRepo.findSessionById.mockResolvedValue({
      id: 'sess-mgr',
      user_id: 2,
      user_type: 'manager',
      store_id: 1,
      is_active: true,
      metadata: {}
    });
    const mgrRes = await chatService.sendMessage('sess-mgr', 'Tuần này nên nhập thêm gì?');
    expect(mgrRes.intent).toBe('INSIGHT_REORDER');
    expect(mgrRes.reply).toContain('/reports/insights?tab=reorder');
    expect(mockInsights.getReorderSuggestions).toHaveBeenCalledWith(1, { limit: 5 });

    // Verify WebSocket sendMessageStream shares the exact same RBAC and dispatch behavior
    const streamChunks = [];
    for await (const ev of chatService.sendMessageStream('sess-mgr', 'Tuần này nên nhập thêm gì?')) {
      streamChunks.push(ev);
    }
    const completeEv = streamChunks.find((ev) => ev.type === 'complete');
    expect(completeEv.intent).toBe('INSIGHT_REORDER');
    expect(completeEv.fullText).toContain('/reports/insights?tab=reorder');

    mockChatRepo.findSessionById.mockResolvedValue({
      id: 'sess-cust-stream',
      user_id: 601,
      user_type: 'customer',
      store_id: 1,
      is_active: true,
      metadata: {}
    });
    const custStream = [];
    for await (const ev of chatService.sendMessageStream('sess-cust-stream', 'Tuần này nên nhập thêm gì?')) {
      custStream.push(ev);
    }
    expect(custStream.find((ev) => ev.type === 'complete').intent).toBe('INSIGHT_UNAUTHORIZED');
  });

  test('G2: routes all 3 verbatim master-plan prompts for manager (REST + WS) and denies customer', async () => {
    const masterPrompts = [
      { prompt: 'Tuần này nên nhập thêm gì?', expectedIntent: 'INSIGHT_REORDER', tab: 'reorder' },
      { prompt: 'Mặt hàng nào đang bán chạy lên?', expectedIntent: 'INSIGHT_TRENDS', tab: 'trends' },
      { prompt: 'Gợi ý combo khuyến mãi', expectedIntent: 'INSIGHT_COMBO', tab: 'combos' }
    ];
    const mockChatRepo = {
      findSessionById: jest.fn(),
      addMessage: jest.fn().mockResolvedValue({}),
      updateSessionMetadata: jest.fn().mockResolvedValue({})
    };
    const mockInsights = makeMockInsightsService();
    const chatService = new ChatService(mockChatRepo, {}, {}, {}, {}, { insightsService: mockInsights });

    for (const { prompt, expectedIntent, tab } of masterPrompts) {
      mockChatRepo.findSessionById.mockResolvedValue({
        id: 'sess-mgr-g2',
        user_id: 2,
        user_type: 'manager',
        store_id: 1,
        is_active: true,
        metadata: {}
      });
      const restRes = await chatService.sendMessage('sess-mgr-g2', prompt);
      expect(restRes.intent).toBe(expectedIntent);
      expect(restRes.reply).toContain(`/reports/insights?tab=${tab}`);

      const wsEvents = [];
      for await (const ev of chatService.sendMessageStream('sess-mgr-g2', prompt)) {
        wsEvents.push(ev);
      }
      const wsDone = wsEvents.find((ev) => ev.type === 'complete');
      expect(wsDone.intent).toBe(expectedIntent);
      expect(wsDone.fullText).toContain(`/reports/insights?tab=${tab}`);

      mockChatRepo.findSessionById.mockResolvedValue({
        id: 'sess-cust-g2',
        user_id: 601,
        user_type: 'customer',
        store_id: 1,
        is_active: true,
        metadata: {}
      });
      const custRest = await chatService.sendMessage('sess-cust-g2', prompt);
      expect(custRest.intent).toBe('INSIGHT_UNAUTHORIZED');

      const custWs = [];
      for await (const ev of chatService.sendMessageStream('sess-cust-g2', prompt)) {
        custWs.push(ev);
      }
      expect(custWs.find((ev) => ev.type === 'complete').intent).toBe('INSIGHT_UNAUTHORIZED');
    }
  });
});
