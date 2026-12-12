const { AppError, NotFoundError, ValidationError } = require('../../../../shared/common/errors');
const logger = require('../../../../shared/common/logger');

const Z_SCORE_95 = 1.65;
const MS_PER_DAY = 86400000;

function todayUtcIso(now = new Date()) {
    return now.toISOString().slice(0, 10);
}

function parseUtcDateMs(value) {
    if (!value) return null;
    const str = String(value).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
    const ms = Date.parse(`${str}T00:00:00.000Z`);
    return Number.isFinite(ms) ? ms : null;
}

function recommendedDiscountForDays(daysToExpiry) {
    if (daysToExpiry <= 7) return 30;
    if (daysToExpiry <= 14) return 20;
    return 10;
}

class InsightsService {
    constructor({ aiClient, apiClient, clock = () => new Date() }) {
        this.aiClient = aiClient;
        this.apiClient = apiClient;
        this.clock = clock;
    }

    _buildInventoryIndex(inventoryRows = []) {
        const byProduct = new Map();
        for (const row of inventoryRows) {
            const productId = Number(row.product_id ?? row.productId);
            if (!Number.isInteger(productId) || productId <= 0) continue;
            const onHand = Number(row.quantityOnHand ?? row.total_on_hand ?? row.quantity_on_hand ?? 0);
            const onShelf = Number(row.quantityOnShelf ?? row.total_on_shelf ?? row.quantity_on_shelf ?? 0);
            const reserved = Number(row.quantityReserved ?? row.total_reserved ?? row.quantity_reserved ?? 0);
            const currentStock = Math.max(0, onHand + onShelf);
            byProduct.set(productId, {
                productId,
                onHand,
                onShelf,
                reserved,
                currentStock,
                baseReorderPoint: Number(row.reorderPoint ?? row.reorder_point ?? 10)
            });
        }
        return byProduct;
    }

    _buildCostIndex(batchRows = []) {
        const byProduct = new Map();
        for (const batch of batchRows) {
            const productId = Number(batch.product_id ?? batch.productId);
            const costPrice = Number(batch.cost_price ?? batch.costPrice ?? 0);
            if (!Number.isInteger(productId) || productId <= 0 || !(costPrice > 0)) continue;
            const existing = byProduct.get(productId);
            const qty = Number(batch.quantity ?? 0);
            if (!existing || (qty > 0 && existing.qty <= 0)) {
                byProduct.set(productId, { costPrice, qty });
            }
        }
        return byProduct;
    }

    async _fetchInventoryAndBatches(storeId, authHeader) {
        const opts = { storeId, authHeader };
        const [invResp, batchResp] = await Promise.all([
            this.apiClient.getStoreInventory(storeId, opts),
            this.apiClient.getActiveBatches(storeId, opts)
        ]);
        if (!invResp?.success || !Array.isArray(invResp.data)) {
            throw new AppError(
                `Không thể tải dữ liệu tồn kho từ Inventory Service: ${invResp?.error || 'unknown error'}`,
                502,
                'INVENTORY_UNAVAILABLE'
            );
        }
        if (!batchResp?.success || !Array.isArray(batchResp.data)) {
            throw new AppError(
                `Không thể tải dữ liệu lô hàng từ Inventory Service: ${batchResp?.error || 'unknown error'}`,
                502,
                'INVENTORY_UNAVAILABLE'
            );
        }
        return {
            inventoryRows: invResp.data,
            batchRows: batchResp.data
        };
    }

    _requireAiPayload(payload, endpointLabel) {
        if (!payload) {
            throw new AppError(
                `Dịch vụ AI Insights (${endpointLabel}) tạm thời không khả dụng.`,
                503,
                'AI_INSIGHTS_UNAVAILABLE'
            );
        }
        return payload;
    }

