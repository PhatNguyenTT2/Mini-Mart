'use strict';

const path = require('path');
const { Pool } = require('pg');

require('dotenv').config({ path: path.resolve(__dirname, '../.env.local') });
const { assertLocalDbUrl } = require('./local-db-guard');

const STORE_ID = 1;
const TEMP_NOTE = 'GATE3_TEMP_MULTIBATCH_TEST';

function parseArgs(argv) {
  const args = {
    create: argv.includes('--create'),
    inspect: argv.includes('--inspect'),
    cleanup: argv.includes('--cleanup'),
    productId: null,
    resetBatchId: null
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--product-id' && argv[i + 1]) {
      args.productId = Number(argv[i + 1]);
    }
    if (argv[i] === '--reset-batch' && argv[i + 1]) {
      args.resetBatchId = Number(argv[i + 1]);
    }
  }
  return args;
}

async function resolveInventoryPool() {
  const rawUrl = process.env.INVENTORY_DATABASE_URL
    || 'postgresql://minimart:minimart@127.0.0.1:5432/inventory_db?sslmode=disable';
  const cfg = assertLocalDbUrl('INVENTORY_DATABASE_URL', rawUrl, { allowDockerHostRewrite: true });
  return new Pool({ connectionString: cfg.connectionString, ssl: false });
}

async function inspectBatches(client, explicitProductId = null) {
  let productId = explicitProductId;
  if (!productId) {
    const found = await client.query(
      'SELECT product_id FROM product_batch WHERE store_id = $1 AND notes = $2 ORDER BY id DESC LIMIT 1',
      [STORE_ID, TEMP_NOTE]
    );
    if (found.rows.length > 0) {
      productId = Number(found.rows[0].product_id);
    }
  }
  if (!productId) {
    return { productId: null, batches: [] };
  }
  const { rows } = await client.query(
    `SELECT id, product_id, quantity, discount_percentage, promotion_applied,
            expiry_date::text AS expiry_date, status, notes
     FROM product_batch
     WHERE store_id = $1 AND product_id = $2
     ORDER BY expiry_date ASC NULLS LAST, id ASC`,
    [STORE_ID, productId]
  );
  return { productId, batches: rows };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.create && !args.inspect && !args.cleanup) {
    console.error('Usage: node backend/scripts/local-test-batch-discount.js [--create] [--inspect] [--cleanup] [--product-id <id>] [--reset-batch <id>]');
    process.exit(1);
  }

  const pool = await resolveInventoryPool();
  const client = await pool.connect();
  const report = {};

  try {
    if (args.create) {
      await client.query('BEGIN');
      // Idempotently reuse existing temp batch if already created
      const existingTemp = await client.query(
        'SELECT id, product_id FROM product_batch WHERE store_id = $1 AND notes = $2 LIMIT 1',
        [STORE_ID, TEMP_NOTE]
      );
      let targetProductId;
      let targetExpiringBatchId;
      let tempBatchId;

      if (existingTemp.rows.length > 0) {
        tempBatchId = Number(existingTemp.rows[0].id);
        targetProductId = Number(existingTemp.rows[0].product_id);
        const orig = await client.query(
          `SELECT id FROM product_batch
           WHERE store_id = $1 AND product_id = $2 AND notes IS DISTINCT FROM $3 AND status = 'active'
           ORDER BY expiry_date ASC, id ASC LIMIT 1`,
          [STORE_ID, targetProductId, TEMP_NOTE]
        );
        targetExpiringBatchId = Number(orig.rows[0]?.id);
      } else {
        const candidate = await client.query(
          `SELECT pb.id, pb.product_id, pb.cost_price, pb.unit_price,
                  (pb.expiry_date - CURRENT_DATE)::int AS days_to_expiry
           FROM product_batch pb
           WHERE pb.store_id = $1
             AND pb.status = 'active'
             AND pb.quantity > 0
             AND COALESCE(pb.discount_percentage, 0) = 0
             AND pb.expiry_date BETWEEN CURRENT_DATE AND (CURRENT_DATE + 21)
           ORDER BY pb.expiry_date ASC, pb.id ASC
           LIMIT 1`,
          [STORE_ID]
        );
        if (candidate.rows.length === 0) {
          throw new Error('No active expiring (0..21d) batch with quantity > 0 found in inventory_db');
        }
        const row = candidate.rows[0];
        targetExpiringBatchId = Number(row.id);
        targetProductId = Number(row.product_id);

        const batchInsert = await client.query(
          `INSERT INTO product_batch (
             store_id, product_id, cost_price, unit_price, discount_percentage,
             promotion_applied, quantity, mfg_date, expiry_date, status, notes
           )
           VALUES (
             $1, $2, $3, $4, 0,
             'none', 20, CURRENT_DATE, CURRENT_DATE + 365, 'active', $5
           )
           RETURNING id`,
          [STORE_ID, targetProductId, row.cost_price, row.unit_price, TEMP_NOTE]
        );
        tempBatchId = Number(batchInsert.rows[0].id);

        const locRes = await client.query(
          `SELECT l.id FROM location l
           JOIN warehouse_block wb ON l.block_id = wb.id
           WHERE wb.store_id = $1 AND l.is_active = TRUE
           ORDER BY l.id ASC LIMIT 1`,
          [STORE_ID]
        );
        const locationId = locRes.rows[0]?.id || null;

        await client.query(
          `INSERT INTO inventory_item (
             product_batch_id, location_id, quantity_on_hand, quantity_on_shelf,
             quantity_reserved, reorder_point
           )
           VALUES ($1, $2, 20, 0, 0, 10)`,
          [tempBatchId, locationId]
        );
      }

      await client.query('COMMIT');
      report.created = {
        productId: targetProductId,
        targetExpiringBatchId,
        tempBatchId,
        tempNote: TEMP_NOTE
      };
      args.productId = targetProductId;
    }

    if (args.cleanup) {
      await client.query('BEGIN');
      if (!args.productId) {
        const beforeClean = await inspectBatches(client, null);
        if (beforeClean.productId) args.productId = beforeClean.productId;
      }

      const deletedItems = await client.query(
        `DELETE FROM inventory_item ii
         USING product_batch pb
         WHERE ii.product_batch_id = pb.id AND pb.store_id = $1 AND pb.notes = $2
         RETURNING ii.id, pb.id AS batch_id`,
        [STORE_ID, TEMP_NOTE]
      );
      const deletedBatches = await client.query(
        `DELETE FROM product_batch
         WHERE store_id = $1 AND notes = $2
         RETURNING id, product_id`,
        [STORE_ID, TEMP_NOTE]
      );

      let resetBatch = null;
      if (args.resetBatchId) {
        const rst = await client.query(
          `UPDATE product_batch
           SET discount_percentage = 0, promotion_applied = 'none'
           WHERE store_id = $1 AND id = $2
           RETURNING id, product_id, discount_percentage, promotion_applied`,
          [STORE_ID, args.resetBatchId]
        );
        resetBatch = rst.rows[0] || null;
      }

      await client.query('COMMIT');
      report.cleanedUp = {
        deletedItems: deletedItems.rowCount,
        deletedBatches: deletedBatches.rows.map((r) => Number(r.id)),
        resetBatch
      };
    }

    if (args.inspect) {
      report.inspected = await inspectBatches(client, args.productId);
    }

    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
