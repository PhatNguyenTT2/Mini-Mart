/**
 * Insight Handler — Concise manager-only store insights in chat with safe internal links.
 * Handles: INSIGHT_REORDER, INSIGHT_TRENDS, INSIGHT_COMBO, INSIGHT_UNAUTHORIZED.
 */

function formatVnd(amount) {
    return `${new Intl.NumberFormat('vi-VN').format(Math.round(Number(amount || 0)))}đ`;
}

class InsightHandler {
    constructor(insightsService = null) {
        this.insightsService = insightsService;
    }

    handleUnauthorized() {
        return {
            content: 'Tính năng phân tích và gợi ý quản trị cửa hàng chỉ dành cho Quản lý cửa hàng.',
            model: 'system-agent',
            latencyMs: 0,
            apiCalled: null
        };
    }

    async handleReorder(session) {
        const startTime = Date.now();
        if (!this.insightsService) {
            return {
                content: 'Dịch vụ phân tích nhập hàng hiện chưa sẵn sàng. Bạn có thể kiểm tra trực tiếp tại [Báo cáo Gợi ý cửa hàng](/reports/insights?tab=reorder).',
                model: 'system-insights',
                latencyMs: Date.now() - startTime,
                apiCalled: null
            };
        }

        const storeId = Number(session?.store_id ?? session?.storeId) || 1;
        try {
            const data = await this.insightsService.getReorderSuggestions(storeId, { limit: 5 });
            const items = (data.items || []).slice(0, 5);
            const salesDate = data.asOfSales || 'N/A';
            const invDate = data.asOfInventory || 'hôm nay';

            if (items.length === 0) {
                return {
                    content: `Hiện chưa có sản phẩm nào dưới điểm đặt hàng lại (tồn kho ${invDate}; dữ liệu bán organic đến ${salesDate}).\n\n[Xem chi tiết đề xuất nhập hàng](/reports/insights?tab=reorder)`,
                    model: 'system-insights',
                    latencyMs: Date.now() - startTime,
                    apiCalled: 'GET /api/chatbot/insights/reorder'
                };
            }

            const lines = items.map((item, idx) => {
                const stockLabel = item.status === 'out_of_stock'
                    ? 'Hết hàng (0)'
                    : `Tồn ${item.currentStock}`;
                return `${idx + 1}. **${item.productName}** (${stockLabel}) — Nên nhập **${item.needToOrder} sp** (mức đặt lại ${item.reorderPoint}, dự kiến ${formatVnd(item.estimatedCost)})`;
            });

            const noForecastCount = Number(data.summary?.outOfStockNoForecastCount || 0);
            const noForecastNote = noForecastCount > 0
                ? `\n_${noForecastCount} SP hết hàng nhưng danh mục không có bán trong tuần gần nhất. Không đề xuất nhập tự động._\n`
                : '';

            return {
                content:
                    `📦 **Top ${items.length} sản phẩm ưu tiên nhập hàng** (hết hàng **${data.summary?.outOfStockCount || 0}**, sắp thiếu **${data.summary?.lowStockCount || 0}**)\n` +
                    `_Bán hàng organic đến ${salesDate} | Tồn kho ${invDate}_\n` +
                    noForecastNote +
                    `\n` +
                    lines.join('\n') +
                    `\n\n[Xem chi tiết đề xuất nhập hàng](/reports/insights?tab=reorder)`,
                model: 'system-insights',
                latencyMs: Date.now() - startTime,
                apiCalled: 'GET /api/chatbot/insights/reorder'
            };
        } catch {
            return {
                content: 'Không thể tải gợi ý nhập hàng lúc này từ AI Insights Service. Vui lòng thử lại hoặc xem [Gợi ý cửa hàng](/reports/insights?tab=reorder).',
                model: 'system-insights',
                latencyMs: Date.now() - startTime,
                apiCalled: 'GET /api/chatbot/insights/reorder (fallback)'
            };
        }
    }

