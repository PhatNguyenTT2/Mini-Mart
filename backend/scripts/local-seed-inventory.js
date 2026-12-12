'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

require('dotenv').config({ path: path.resolve(__dirname, '../.env.local') });
const { assertLocalDbUrl } = require('./local-db-guard');

const STORE_ID = 1;
const SEED = 42;
const CHUNK_SIZE = 500;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return Math.floor(rng() * (max - min + 1)) + min;
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function addDaysIso(baseDate, days) {
  const d = new Date(Date.UTC(
    baseDate.getUTCFullYear(),
    baseDate.getUTCMonth(),
    baseDate.getUTCDate() + days
  ));
  return d.toISOString().slice(0, 10);
}

async function ensureStoreShelfLocations(invClient, storeId) {
  const existing = await invClient.query(`
    SELECT l.id
    FROM location l
    JOIN warehouse_block wb ON l.block_id = wb.id
    WHERE wb.store_id = $1 AND wb.type = 'store_shelf' AND l.is_active = TRUE
    ORDER BY l.id ASC
  `, [storeId]);

  if (existing.rows.length > 0) {
    return existing.rows.map(r => Number(r.id));
  }

  const blocks = [
    { name: 'Kho chính A', type: 'warehouse', rows: 10, cols: 10, prefix: 'W-A' },
    { name: 'Kho chính B', type: 'warehouse', rows: 10, cols: 10, prefix: 'W-B' },
    { name: 'Kho chính C', type: 'warehouse', rows: 10, cols: 10, prefix: 'W-C' },
    { name: 'Kệ trưng bày A', type: 'store_shelf', rows: 10, cols: 10, prefix: 'S-A' },
    { name: 'Kệ trưng bày B', type: 'store_shelf', rows: 10, cols: 10, prefix: 'S-B' },
    { name: 'Kệ trưng bày C', type: 'store_shelf', rows: 10, cols: 10, prefix: 'S-C' }
  ];

  for (const b of blocks) {
    const blockRes = await invClient.query(`
      INSERT INTO warehouse_block (store_id, name, type, rows, cols)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (store_id, name) DO UPDATE SET type = EXCLUDED.type
      RETURNING id
    `, [storeId, b.name, b.type, b.rows, b.cols]);
    const blockId = Number(blockRes.rows[0].id);

    const locBlockIds = [];
    const locNames = [];
    const locPositions = [];
    for (let pos = 1; pos <= 100; pos++) {
      locBlockIds.push(blockId);
      locNames.push(`${b.prefix}${String(pos).padStart(2, '0')}`);
      locPositions.push(pos);
    }

    await invClient.query(`
      INSERT INTO location (block_id, name, position, max_capacity, is_active)
      SELECT block_id, name, position, 5000, TRUE
      FROM unnest($1::bigint[], $2::text[], $3::int[]) AS t(block_id, name, position)
      ON CONFLICT (block_id, name) DO NOTHING
    `, [locBlockIds, locNames, locPositions]);
  }

  const created = await invClient.query(`
    SELECT l.id
    FROM location l
    JOIN warehouse_block wb ON l.block_id = wb.id
    WHERE wb.store_id = $1 AND wb.type = 'store_shelf' AND l.is_active = TRUE
    ORDER BY l.id ASC
  `, [storeId]);
  return created.rows.map(r => Number(r.id));
}