    async getReorderSuggestions(storeId = 1, { leadTimeDays = null, limit = 50, authHeader = null } = {}) {
        const parsedLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
        const envLead = Number(process.env.LEAD_TIME_DAYS);
        const L = Number.isFinite(Number(leadTimeDays)) && Number(leadTimeDays) > 0
            ? Number(leadTimeDays)
            : (Number.isFinite(envLead) && envLead > 0 ? envLead : 7);

        const [aiRaw, invData] = await Promise.all([
            this.aiClient.getInsightsReorderInputs(storeId),
            this._fetchInventoryAndBatches(storeId, authHeader)
        ]);
        const ai = this._requireAiPayload(aiRaw, '/insights/reorder-inputs');

        const invMap = this._buildInventoryIndex(invData.inventoryRows);
        const costMap = this._buildCostIndex(invData.batchRows);
        const asOfInventory = todayUtcIso(this.clock());
        const sqrtL = Math.sqrt(L);

        const candidates = [];
        let outOfStockNoForecastCount = 0;
        for (const prod of ai.products || []) {
            const productId = Number(prod.product_id);
            const forecastWeekly = Math.max(0, Number(prod.forecast_weekly || 0));
            const inv = invMap.get(productId) || { currentStock: 0, onHand: 0, onShelf: 0 };
            if (!(forecastWeekly > 0)) {
                if (inv.currentStock <= 0) {
                    outOfStockNoForecastCount += 1;
                }
                continue;
            }

            const sigmaWeekly = Math.max(0, Number(prod.sigma_weekly || 0));
            const sigmaDaily = Number.isFinite(Number(prod.sigma_daily))
                ? Math.max(0, Number(prod.sigma_daily))
                : sigmaWeekly / Math.sqrt(7);
            const avgDailyDemand = Number.isFinite(Number(prod.avg_daily_demand))
                ? Math.max(0, Number(prod.avg_daily_demand))
                : forecastWeekly / 7;

            const currentStock = inv.currentStock;
            const forecastLeadTime = forecastWeekly * (L / 7);
            const safetyStock = Z_SCORE_95 * sigmaDaily * sqrtL;
            const reorderPoint = Math.ceil(forecastLeadTime + safetyStock);
            const needToOrder = Math.max(0, reorderPoint - currentStock);
            if (needToOrder <= 0) continue;

            const unitPrice = Math.max(0, Number(prod.unit_price || 0));
            const costEntry = costMap.get(productId);
            const costPrice = costEntry ? costEntry.costPrice : Math.round(unitPrice * 0.7);
            const daysOfCover = avgDailyDemand > 0
                ? Number((currentStock / avgDailyDemand).toFixed(1))
                : null;
            const status = currentStock <= 0 ? 'out_of_stock' : 'low_stock';

            candidates.push({
                productId,
                productName: prod.product_name,
                categoryId: Number(prod.category_id),
                categoryName: prod.category_name,
                unitPrice,
                costPrice,
                currentStock,
                onHand: inv.onHand,
                onShelf: inv.onShelf,
                forecastWeekly: Number(forecastWeekly.toFixed(2)),
                forecastLeadTime: Number(forecastLeadTime.toFixed(2)),
                sigmaWeekly: Number(sigmaWeekly.toFixed(2)),
                sigmaDaily: Number(sigmaDaily.toFixed(3)),
                safetyStock: Number(safetyStock.toFixed(2)),
                reorderPoint,
                needToOrder,
                estimatedCost: Math.round(needToOrder * costPrice),
                avgDailyDemand: Number(avgDailyDemand.toFixed(3)),
                daysOfCover,
                selectedMethod: prod.selected_method,
                status
            });
        }

        // Urgent OOS items strictly sorted first, then lowest daysOfCover, then highest needToOrder
        candidates.sort((a, b) => {
            const oosDiff = (a.currentStock <= 0 ? 0 : 1) - (b.currentStock <= 0 ? 0 : 1);
            if (oosDiff !== 0) return oosDiff;
            const covA = a.daysOfCover === null ? -1 : a.daysOfCover;
            const covB = b.daysOfCover === null ? -1 : b.daysOfCover;
            if (covA !== covB) return covA - covB;
            if (b.needToOrder !== a.needToOrder) return b.needToOrder - a.needToOrder;
            return a.productId - b.productId;
        });

        const outOfStockCount = candidates.filter((item) => item.currentStock <= 0).length;
        const totalUnitsToOrder = candidates.reduce((acc, item) => acc + item.needToOrder, 0);
        const estimatedCost = candidates.reduce((acc, item) => acc + item.estimatedCost, 0);

        return {
            storeId: Number(storeId),
            asOfSales: ai.window_meta?.as_of_sales || null,
            asOfInventory,
            leadTimeDays: L,
            zScore: Z_SCORE_95,
            windowMeta: ai.window_meta,
            summary: {
                totalNeedingReorder: candidates.length,
                outOfStockCount,
                outOfStockNoForecastCount,
                lowStockCount: candidates.length - outOfStockCount,
                totalUnitsToOrder,
                estimatedCost
            },
            items: candidates.slice(0, parsedLimit)
        };
    }

