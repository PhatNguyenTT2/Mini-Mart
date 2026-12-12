'use strict';

/**
 * Shared order-basket co-purchase and frequency metrics.
 *
 * Used by both local-rebuild-copurchase.js and NightlyBatchPipeline so
 * denominator (all valid orders), pair canonical ordering (a < b), and
 * support/confidence/lift formulas stay identical across offline rebuild and
 * scheduled updates.
 */

function roundMetric(value, decimals) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Build SQL query reading valid delivered+paid order baskets for a store.
 *
 * @param {{ organicOnly?: boolean }} [options]
 * @returns {string}
 */
function buildOrderBasketQuery({ organicOnly = false } = {}) {
  const kindFilter = organicOnly
    ? "o.benchmark_kind = 'organic'"
    : "o.benchmark_kind IS DISTINCT FROM 'semantic_trap'";

  return `
    SELECT DISTINCT o.id::bigint AS order_id, d.product_id::bigint AS product_id
    FROM sale_order o
    JOIN sale_order_detail d ON d.order_id = o.id
    WHERE o.store_id = $1
      AND o.status = 'delivered'
      AND o.payment_status = 'paid'
      AND d.product_id IS NOT NULL
      AND ${kindFilter}
    ORDER BY o.id ASC, d.product_id ASC
  `;
}

/**
 * Compute support, confidence_ab, confidence_ba, and lift from counts using the
 * shared all-valid-orders denominator.
 */
function computePairRowMetrics(countAB, countA, countB, totalOrders) {
  const ab = Number(countAB) || 0;
  const a = Number(countA) || 0;
  const b = Number(countB) || 0;
  const total = Number(totalOrders) || 0;

  const support = total > 0 ? ab / total : 0;
  const confidenceAB = a > 0 ? ab / a : 0;
  const confidenceBA = b > 0 ? ab / b : 0;
  const lift = a > 0 && b > 0 && total > 0 ? (ab * total) / (a * b) : 0;

  return {
    support: roundMetric(support, 6),
    confidenceAB: roundMetric(confidenceAB, 4),
    confidenceBA: roundMetric(confidenceBA, 4),
    lift: roundMetric(lift, 4),
    totalOrders: total
  };
}

/**
 * Compute total valid orders, per-product order frequencies, and canonical
 * co-purchase pairs (productIdA < productIdB) from order-item rows.
 *
 * @param {Array<{ order_id: number|string, product_id: number|string }>} rows
 * @param {{ minCount?: number }} [options]
 */
function computeCoPurchaseMetrics(rows, { minCount = 2 } = {}) {
  const baskets = new Map();

  for (const row of rows || []) {
    const orderId = Number(row.order_id);
    const productId = Number(row.product_id);
    if (!Number.isInteger(orderId) || orderId <= 0) continue;
    if (!Number.isInteger(productId) || productId <= 0) continue;

    let set = baskets.get(orderId);
    if (!set) {
      set = new Set();
      baskets.set(orderId, set);
    }
    set.add(productId);
  }

  const totalOrders = baskets.size;
  const productFreqs = new Map();
  const pairCounts = new Map();

  for (const itemSet of baskets.values()) {
    const items = [...itemSet].sort((a, b) => a - b);
    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      productFreqs.set(a, (productFreqs.get(a) || 0) + 1);
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        const key = `${a}:${b}`;
        pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
      }
    }
  }

  const pairs = [];
  for (const [key, coPurchaseCount] of pairCounts.entries()) {
    if (coPurchaseCount < minCount) continue;
    const [aStr, bStr] = key.split(':');
    const productIdA = Number(aStr);
    const productIdB = Number(bStr);
    const countA = productFreqs.get(productIdA) || 0;
    const countB = productFreqs.get(productIdB) || 0;
    const metrics = computePairRowMetrics(coPurchaseCount, countA, countB, totalOrders);

    pairs.push({
      productIdA,
      productIdB,
      coPurchaseCount,
      support: metrics.support,
      confidenceAB: metrics.confidenceAB,
      confidenceBA: metrics.confidenceBA,
      lift: metrics.lift,
      totalOrders
    });
  }

  pairs.sort(
    (x, y) =>
      y.coPurchaseCount - x.coPurchaseCount ||
      y.lift - x.lift ||
      x.productIdA - y.productIdA ||
      x.productIdB - y.productIdB
  );

  return {
    totalOrders,
    productFreqs,
    pairs
  };
}

module.exports = {
  roundMetric,
  buildOrderBasketQuery,
  computePairRowMetrics,
  computeCoPurchaseMetrics
};
