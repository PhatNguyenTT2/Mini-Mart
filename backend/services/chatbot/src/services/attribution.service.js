/**
 * AttributionService — Order Purchase Attribution & Cancellation Reversal
 *
 * Attributes completed/shipping order items strictly to prior real customer
 * recommendation engagement (`clicked` or `added_to_cart`, non-organic, non-simulated)
 * within ATTRIBUTION_WINDOW_DAYS, enforcing atomic deduplication at the DB unique
 * index level and reversing revenue when shipping orders are cancelled.
 */
const logger = require('../../../../shared/common/logger');

const VALID_SURFACES = new Set(['home', 'pdp', 'cart', 'substitute']);

class AttributionService {
  constructor({ pool, attributionWindowDays } = {}) {
    this.pool = pool;
    const rawWindow = attributionWindowDays ?? process.env.ATTRIBUTION_WINDOW_DAYS;
    const parsed = Number.parseInt(String(rawWindow ?? '7'), 10);
    this.windowDays = Number.isInteger(parsed) && parsed >= 1 ? parsed : 7;
  }

  /**
   * Attribute eligible items from an order.shipping or order.completed event.
   * Never attributes impression-only (`recommended`) events.
   */
  async handleOrderEvent(message) {
    try {
      const payload = message?.data || message || {};
      const customerId = Number(payload.customerId);
      const storeId = Number(payload.storeId) || 1;
      const orderId = payload.orderId ?? payload.id;
      const items = Array.isArray(payload.items) ? payload.items : [];

      if (!Number.isInteger(customerId) || customerId <= 0 || !orderId || items.length === 0) {
        return { attributedCount: 0 };
      }

      const revenueByProduct = new Map();
      for (const item of items) {
        const pid = Number(item?.productId);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        const qty = Number(item?.quantity || 0);
        const price = Number(item?.unitPrice || 0);
        const lineRevenue = Number.isFinite(qty) && Number.isFinite(price) && qty > 0 && price >= 0
          ? qty * price
          : 0;
        revenueByProduct.set(pid, (revenueByProduct.get(pid) || 0) + lineRevenue);
      }

      if (revenueByProduct.size === 0) {
        return { attributedCount: 0 };
      }

      const productIds = Array.from(revenueByProduct.keys());
      const { rows } = await this.pool.query(
        `
        SELECT DISTINCT ON (product_id) product_id, source, metadata
        FROM recommendation_feedback
        WHERE user_id = $1 AND store_id = $2
          AND product_id = ANY($3::bigint[])
          AND action IN ('clicked', 'added_to_cart')
          AND source != 'organic'
          AND COALESCE(metadata->>'simulated', 'false') <> 'true'
          AND created_at > NOW() - ($4::int * INTERVAL '1 day')
        ORDER BY product_id, created_at DESC
        `,
        [customerId, storeId, productIds, this.windowDays]
      );

      if (!rows || rows.length === 0) {
        return { attributedCount: 0 };
      }

      let attributedCount = 0;
      const orderIdStr = String(orderId);

      for (const row of rows) {
        const pid = Number(row.product_id);
        const revenue = Math.round((revenueByProduct.get(pid) || 0) * 100) / 100;
        const prevMeta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
        const purchaseMeta = {
          revenue,
          orderId: orderIdStr,
          attributionWindowDays: this.windowDays
        };

        if (typeof prevMeta.surface === 'string' && VALID_SURFACES.has(prevMeta.surface)) {
          purchaseMeta.surface = prevMeta.surface;
        }
        if (typeof prevMeta.requestId === 'string' && prevMeta.requestId.trim()) {
          purchaseMeta.requestId = prevMeta.requestId.trim();
        }
        const pos = Number(prevMeta.position);
        if (Number.isInteger(pos) && pos >= 1 && pos <= 50) {
          purchaseMeta.position = pos;
        }

        const insertRes = await this.pool.query(
          `
          INSERT INTO recommendation_feedback
            (user_id, product_id, store_id, source, action, metadata)
          VALUES ($1, $2, $3, $4, 'purchased', $5::jsonb)
          ON CONFLICT (store_id, product_id, (metadata->>'orderId'))
            WHERE action = 'purchased' AND metadata ? 'orderId'
          DO NOTHING
          RETURNING id
          `,
          [customerId, pid, storeId, row.source, JSON.stringify(purchaseMeta)]
        );

        if (insertRes.rows && insertRes.rows.length > 0) {
          attributedCount++;
        }
      }

      if (attributedCount > 0) {
        logger.info(
          { customerId, storeId, orderId: orderIdStr, attributedCount, totalItems: productIds.length },
          'Purchase attribution recorded from order event'
        );
      }

      return { attributedCount };
    } catch (err) {
      logger.warn({ err }, 'Purchase attribution tracking failed — non-critical');
      return { attributedCount: 0, error: err.message };
    }
  }

  /**
   * Mark attributed purchase rows as cancelled (preserving audit trail)
   * when a shipping order is cancelled (EVENT.ORDER_CANCELLED).
   */
  async handleOrderCancelled(message) {
    try {
      const payload = message?.data || message || {};
      const orderId = payload.orderId ?? payload.id;
      const storeId = Number(payload.storeId) || 1;

      if (!orderId) {
        return { cancelledCount: 0 };
      }

      const orderIdStr = String(orderId);
      const { rows } = await this.pool.query(
        `
        UPDATE recommendation_feedback
        SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{cancelled}', 'true'::jsonb, true)
        WHERE store_id = $1
          AND action = 'purchased'
          AND metadata->>'orderId' = $2
          AND COALESCE(metadata->>'cancelled', 'false') <> 'true'
        RETURNING id, product_id
        `,
        [storeId, orderIdStr]
      );

      const cancelledCount = rows?.length || 0;
      if (cancelledCount > 0) {
        logger.info(
          { storeId, orderId: orderIdStr, cancelledCount },
          'Marked attributed purchases as cancelled'
        );
      }

      return { cancelledCount };
    } catch (err) {
      logger.warn({ err }, 'Order cancellation attribution reversal failed — non-critical');
      return { cancelledCount: 0, error: err.message };
    }
  }
}

module.exports = AttributionService;