    async getTrendsAndRisks(storeId = 1, { authHeader = null, expiringDays = 21, slowLimit = 50 } = {}) {
        const [trendsRaw, reorderRaw, invData] = await Promise.all([
            this.aiClient.getInsightsTrends(storeId),
            this.aiClient.getInsightsReorderInputs(storeId),
            this._fetchInventoryAndBatches(storeId, authHeader)
        ]);
        const trends = this._requireAiPayload(trendsRaw, '/insights/trends');
        const reorder = this._requireAiPayload(reorderRaw, '/insights/reorder-inputs');

        const invMap = this._buildInventoryIndex(invData.inventoryRows);
        const costMap = this._buildCostIndex(invData.batchRows);
        const productMeta = new Map();
        for (const prod of reorder.products || []) {
            productMeta.set(Number(prod.product_id), prod);
        }

        const asOfInventory = todayUtcIso(this.clock());
        const todayMs = parseUtcDateMs(asOfInventory);

        const categories = (trends.categories || []).map((cat) => ({
            categoryId: Number(cat.category_id),
            categoryName: cat.category_name,
            last4wUnits: Number(cat.last_4w_units || 0),
            prev4wUnits: Number(cat.prev_4w_units || 0),
            pctChange: (cat.pct_change === null || cat.pct_change === undefined) ? null : Number(cat.pct_change),
            trendNote: cat.trend_note || null,
            pValue: Number(cat.p_value),
            pHolm: Number(cat.p_holm),
            trend: cat.trend,
            historyWeekly: Array.isArray(cat.history_weekly) ? cat.history_weekly : []
        }));

        const slowMovers = [];
        for (const prod of reorder.products || []) {
            const productId = Number(prod.product_id);
            const inv = invMap.get(productId);
            if (!inv || inv.currentStock <= 0) continue;

            const unitsLast8w = Number(prod.units_last_8w || 0);
            const avgDailyDemand = Math.max(0, Number(prod.avg_daily_demand || 0));
            const daysOfCover = avgDailyDemand > 0 ? inv.currentStock / avgDailyDemand : Infinity;
            if (unitsLast8w <= 2 && daysOfCover > 90) {
                const unitPrice = Math.max(0, Number(prod.unit_price || 0));
                const costEntry = costMap.get(productId);
                const costPrice = costEntry ? costEntry.costPrice : Math.round(unitPrice * 0.7);
                slowMovers.push({
                    productId,
                    productName: prod.product_name,
                    categoryId: Number(prod.category_id),
                    categoryName: prod.category_name,
                    currentStock: inv.currentStock,
                    unitsLast8w,
                    avgDailyDemand: Number(avgDailyDemand.toFixed(3)),
                    daysOfCover: Number.isFinite(daysOfCover) ? Number(daysOfCover.toFixed(1)) : null,
                    costPrice,
                    stockValue: Math.round(inv.currentStock * costPrice)
                });
            }
        }
        slowMovers.sort((a, b) => (b.stockValue - a.stockValue) || (b.currentStock - a.currentStock) || (a.productId - b.productId));

        // T5: Expiring batches strictly measured against asOfInventory = today, NEVER asOfSales
        const expiringBatches = [];
        for (const batch of invData.batchRows) {
            const quantity = Number(batch.quantity ?? 0);
            if (quantity <= 0) continue;
            const expiryMs = parseUtcDateMs(batch.expiry_date);
            if (expiryMs === null || todayMs === null) continue;
            const daysToExpiry = Math.round((expiryMs - todayMs) / MS_PER_DAY);
            if (daysToExpiry < 0 || daysToExpiry > expiringDays) continue;

            const productId = Number(batch.product_id);
            const meta = productMeta.get(productId);
            const costPrice = Number(batch.cost_price ?? 0);
            const unitPrice = Number(batch.unit_price ?? meta?.unit_price ?? 0);
            expiringBatches.push({
                batchId: Number(batch.id),
                productId,
                productName: meta?.product_name || `Sản phẩm #${productId}`,
                categoryName: meta?.category_name || 'Khác',
                quantity,
                expiryDate: String(batch.expiry_date).slice(0, 10),
                daysToExpiry,
                currentDiscountPercentage: Number(batch.discount_percentage ?? 0),
                promotionApplied: batch.promotion_applied || 'none',
                recommendedDiscount: recommendedDiscountForDays(daysToExpiry),
                unitPrice,
                costPrice,
                atRiskValue: Math.round(quantity * (costPrice > 0 ? costPrice : unitPrice * 0.7))
            });
        }
        expiringBatches.sort((a, b) => (a.daysToExpiry - b.daysToExpiry) || (b.atRiskValue - a.atRiskValue) || (a.batchId - b.batchId));

        const risingCount = Number(trends.rising_count || 0);
        const decliningCount = Number(trends.declining_count || 0);
        const stableCount = Number(trends.stable_count || 0);

        return {
            storeId: Number(storeId),
            asOfSales: trends.window_meta?.as_of_sales || null,
            asOfInventory,
            windowMeta: trends.window_meta,
            recentWeeks: trends.recent_weeks || [],
            priorWeeks: trends.prior_weeks || [],
            summary: {
                totalCategories: categories.length,
                risingCount,
                decliningCount,
                stableCount,
                hasSignificantTrends: (risingCount + decliningCount) > 0,
                slowMoverCount: slowMovers.length,
                expiringBatchCount: expiringBatches.length
            },
            categories,
            slowMovers: slowMovers.slice(0, Math.max(1, slowLimit)),
            expiringBatches
        };
    }