    async handleTrends(session) {
        const startTime = Date.now();
        if (!this.insightsService) {
            return {
                content: 'Dịch vụ phân tích xu hướng hiện chưa sẵn sàng. Bạn có thể xem tại [Xu hướng & Rủi ro](/reports/insights?tab=trends).',
                model: 'system-insights',
                latencyMs: Date.now() - startTime,
                apiCalled: null
            };
        }

        const storeId = Number(session?.store_id ?? session?.storeId) || 1;
        try {
            const data = await this.insightsService.getTrendsAndRisks(storeId);
            const salesDate = data.asOfSales || 'N/A';
            const invDate = data.asOfInventory || 'hôm nay';
            const significant = (data.categories || []).filter((c) => c.trend !== 'stable').slice(0, 3);
            const expiring = (data.expiringBatches || []).slice(0, 3);
            const slowMovers = (data.slowMovers || []).slice(0, 2);

            const sections = [
                `📊 **Xu hướng & Rủi ro tồn kho**`,
                `_Bán hàng organic đến ${salesDate} | Tồn kho & HSD ${invDate}_`
            ];

            if (significant.length === 0) {
                sections.push('• **Xu hướng danh mục (Holm):** Không có danh mục nào thay đổi có ý nghĩa thống kê trong 4 tuần gần nhất.');
            } else {
                const trendList = significant
                    .map((c) => {
                        const changeLabel = (c.trendNote === 'new' || c.pctChange === null || c.pctChange === undefined)
                            ? `Mới xuất hiện (0 → ${c.last4wUnits})`
                            : `${c.pctChange >= 0 ? '+' : ''}${(c.pctChange * 100).toFixed(1)}%`;
                        return `${c.categoryName} (${changeLabel}, p_holm=${c.pHolm.toFixed(3)})`;
                    })
                    .join('; ');
                sections.push(`• **Danh mục biến động:** ${trendList}`);
            }

            if (expiring.length > 0) {
                const expLines = expiring.map((b) => `Lô #${b.batchId} ${b.productName} (còn ${b.daysToExpiry} ngày, đề xuất giảm ${b.recommendedDiscount}%)`);
                sections.push(`• **Lô cận date (${data.summary?.expiringBatchCount || expiring.length}):** ${expLines.join('; ')}`);
            } else {
                sections.push('• **Lô cận date (<=21 ngày):** Chưa ghi nhận lô nào.');
            }

            if (slowMovers.length > 0) {
                const slowLines = slowMovers.map((s) => `${s.productName} (tồn ${s.currentStock}, vốn ${formatVnd(s.stockValue)})`);
                sections.push(`• **Hàng chậm luân chuyển (${data.summary?.slowMoverCount || slowMovers.length}):** ${slowLines.join('; ')}`);
            }

            sections.push('\n[Xem chi tiết xu hướng & rủi ro](/reports/insights?tab=trends)');

            return {
                content: sections.join('\n'),
                model: 'system-insights',
                latencyMs: Date.now() - startTime,
                apiCalled: 'GET /api/chatbot/insights/trends'
            };
        } catch {
            return {
                content: 'Không thể tải báo cáo xu hướng & rủi ro lúc này. Vui lòng mở [Xu hướng & Rủi ro](/reports/insights?tab=trends).',
                model: 'system-insights',
                latencyMs: Date.now() - startTime,
                apiCalled: 'GET /api/chatbot/insights/trends (fallback)'
            };
        }
    }

    async handleCombos(session) {
        const startTime = Date.now();
        if (!this.insightsService) {
            return {
                content: 'Dịch vụ gợi ý combo hiện chưa sẵn sàng. Bạn có thể xem tại [Gợi ý Combo](/reports/insights?tab=combos).',
                model: 'system-insights',
                latencyMs: Date.now() - startTime,
                apiCalled: null
            };
        }

        const storeId = Number(session?.store_id ?? session?.storeId) || 1;
        try {
            const data = await this.insightsService.getComboSuggestions(storeId, { limit: 5 });
            const combos = (data.combos || []).slice(0, 5);
            const salesDate = data.asOfSales || 'N/A';

            if (combos.length === 0) {
                return {
                    content: `Hiện chưa tìm thấy cặp sản phẩm đủ điều kiện còn hàng trên kệ (đơn organic đến ${salesDate}).\n\n[Xem chi tiết gợi ý combo](/reports/insights?tab=combos)`,
                    model: 'system-insights',
                    latencyMs: Date.now() - startTime,
                    apiCalled: 'GET /api/chatbot/insights/combos'
                };
            }

            const lines = combos.map((c, idx) =>
                `${idx + 1}. **${c.productA.productName} + ${c.productB.productName}** — ${c.coCount} đơn organic (Lift ${c.lift.toFixed(2)}), giá combo ${formatVnd(c.comboPrice)} (giảm ${c.discountPct}%)`
            );

            return {
                content:
                    `🎁 **Top ${combos.length} gợi ý Combo từ đơn hàng organic** (đến ${salesDate})\n\n` +
                    lines.join('\n') +
                    `\n\n[Xem chi tiết gợi ý combo](/reports/insights?tab=combos)`,
                model: 'system-insights',
                latencyMs: Date.now() - startTime,
                apiCalled: 'GET /api/chatbot/insights/combos'
            };
        } catch {
            return {
                content: 'Không thể tải gợi ý combo lúc này. Vui lòng xem trực tiếp tại [Gợi ý Combo](/reports/insights?tab=combos).',
                model: 'system-insights',
                latencyMs: Date.now() - startTime,
                apiCalled: 'GET /api/chatbot/insights/combos (fallback)'
            };
        }
    }
}

module.exports = InsightHandler;
