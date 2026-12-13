'use strict';

/**
 * Read-only verification script for local 15-minute defense demo preconditions (Scenes A–E).
 *
 * Usage:
 *   node backend/scripts/local-demo-check.js --check [--store-id 1] [--customer-id 3034]
 *     [--scene-b-id 3031] [--scene-d-id 2783] [--scene-e-id 2019] [--scene-e-partner-id 2004]
 *     [--allow-real-feedback]
 */

const path = require('path');
const { Pool } = require('pg');
const { assertLocalDbUrl } = require('./local-db-guard');

const NON_SIMULATED_PREDICATE = "COALESCE(metadata->>'simulated', 'false') <> 'true'";
const SIMULATED_PREDICATE = "COALESCE(metadata->>'simulated', 'false') = 'true'";

function parsePositiveIntFlag(argv, flag, defaultValue) {
  let value = defaultValue;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1]) {
      value = Number(argv[i + 1]);
    }
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return value;
}

function parseArgs(argv) {
  const storeId = parsePositiveIntFlag(argv, '--store-id', 1);
  const customerId = parsePositiveIntFlag(argv, '--customer-id', 3034);
  const sceneBId = parsePositiveIntFlag(argv, '--scene-b-id', 3031);
  const sceneDId = parsePositiveIntFlag(argv, '--scene-d-id', 2783);
  const sceneEId = parsePositiveIntFlag(argv, '--scene-e-id', 2019);
  const sceneEPartnerId = parsePositiveIntFlag(argv, '--scene-e-partner-id', 2004);
  const check = argv.includes('--check');
  const allowRealFeedback = argv.includes('--allow-real-feedback');

  return {
    check,
    storeId,
    customerId,
    sceneBId,
    sceneDId,
    sceneEId,
    sceneEPartnerId,
    allowRealFeedback
  };
}

function resolveDbConfigs(env = process.env) {
  const orderCfg = assertLocalDbUrl('ORDER_DATABASE_URL', env.ORDER_DATABASE_URL, {
    allowDockerHostRewrite: true
  });
  const inventoryCfg = assertLocalDbUrl('INVENTORY_DATABASE_URL', env.INVENTORY_DATABASE_URL, {
    allowDockerHostRewrite: true
  });
  const chatbotCfg = assertLocalDbUrl('CHATBOT_DATABASE_URL', env.CHATBOT_DATABASE_URL, {
    allowDockerHostRewrite: true
  });
  return { orderCfg, inventoryCfg, chatbotCfg };
}