async function main() {
  const catalogDb = assertLocalDbUrl('CATALOG_DATABASE_URL', process.env.CATALOG_DATABASE_URL, {
    allowDockerHostRewrite: true
  });
  const inventoryDb = assertLocalDbUrl('INVENTORY_DATABASE_URL', process.env.INVENTORY_DATABASE_URL, {
    allowDockerHostRewrite: true
  });
  const orderDb = assertLocalDbUrl('ORDER_DATABASE_URL', process.env.ORDER_DATABASE_URL, {
    allowDockerHostRewrite: true
  });

  const catalogPool = new Pool({ connectionString: catalogDb.connectionString, ssl: catalogDb.ssl });
  const inventoryPool = new Pool({ connectionString: inventoryDb.connectionString, ssl: inventoryDb.ssl });
  const orderPool = new Pool({ connectionString: orderDb.connectionString, ssl: orderDb.ssl });

  try {
    console.log(`Connected local DBs: catalog=${catalogDb.database}, inventory=${inventoryDb.database}, order=${orderDb.database}`);

    const { rows: products } = await catalogPool.query(`
      SELECT id, category_id, name, unit_price
      FROM public.product
      WHERE is_active = TRUE
      ORDER BY id ASC
    `);

    if (products.length === 0) {
      throw new Error('No active products found in catalog DB.');
    }

    const { rows: velocityRows } = await orderPool.query(`
      SELECT
        d.product_id,
        COALESCE(SUM(d.quantity) FILTER (WHERE o.order_date >= NOW() - INTERVAL '26 weeks'), 0)::numeric AS qty_26w,
        COALESCE(SUM(d.quantity) FILTER (WHERE o.order_date >= NOW() - INTERVAL '4 weeks'), 0)::numeric AS qty_4w
      FROM public.sale_order o
      JOIN public.sale_order_detail d ON d.order_id = o.id
      WHERE o.store_id = $1
        AND o.status = 'delivered'
        AND o.payment_status = 'paid'
        AND d.product_id IS NOT NULL
        AND o.order_date >= NOW() - INTERVAL '26 weeks'
      GROUP BY d.product_id
    `, [STORE_ID]);

    const velocityMap = new Map();
    for (const row of velocityRows) {
      velocityMap.set(Number(row.product_id), {
        qty26w: Number(row.qty_26w) || 0,
        qty4w: Number(row.qty_4w) || 0
      });
    }

    const rng = mulberry32(SEED);
    const total = products.length;
    const oosTarget = Math.round(total * 0.08);
    const overstockTarget = Math.round(total * 0.07);
    const nearExpiryTarget = Math.round((total - oosTarget) * 0.06);

    const catCounts = new Map();
    for (const p of products) {
      const catId = Number(p.category_id);
      catCounts.set(catId, (catCounts.get(catId) || 0) + 1);
    }

    const eligibleOosIds = products
      .filter(p => (catCounts.get(Number(p.category_id)) || 0) >= 5)
      .map(p => Number(p.id));
    shuffleInPlace(eligibleOosIds, rng);

    const oosSet = new Set(eligibleOosIds.slice(0, oosTarget));
    if (oosSet.size < oosTarget) {
      const remainingIds = shuffleInPlace(
        products.map(p => Number(p.id)).filter(id => !oosSet.has(id)),
        rng
      );
      for (const id of remainingIds) {
        if (oosSet.size >= oosTarget) break;
        oosSet.add(id);
      }
    }

    const nonOos = products.filter(p => !oosSet.has(Number(p.id)));
    const zero4w = shuffleInPlace(
      nonOos.filter(p => (velocityMap.get(Number(p.id))?.qty4w || 0) === 0).map(p => Number(p.id)),
      rng
    );
    const active4w = shuffleInPlace(
      nonOos.filter(p => (velocityMap.get(Number(p.id))?.qty4w || 0) > 0).map(p => Number(p.id)),
      rng
    );
    const overstockSet = new Set([...zero4w, ...active4w].slice(0, overstockTarget));

    const stockedIds = shuffleInPlace(nonOos.map(p => Number(p.id)), rng);
    const nearExpirySet = new Set(stockedIds.slice(0, nearExpiryTarget));

    const normalIds = stockedIds.filter(id => !overstockSet.has(id));
    const lowStockPool = normalIds.filter(
      id => !nearExpirySet.has(id) && (velocityMap.get(id)?.qty26w || 0) > 0
    );
    const lowStockCap = Math.min(lowStockPool.length, Math.max(25, Math.round(normalIds.length * 0.08)));
    const lowStockSet = new Set(lowStockPool.slice(0, lowStockCap));

    const today = new Date();
    const invClient = await inventoryPool.connect();
    try {
      await invClient.query('BEGIN');

      await invClient.query(`
        DELETE FROM stock_out_detail
        WHERE batch_id IN (SELECT id FROM product_batch WHERE store_id = $1)
      `, [STORE_ID]);

      await invClient.query(`
        DELETE FROM inventory_movement
        WHERE inventory_item_id IN (
          SELECT ii.id
          FROM inventory_item ii
          JOIN product_batch pb ON ii.product_batch_id = pb.id
          WHERE pb.store_id = $1
        )
      `, [STORE_ID]);

      await invClient.query(`
        DELETE FROM inventory_item
        WHERE product_batch_id IN (SELECT id FROM product_batch WHERE store_id = $1)
      `, [STORE_ID]);

      await invClient.query(`DELETE FROM product_batch WHERE store_id = $1`, [STORE_ID]);

      const shelfLocationIds = await ensureStoreShelfLocations(invClient, STORE_ID);
      if (shelfLocationIds.length === 0) {
        throw new Error('Failed to resolve store_shelf locations for store 1');
      }

      const records = [];
      let countNormal = 0;
      let countOos = 0;
      let countOverstock = 0;
      let countNearExpiry = 0;

      for (let i = 0; i < products.length; i++) {
        const p = products[i];
        const productId = Number(p.id);
        const unitPrice = Math.max(1000, Math.round(Number(p.unit_price) || 20000));
        const costPrice = Math.round(unitPrice * 0.72);
        const vel = velocityMap.get(productId) || { qty26w: 0, qty4w: 0 };
        const avgWeekly = vel.qty26w / 26.0;
        const avgDaily = avgWeekly / 7.0;
        const reorderPoint = avgWeekly > 0 ? Math.max(5, Math.ceil(avgWeekly * 1.5)) : 10;

        let onShelf;
        let onHand;
        if (oosSet.has(productId)) {
          onShelf = 0;
          onHand = 0;
          countOos++;
        } else if (overstockSet.has(productId)) {
          onShelf = randInt(rng, 120, 260);
          onHand = randInt(rng, 120, 260);
          countOverstock++;
        } else {
          if (lowStockSet.has(productId)) {
            onShelf = randInt(rng, 2, Math.max(3, Math.floor(reorderPoint * 0.6)));
            onHand = 0;
          } else {
            onShelf = randInt(rng, 15, 90);
            onHand = randInt(rng, 10, 80);
          }
          countNormal++;
        }

        let mfgDate;
        let expiryDate;
        if (nearExpirySet.has(productId)) {
          const daysToExpiry = randInt(rng, 3, 21);
          const minStockForAlert = Math.max(25, Math.ceil(avgDaily * (daysToExpiry + 14)));
          if (onShelf + onHand < minStockForAlert) {
            onShelf = Math.max(onShelf, Math.min(minStockForAlert, 80));
            onHand = Math.max(onHand, minStockForAlert - onShelf);
          }
          expiryDate = addDaysIso(today, daysToExpiry);
          mfgDate = addDaysIso(today, daysToExpiry - 90);
          countNearExpiry++;
        } else {
          const daysToExpiry = randInt(rng, 180, 540);
          expiryDate = addDaysIso(today, daysToExpiry);
          mfgDate = addDaysIso(today, -30);
        }

        const totalQty = onShelf + onHand;
        const locationId = shelfLocationIds[i % shelfLocationIds.length];

        records.push({
          productId,
          costPrice,
          unitPrice,
          totalQty,
          onHand,
          onShelf,
          reorderPoint,
          locationId,
          mfgDate,
          expiryDate
        });
      }

      for (let start = 0; start < records.length; start += CHUNK_SIZE) {
        const chunk = records.slice(start, start + CHUNK_SIZE);

        const batchRes = await invClient.query(`
          INSERT INTO product_batch (
            store_id, product_id, cost_price, unit_price, discount_percentage,
            promotion_applied, quantity, mfg_date, expiry_date, status, notes
          )
          SELECT
            $1::bigint, product_id, cost_price, unit_price, 0,
            'none', quantity, mfg_date, expiry_date, 'active', 'Local deterministic seed (seed=42)'
          FROM unnest(
            $2::bigint[], $3::numeric[], $4::numeric[], $5::int[], $6::date[], $7::date[]
          ) AS t(product_id, cost_price, unit_price, quantity, mfg_date, expiry_date)
          RETURNING id, product_id
        `, [
          STORE_ID,
          chunk.map(r => r.productId),
          chunk.map(r => r.costPrice),
          chunk.map(r => r.unitPrice),
          chunk.map(r => r.totalQty),
          chunk.map(r => r.mfgDate),
          chunk.map(r => r.expiryDate)
        ]);

        const batchIdByProduct = new Map(batchRes.rows.map(r => [Number(r.product_id), Number(r.id)]));

        const itemRes = await invClient.query(`
          INSERT INTO inventory_item (
            product_batch_id, location_id, quantity_on_hand, quantity_on_shelf,
            quantity_reserved, reorder_point
          )
          SELECT batch_id, location_id, on_hand, on_shelf, 0, reorder_point
          FROM unnest(
            $1::bigint[], $2::bigint[], $3::int[], $4::int[], $5::int[]
          ) AS t(batch_id, location_id, on_hand, on_shelf, reorder_point)
          RETURNING id, product_batch_id
        `, [
          chunk.map(r => batchIdByProduct.get(r.productId)),
          chunk.map(r => r.locationId),
          chunk.map(r => r.onHand),
          chunk.map(r => r.onShelf),
          chunk.map(r => r.reorderPoint)
        ]);

        const itemIdByBatch = new Map(itemRes.rows.map(r => [Number(r.product_batch_id), Number(r.id)]));

        await invClient.query(`
          INSERT INTO inventory_movement (
            inventory_item_id, movement_type, quantity, reason, moved_at, performed_by
          )
          SELECT item_id, 'in', quantity, 'local_seed_42', NOW(), 1
          FROM unnest($1::bigint[], $2::int[]) AS t(item_id, quantity)
        `, [
          chunk.map(r => itemIdByBatch.get(batchIdByProduct.get(r.productId))),
          chunk.map(r => r.totalQty)
        ]);
      }

      await invClient.query('COMMIT');

      const inStockIds = records.filter(r => r.onShelf > 0).map(r => r.productId);
      const mappingsPath = path.resolve(__dirname, '../.ai-model-bundle/mappings.json');
      let bundleMatchPct = null;
      if (fs.existsSync(mappingsPath)) {
        const mappings = JSON.parse(fs.readFileSync(mappingsPath, 'utf8'));
        const modelSet = new Set((mappings.raw_item_ids || []).map(Number));
        const inModel = inStockIds.filter(id => modelSet.has(id)).length;
        bundleMatchPct = inStockIds.length > 0 ? ((inModel / inStockIds.length) * 100).toFixed(2) : '0.00';
      }

      if (bundleMatchPct !== null && Number(bundleMatchPct) < 95) {
        console.warn(`WARN: in-stock model bundle coverage is ${bundleMatchPct}% (< 95%)`);
      }

      console.log('Seed summary (store 1, seed=42):', {
        totalActive: total,
        normalInStock: countNormal,
        overstock: countOverstock,
        outOfStock: countOos,
        inStockPct: (((countNormal + countOverstock) / total) * 100).toFixed(2),
        oosPct: ((countOos / total) * 100).toFixed(2),
        overstockPct: ((countOverstock / total) * 100).toFixed(2),
        nearExpiryCount: countNearExpiry,
        nearExpiryOfTotalPct: ((countNearExpiry / total) * 100).toFixed(2),
        inStockInModelBundlePct: bundleMatchPct
      });
    } catch (err) {
      await invClient.query('ROLLBACK');
      throw err;
    } finally {
      invClient.release();
    }
  } finally {
    await catalogPool.end();
    await inventoryPool.end();
    await orderPool.end();
  }
}

main().catch(err => {
  console.error('Local inventory seed failed:', err.message);
  process.exit(1);
});
