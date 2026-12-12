'use strict';

const path = require('path');
const { Pool } = require('pg');
const { assertLocalDbUrl } = require('./local-db-guard');
const {
  buildOrderBasketQuery,
  computeCoPurchaseMetrics
} = require('../services/chatbot/src/services/copurchase.metrics');

const CHUNK_SIZE = 500;

function parseArgs(argv) {
  let storeId = 1;
  let minCount = 2;
  const dryRun = argv.includes('--dry-run');

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--store-id' && argv[i + 1]) {
      storeId = Number(argv[i + 1]);
    }
    if (argv[i] === '--min-count' && argv[i + 1]) {
      minCount = Number(argv[i + 1]);
    }
  }

  if (!Number.isInteger(storeId) || storeId <= 0) {
    throw new Error('--store-id must be a positive integer');
  }
  if (!Number.isInteger(minCount) || minCount < 1) {
    throw new Error('--min-count must be a positive integer');
  }

  return { storeId, minCount, dryRun };
}

function resolveDbConfigs(env = process.env) {
  const orderCfg = assertLocalDbUrl('ORDER_DATABASE_URL', env.ORDER_DATABASE_URL, {
    allowDockerHostRewrite: true
  });
  const chatbotCfg = assertLocalDbUrl('CHATBOT_DATABASE_URL', env.CHATBOT_DATABASE_URL, {
    allowDockerHostRewrite: true
  });
  return { orderCfg, chatbotCfg };
}

async function rebuildCoPurchaseStats({
  orderPool,
  chatbotPool,
  storeId = 1,
  minCount = 2,
  dryRun = false
}) {
  if (!orderPool || !chatbotPool) {
    throw new Error('Both orderPool and chatbotPool are required');
  }

  const basketSql = buildOrderBasketQuery({ organicOnly: true });
  const { rows } = await orderPool.query(basketSql, [storeId]);
  const { totalOrders, productFreqs, pairs } = computeCoPurchaseMetrics(rows, { minCount });

  const freqEntries = [...productFreqs.entries()]
    .map(([productId, orderCount]) => ({ productId, orderCount }))
    .sort((a, b) => b.orderCount - a.orderCount || a.productId - b.productId);

  if (!dryRun) {
    const client = await chatbotPool.connect();
    try {
      await client.query('BEGIN');

      await client.query('DELETE FROM co_purchase_stats WHERE store_id = $1', [storeId]);
      for (let i = 0; i < pairs.length; i += CHUNK_SIZE) {
        const chunk = pairs.slice(i, i + CHUNK_SIZE);
        const placeholders = [];
        const params = [];
        let idx = 1;
        for (const p of chunk) {
          placeholders.push(
            `($${idx}, $${idx + 1}, $${idx + 2}, $${idx + 3}, $${idx + 4}, $${idx + 5}, $${idx + 6}, $${idx + 7}, $${idx + 8}, NOW())`
          );
          params.push(
            p.productIdA,
            p.productIdB,
            storeId,
            p.coPurchaseCount,
            p.support,
            p.confidenceAB,
            p.confidenceBA,
            p.lift,
            p.totalOrders
          );
          idx += 9;
        }
        await client.query(
          `INSERT INTO co_purchase_stats
             (product_id_a, product_id_b, store_id, co_purchase_count, support, confidence_ab, confidence_ba, lift, total_orders, last_updated_at)
           VALUES ${placeholders.join(', ')}`,
          params
        );
      }

      await client.query('DELETE FROM product_order_frequency WHERE store_id = $1', [storeId]);
      for (let i = 0; i < freqEntries.length; i += CHUNK_SIZE) {
        const chunk = freqEntries.slice(i, i + CHUNK_SIZE);
        const placeholders = [];
        const params = [];
        let idx = 1;
        for (const f of chunk) {
          placeholders.push(`($${idx}, $${idx + 1}, $${idx + 2}, NOW())`);
          params.push(f.productId, storeId, f.orderCount);
          idx += 3;
        }
        await client.query(
          `INSERT INTO product_order_frequency
             (product_id, store_id, order_count, last_computed_at)
           VALUES ${placeholders.join(', ')}`,
          params
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    storeId,
    dryRun,
    totalOrganicOrders: totalOrders,
    distinctProducts: freqEntries.length,
    qualifyingPairs: pairs.length,
    top10Pairs: pairs.slice(0, 10),
    top10Frequencies: freqEntries.slice(0, 10)
  };
}

async function main() {
  require('dotenv').config({ path: path.resolve(__dirname, '../.env.local') });
  const args = parseArgs(process.argv.slice(2));
  const { orderCfg, chatbotCfg } = resolveDbConfigs(process.env);

  const orderPool = new Pool({
    connectionString: orderCfg.connectionString,
    ssl: false,
    options: '-c default_transaction_read_only=on',
    max: 2
  });
  const chatbotPool = new Pool({
    connectionString: chatbotCfg.connectionString,
    ssl: false,
    max: 2
  });

  try {
    const summary = await rebuildCoPurchaseStats({
      orderPool,
      chatbotPool,
      storeId: args.storeId,
      minCount: args.minCount,
      dryRun: args.dryRun
    });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await orderPool.end();
    await chatbotPool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Failed to rebuild organic co_purchase_stats: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  resolveDbConfigs,
  rebuildCoPurchaseStats
};
