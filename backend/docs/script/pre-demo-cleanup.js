'use strict';

/**
 * Pre-Demo Cleanup Script — Reset real feedback while preserving simulated A/B data.
 *
 * Usage:
 *   node backend/docs/script/pre-demo-cleanup.js [--dry-run] [--store-id 1] [--reset-weights]
 */

const path = require('path');
const { Pool } = require('pg');
const { assertLocalDbUrl } = require('../../scripts/local-db-guard');

const NON_SIMULATED_PREDICATE = "COALESCE(metadata->>'simulated', 'false') <> 'true'";
const SIMULATED_PREDICATE = "COALESCE(metadata->>'simulated', 'false') = 'true'";

function parseArgs(argv) {
  let storeId = 1;
  const dryRun = argv.includes('--dry-run');
  const resetWeights = argv.includes('--reset-weights');

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--store-id' && argv[i + 1]) {
      storeId = Number(argv[i + 1]);
    }
  }

  if (!Number.isInteger(storeId) || storeId <= 0) {
    throw new Error('--store-id must be a positive integer');
  }

  return { storeId, dryRun, resetWeights };
}

function resolveCleanupDbConfig(env = process.env) {
  const rawUrl = env.CHATBOT_DATABASE_URL || env.DATABASE_URL;
  return assertLocalDbUrl('CHATBOT_DATABASE_URL', rawUrl, {
    allowDockerHostRewrite: true
  });
}