    async applyBatchDiscount(storeId = 1, batchId, discountPercentage, { authHeader = null } = {}) {
        const parsedBatchId = Number(batchId);
        if (!Number.isInteger(parsedBatchId) || parsedBatchId <= 0) {
            throw new ValidationError('batchId phải là số nguyên dương');
        }
        const pct = Number(discountPercentage);
        if (!Number.isFinite(pct) || pct < 0 || pct > 70) {
            throw new ValidationError('discountPercentage phải nằm trong khoảng 0 đến 70');
        }

        const promotionApplied = pct > 0 ? 'perishable' : 'none';
        const resp = await this.apiClient.updateBatch(
            parsedBatchId,
            {
                discount_percentage: pct,
                promotion_applied: promotionApplied
            },
            { storeId, authHeader }
        );

        if (!resp?.success) {
            if (resp?.status === 404) {
                throw new NotFoundError(`Batch ${parsedBatchId}`);
            }
            logger.warn({ storeId, batchId: parsedBatchId, err: resp?.error }, 'Failed to update batch discount');
            throw new AppError(
                resp?.error || 'Không thể cập nhật giảm giá lô hàng',
                resp?.status >= 400 && resp?.status < 500 ? resp.status : 502,
                'BATCH_UPDATE_FAILED'
            );
        }

        return {
            batchId: Number(resp.data?.id ?? parsedBatchId),
            productId: Number(resp.data?.product_id ?? 0),
            discountPercentage: Number(resp.data?.discount_percentage ?? pct),
            promotionApplied: resp.data?.promotion_applied || promotionApplied
        };
    }

    async getComboSuggestions(storeId = 1, { limit = 20, discountPct = 5, authHeader = null } = {}) {
        const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
        const pct = Math.min(50, Math.max(0, Number(discountPct ?? 5)));

        const [aiRaw, invResp] = await Promise.all([
            this.aiClient.getInsightsCombos(storeId, { minCoCount: 5, limit: 200 }),
            this.apiClient.getStoreInventory(storeId, { storeId, authHeader })
        ]);
        const ai = this._requireAiPayload(aiRaw, '/insights/combos');
        if (!invResp?.success || !Array.isArray(invResp.data)) {
            throw new AppError(
                `Không thể tải dữ liệu tồn kho từ Inventory Service: ${invResp?.error || 'unknown error'}`,
                502,
                'INVENTORY_UNAVAILABLE'
            );
        }

        const invMap = this._buildInventoryIndex(invResp.data);
        const asOfInventory = todayUtcIso(this.clock());
        const skuCount = new Map();
        const combos = [];

        for (const pair of ai.pairs || []) {
            if (combos.length >= parsedLimit) break;
            const idA = Number(pair.product_a_id);
            const idB = Number(pair.product_b_id);
            const invA = invMap.get(idA);
            const invB = invMap.get(idB);
            if (!invA || !invB || invA.onShelf <= 0 || invB.onShelf <= 0) continue;

            const usedA = skuCount.get(idA) || 0;
            const usedB = skuCount.get(idB) || 0;
            if (usedA >= 2 || usedB >= 2) continue;

            skuCount.set(idA, usedA + 1);
            skuCount.set(idB, usedB + 1);

            const priceA = Math.max(0, Number(pair.unit_price_a || 0));
            const priceB = Math.max(0, Number(pair.unit_price_b || 0));
            const regularPrice = Math.round(priceA + priceB);
            const comboPrice = Math.round(regularPrice * (1 - pct / 100));

            combos.push({
                productA: {
                    productId: idA,
                    productName: pair.product_a_name,
                    categoryName: pair.category_a_name,
                    unitPrice: priceA,
                    onShelf: invA.onShelf
                },
                productB: {
                    productId: idB,
                    productName: pair.product_b_name,
                    categoryName: pair.category_b_name,
                    unitPrice: priceB,
                    onShelf: invB.onShelf
                },
                coCount: Number(pair.co_count || 0),
                support: Number(pair.support || 0),
                confidenceAToB: Number(pair.confidence_a_to_b || 0),
                confidenceBToA: Number(pair.confidence_b_to_a || 0),
                maxConfidence: Number(pair.max_confidence || 0),
                lift: Number(pair.lift || 0),
                regularPrice,
                discountPct: pct,
                comboPrice
            });
        }

        return {
            storeId: Number(storeId),
            asOfSales: ai.window_meta?.as_of_sales || null,
            asOfInventory,
            windowMeta: ai.window_meta,
            totalOrganicOrders: Number(ai.total_organic_orders || 0),
            liftDefinition: 'Lift > 1 nghĩa là hai sản phẩm được mua cùng nhau thường xuyên hơn mức ngẫu nhiên (tính từ đơn hàng organic).',
            combos
        };
    }
}

module.exports = InsightsService;