async function runDemoCheck({
  orderPool,
  inventoryPool,
  chatbotPool,
  storeId = 1,
  customerId = 3034,
  sceneBId = 3031,
  sceneDId = 2783,
  sceneEId = 2019,
  sceneEPartnerId = 2004,
  allowRealFeedback = false,
  log = console.log
}) {
  if (!orderPool || !inventoryPool || !chatbotPool) {
    throw new Error('orderPool, inventoryPool, and chatbotPool are required');
  }

  const startTime = Date.now();
  const shelfTargetIds = [...new Set([sceneEId, sceneBId, sceneDId])];

  // 1. Read-only inventory stock checks for Scene B, Scene D, Scene E
  const { rows: shelfRows } = await inventoryPool.query(
    `SELECT pb.product_id::int AS product_id,
            COALESCE(SUM(ii.quantity_on_shelf), 0)::int AS qty_on_shelf
     FROM product_batch pb
     LEFT JOIN inventory_item ii ON ii.product_batch_id = pb.id
     WHERE pb.store_id = $1 AND pb.product_id = ANY($2::bigint[])
     GROUP BY pb.product_id`,
    [storeId, shelfTargetIds]
  );
  const shelfMap = new Map(shelfRows.map((r) => [Number(r.product_id), Number(r.qty_on_shelf)]));
  const qtySceneE = shelfMap.get(sceneEId) ?? 0;
  const qtySceneB = shelfMap.get(sceneBId) ?? 0;
  const qtySceneD = shelfMap.get(sceneDId) ?? 0;

  // 2. Active discounted batches should be 0 cleanly
  const { rows: [discountRow] } = await inventoryPool.query(
    `SELECT COUNT(*)::int AS active_discounted_batches
     FROM product_batch
     WHERE store_id = $1 AND discount_percentage > 0`,
    [storeId]
  );
  const activeDiscountedBatches = Number(discountRow?.active_discounted_batches || 0);

  // 3. Scene A organic history, semantic_trap check (E1), and "Mua lại" stock + trap ID check
  const { rows: orderProductRows } = await orderPool.query(
    `SELECT
       COUNT(DISTINCT o.id) FILTER (
         WHERE o.benchmark_kind = 'organic'
           AND o.status = 'delivered'
           AND o.payment_status = 'paid'
       )::int AS organic_orders,
       COUNT(DISTINCT o.id) FILTER (
         WHERE o.benchmark_kind = 'semantic_trap'
       )::int AS trap_orders,
       COALESCE(
         ARRAY_AGG(DISTINCT d.product_id) FILTER (
           WHERE o.benchmark_kind = 'organic'
             AND o.status = 'delivered'
             AND o.payment_status = 'paid'
             AND d.product_id IS NOT NULL
         ),
         '{}'::int[]
       ) AS purchased_product_ids,
       COALESCE(
         ARRAY_AGG(DISTINCT d.product_id) FILTER (
           WHERE d.product_id IS NOT NULL
         ),
         '{}'::int[]
       ) AS all_purchased_product_ids
     FROM sale_order o
     LEFT JOIN sale_order_detail d ON d.order_id = o.id
     WHERE o.store_id = $1
       AND o.customer_id = $2
       AND COALESCE(o.status, '') NOT IN ('cancelled', 'refunded')`,
    [storeId, customerId]
  );
  const organicOrders = Number(orderProductRows[0]?.organic_orders || 0);
  const trapOrders = Number(orderProductRows[0]?.trap_orders || 0);
  const purchasedIds = (orderProductRows[0]?.purchased_product_ids || [])
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0);
  const allPurchasedIds = (orderProductRows[0]?.all_purchased_product_ids || [])
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0);
  const stockLookupIds = [...new Set([...purchasedIds, ...allPurchasedIds])];

  let inStockPurchasedIds = [];
  if (stockLookupIds.length > 0) {
    const { rows: [inStockRow] } = await inventoryPool.query(
      `SELECT COALESCE(ARRAY_AGG(t.product_id::int ORDER BY t.product_id), '{}'::int[]) AS in_stock_ids
       FROM (
         SELECT pb.product_id
         FROM product_batch pb
         LEFT JOIN inventory_item ii ON ii.product_batch_id = pb.id
         WHERE pb.store_id = $1 AND pb.product_id = ANY($2::bigint[])
         GROUP BY pb.product_id
         HAVING COALESCE(SUM(ii.quantity_on_shelf), 0) > 0
       ) t`,
      [storeId, stockLookupIds]
    );
    inStockPurchasedIds = (inStockRow?.in_stock_ids || [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0);
  }
  const inStockPurchasedSet = new Set(inStockPurchasedIds);
  const buyAgainInStockCount = purchasedIds.filter((id) => inStockPurchasedSet.has(id)).length;
  const buyAgainTrapIds = inStockPurchasedIds.filter((id) => id >= 1001 && id <= 1022);

  // 4. Scene E clean organic co_purchase_stats (0 traps) & feedback clean
  const { rows: [copurchaseRow] } = await chatbotPool.query(
    `SELECT COUNT(*)::int AS total_pairs,
            COUNT(*) FILTER (
              WHERE product_id_a BETWEEN 1001 AND 1022
                AND product_id_b BETWEEN 1001 AND 1022
                AND co_purchase_count >= 30
            )::int AS trap_pairs,
            MAX(co_purchase_count) FILTER (
              WHERE (product_id_a = $2 AND product_id_b = $3)
                 OR (product_id_a = $3 AND product_id_b = $2)
            )::int AS pair_co_count
     FROM co_purchase_stats
     WHERE store_id = $1`,
    [storeId, sceneEId, sceneEPartnerId]
  );
  const trapPairs = Number(copurchaseRow?.trap_pairs || 0);
  const pairCoCount = Number(copurchaseRow?.pair_co_count || 0);

  const { rows: [feedbackRow] } = await chatbotPool.query(
    `SELECT COUNT(*) FILTER (WHERE ${NON_SIMULATED_PREDICATE})::int AS real_count,
            COUNT(*) FILTER (WHERE ${SIMULATED_PREDICATE})::int AS simulated_count
     FROM recommendation_feedback
     WHERE store_id = $1`,
    [storeId]
  );
  const realFeedback = Number(feedbackRow?.real_count || 0);
  const simulatedFeedback = Number(feedbackRow?.simulated_count || 0);

  const checks = [
    {
      scene: 'A',
      name: `customer_${customerId} organic history (>=2 orders) & Buy Again in stock (>=2)`,
      pass: organicOrders >= 2 && buyAgainInStockCount >= 2,
      detail: `organicOrders=${organicOrders}, buyAgainInStock=${buyAgainInStockCount}`
    },
    {
      scene: 'A-Trap',
      name: `customer_${customerId} has 0 semantic_trap orders (E1)`,
      pass: trapOrders === 0,
      detail: `trapOrders=${trapOrders}`
    },
    {
      scene: 'A-BuyAgain',
      name: `customer_${customerId} Buy Again has 0 trap product IDs 1001-1022 (E1)`,
      pass: buyAgainTrapIds.length === 0,
      detail: `buyAgainTrapIds=[${buyAgainTrapIds.join(',')}]`
    },
    {
      scene: 'B',
      name: `Product #${sceneBId} in stock on shelf (>0)`,
      pass: qtySceneB > 0,
      detail: `qtyOnShelf=${qtySceneB}`
    },
    {
      scene: 'D',
      name: `Product #${sceneDId} out of stock on shelf (=0)`,
      pass: qtySceneD === 0,
      detail: `qtyOnShelf=${qtySceneD}`
    },
    {
      scene: 'E',
      name: `Product #${sceneEId} in stock (>0) & organic #${sceneEId}<->#${sceneEPartnerId} fallback clean`,
      pass: qtySceneE > 0 && trapPairs === 0 && pairCoCount >= 1,
      detail: `qty${sceneEId}=${qtySceneE}, trapPairs=${trapPairs}, pair_${sceneEId}_${sceneEPartnerId}=${pairCoCount}`
    },
    {
      scene: 'Clean',
      name: 'Feedback & batch discounts clean',
      pass:
        (allowRealFeedback || realFeedback === 0) &&
        simulatedFeedback >= 2000 &&
        activeDiscountedBatches === 0,
      detail: `real=${realFeedback}, simulated=${simulatedFeedback}, activeDiscountedBatches=${activeDiscountedBatches}`
    }
  ];

  const allPassed = checks.every((c) => c.pass);
  const elapsedMs = Date.now() - startTime;

  log(`\nDemo Precondition Check (store_id=${storeId}, customer_id=${customerId}, ${elapsedMs}ms)\n`);
  for (const c of checks) {
    log(`[${c.pass ? 'PASS' : 'FAIL'}] Scene ${c.scene}: ${c.name} (${c.detail})`);
  }
  log(`\nOverall: ${allPassed ? 'PASS' : 'FAIL'}\n`);

  return {
    storeId,
    customerId,
    sceneBId,
    sceneDId,
    sceneEId,
    sceneEPartnerId,
    allPassed,
    checks,
    metrics: {
      organicOrders,
      trapOrders,
      buyAgainInStockCount,
      buyAgainTrapIds,
      qtySceneE,
      qtySceneB,
      qtySceneD,
      trapPairs,
      pairCoCount,
      realFeedback,
      simulatedFeedback,
      activeDiscountedBatches
    }
  };
}

async function main() {
  require('dotenv').config({ path: path.resolve(__dirname, '../.env.local') });
  const args = parseArgs(process.argv.slice(2));
  const { orderCfg, inventoryCfg, chatbotCfg } = resolveDbConfigs(process.env);

  const orderPool = new Pool({ connectionString: orderCfg.connectionString, ssl: false, max: 2 });
  const inventoryPool = new Pool({ connectionString: inventoryCfg.connectionString, ssl: false, max: 2 });
  const chatbotPool = new Pool({ connectionString: chatbotCfg.connectionString, ssl: false, max: 2 });

  try {
    const result = await runDemoCheck({
      orderPool,
      inventoryPool,
      chatbotPool,
      storeId: args.storeId,
      customerId: args.customerId,
      sceneBId: args.sceneBId,
      sceneDId: args.sceneDId,
      sceneEId: args.sceneEId,
      sceneEPartnerId: args.sceneEPartnerId,
      allowRealFeedback: args.allowRealFeedback
    });
    if (!result.allPassed) {
      process.exitCode = 1;
    }
  } finally {
    await Promise.allSettled([orderPool.end(), inventoryPool.end(), chatbotPool.end()]);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Demo precondition check failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  resolveDbConfigs,
  runDemoCheck
};