async function queryFeedbackCounts(pool, storeId) {
  const { rows: [counts] } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE ${NON_SIMULATED_PREDICATE})::int AS real_count,
       COUNT(*) FILTER (WHERE ${SIMULATED_PREDICATE})::int AS simulated_count,
       COUNT(*)::int AS total_count
     FROM recommendation_feedback
     WHERE store_id = $1`,
    [storeId]
  );
  return {
    realCount: Number(counts?.real_count || 0),
    simulatedCount: Number(counts?.simulated_count || 0),
    totalCount: Number(counts?.total_count || 0)
  };
}

async function runCleanup({
  pool,
  storeId = 1,
  dryRun = false,
  resetWeights = false,
  log = console.log
}) {
  if (!pool) {
    throw new Error('pool is required');
  }

  const startTime = Date.now();
  log(`\nPre-Demo Cleanup (store_id=${storeId}, dryRun=${dryRun}, resetWeights=${resetWeights})\n`);

  const before = await queryFeedbackCounts(pool, storeId);
  let deletedRealCount = 0;

  if (dryRun) {
    log(
      `[dry-run] Would delete ${before.realCount} real feedback row(s) (${NON_SIMULATED_PREDICATE}) and keep ${before.simulatedCount} simulated row(s).`
    );
  } else {
    const delRes = await pool.query(
      `DELETE FROM recommendation_feedback WHERE store_id = $1 AND ${NON_SIMULATED_PREDICATE}`,
      [storeId]
    );
    deletedRealCount = Number(delRes.rowCount || 0);
    log(
      `Deleted ${deletedRealCount} real feedback row(s); preserved ${before.simulatedCount} simulated row(s).`
    );

    if (resetWeights) {
      await pool.query(
        `INSERT INTO ensemble_weights (store_id, alpha, beta, gamma, delta, updated_at)
         VALUES ($1, 0.400, 0.250, 0.250, 0.100, NOW())
         ON CONFLICT (store_id)
         DO UPDATE SET alpha = 0.400, beta = 0.250, gamma = 0.250, delta = 0.100, updated_at = NOW()`,
        [storeId]
      );
      await pool.query('DELETE FROM ensemble_weights_history WHERE store_id = $1', [storeId]);
      await pool.query(
        `INSERT INTO ensemble_weights_history (store_id, alpha, beta, gamma, delta, feedback_count, trigger_type, created_at)
         VALUES ($1, 0.400, 0.250, 0.250, 0.100, 0, 'baseline', NOW())`,
        [storeId]
      );
      log('Reset ensemble_weights and ensemble_weights_history to baseline.');
    }
  }

  const after = dryRun ? before : await queryFeedbackCounts(pool, storeId);

  const { rows: [aprioriStats] } = await pool.query(
    `SELECT COUNT(*)::int AS pair_count,
            COALESCE(MAX(co_purchase_count), 0)::int AS max_freq,
            COUNT(*) FILTER (
              WHERE ((product_id_a BETWEEN 1001 AND 1022) OR (product_id_b BETWEEN 1001 AND 1022))
                AND co_purchase_count >= 30
            )::int AS trap_pairs
     FROM co_purchase_stats
     WHERE store_id = $1`,
    [storeId]
  );

  const { rows: [freqStats] } = await pool.query(
    `SELECT COUNT(*)::int AS product_count,
            COALESCE(MAX(order_count), 0)::int AS max_orders
     FROM product_order_frequency
     WHERE store_id = $1`,
    [storeId]
  );

  const { rows: [interactionStats] } = await pool.query(
    `SELECT COUNT(DISTINCT user_id)::int AS user_count,
            COUNT(*)::int AS total_rows
     FROM user_product_interaction
     WHERE store_id = $1`,
    [storeId]
  );

  const { rows: [kbStats] } = await pool.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE is_in_stock = true)::int AS in_stock
     FROM product_knowledge_base
     WHERE store_id = $1`,
    [storeId]
  );

  const { rows: topPairs } = await pool.query(
    `SELECT product_id_a, product_id_b, co_purchase_count
     FROM co_purchase_stats
     WHERE store_id = $1
     ORDER BY co_purchase_count DESC, lift DESC, product_id_a ASC, product_id_b ASC
     LIMIT 5`,
    [storeId]
  );

  const aprioriOk = Number(aprioriStats?.pair_count || 0) > 0 && Number(aprioriStats?.trap_pairs || 0) === 0;
  const freqOk = Number(freqStats?.product_count || 0) > 0;
  const interOk = Number(interactionStats?.user_count || 0) > 0;
  const kbOk = Number(kbStats?.total || 0) > 0;
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

  log(`Feedback counts — before: real=${before.realCount}, simulated=${before.simulatedCount} | after: real=${after.realCount}, simulated=${after.simulatedCount}`);
  log(`Apriori (co_purchase_stats): ${aprioriStats.pair_count} pairs, max=${aprioriStats.max_freq}, trapPairs=${aprioriStats.trap_pairs}`);
  log(`Frequencies (product_order_frequency): ${freqStats.product_count} products, max=${freqStats.max_orders}`);
  log(`CF interactions: ${interactionStats.user_count} users, ${interactionStats.total_rows} rows`);
  log(`Knowledge Base: ${kbStats.total} products (${kbStats.in_stock} in stock)`);
  if (Number(aprioriStats?.trap_pairs || 0) > 0) {
    log('WARNING: semantic_trap pairs detected in co_purchase_stats — run: node backend/scripts/local-rebuild-copurchase.js');
  }
  if (topPairs.length > 0) {
    log('Top 5 organic co-purchase pairs:');
    for (const p of topPairs) {
      log(`  [${p.co_purchase_count}x] #${p.product_id_a} <-> #${p.product_id_b}`);
    }
  }
  log(`Checklist ready=${aprioriOk && freqOk && interOk && kbOk} (${elapsedSec}s). Next: reset any test batch discounts with local-test-batch-discount.js --cleanup --reset-batch 4970`);
  log('Demo usernames: customer_3034 (storefront, backup: customer_1442), demo.manager (admin/insights) — passwords in demo-accounts.local.md.');

  return {
    storeId,
    dryRun,
    resetWeights,
    before,
    after,
    deletedRealCount,
    preservedSimulatedCount: after.simulatedCount,
    apriori: {
      pairCount: Number(aprioriStats?.pair_count || 0),
      maxFreq: Number(aprioriStats?.max_freq || 0),
      trapPairs: Number(aprioriStats?.trap_pairs || 0)
    },
    frequencies: {
      productCount: Number(freqStats?.product_count || 0),
      maxOrders: Number(freqStats?.max_orders || 0)
    },
    interactions: {
      userCount: Number(interactionStats?.user_count || 0),
      totalRows: Number(interactionStats?.total_rows || 0)
    },
    knowledgeBase: {
      total: Number(kbStats?.total || 0),
      inStock: Number(kbStats?.in_stock || 0)
    },
    topPairs,
    ready: aprioriOk && freqOk && interOk && kbOk
  };
}

async function main() {
  require('dotenv').config({ path: path.resolve(__dirname, '../../.env.local') });
  const args = parseArgs(process.argv.slice(2));
  const cfg = resolveCleanupDbConfig(process.env);
  const pool = new Pool({
    connectionString: cfg.connectionString,
    ssl: false,
    max: 2
  });

  try {
    const result = await runCleanup({
      pool,
      storeId: args.storeId,
      dryRun: args.dryRun,
      resetWeights: args.resetWeights
    });
    if (!result.ready) {
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Pre-demo cleanup failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  NON_SIMULATED_PREDICATE,
  SIMULATED_PREDICATE,
  parseArgs,
  resolveCleanupDbConfig,
  queryFeedbackCounts,
  runCleanup
};
