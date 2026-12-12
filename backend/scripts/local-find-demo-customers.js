'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

require('dotenv').config({ path: path.resolve(__dirname, '../.env.local') });
const { assertLocalDbUrl } = require('./local-db-guard');

const INDUSTRY_BUCKETS = [
  {
    key: 'beverages',
    label: 'Đồ uống',
    pattern: /bia|rượu|nước|thức uống|đồ uống|trà|cà phê|giải khát/i
  },
  {
    key: 'mom_and_baby',
    label: 'Mẹ & Bé',
    pattern: /mẹ|bé|tã|bỉm|sữa bột|trẻ em|chăm sóc bé/i
  },
  {
    key: 'dry_goods',
    label: 'Đồ khô',
    pattern: /khô|gia vị|mì|miến|bún|bánh|kẹo|snack|gạo|đồ hộp|thực phẩm/i
  }
];

function buildRootCategoryResolver(categories) {
  const byId = new Map(categories.map(c => [Number(c.id), c]));
  const rootNameCache = new Map();

  function getRootName(catId) {
    if (rootNameCache.has(catId)) return rootNameCache.get(catId);
    let current = byId.get(catId);
    let depth = 0;
    while (current && current.parent_id != null && depth < 6) {
      const parent = byId.get(Number(current.parent_id));
      if (!parent) break;
      current = parent;
      depth++;
    }
    const name = current ? current.name : 'Khác';
    rootNameCache.set(catId, name);
    return name;
  }

  return getRootName;
}

async function main() {
  const mappingsPath = path.resolve(__dirname, '../.ai-model-bundle/mappings.json');
  if (!fs.existsSync(mappingsPath)) {
    throw new Error(`Model mappings not found at ${mappingsPath}`);
  }
  const mappings = JSON.parse(fs.readFileSync(mappingsPath, 'utf8'));
  const bundleUserSet = new Set((mappings.raw_user_ids || []).map(Number));

  const orderDb = assertLocalDbUrl('ORDER_DATABASE_URL', process.env.ORDER_DATABASE_URL, {
    allowDockerHostRewrite: true
  });
  const catalogDb = assertLocalDbUrl('CATALOG_DATABASE_URL', process.env.CATALOG_DATABASE_URL, {
    allowDockerHostRewrite: true
  });
  const authDb = assertLocalDbUrl('AUTH_DATABASE_URL', process.env.AUTH_DATABASE_URL, {
    allowDockerHostRewrite: true
  });

  const orderPool = new Pool({ connectionString: orderDb.connectionString, ssl: orderDb.ssl });
  const catalogPool = new Pool({ connectionString: catalogDb.connectionString, ssl: catalogDb.ssl });
  const authPool = new Pool({ connectionString: authDb.connectionString, ssl: authDb.ssl });

  try {
    const [{ rows: catRows }, { rows: prodRows }, { rows: orderSummaryRows }, { rows: orderItemRows }, { rows: accountRows }] =
      await Promise.all([
        catalogPool.query('SELECT id, parent_id, name FROM public.category'),
        catalogPool.query('SELECT id, category_id FROM public.product WHERE is_active = TRUE'),
        orderPool.query(`
          SELECT o.customer_id,
                 COUNT(DISTINCT o.id)::int AS order_count,
                 COALESCE(SUM(d.quantity), 0)::int AS total_items
          FROM public.sale_order o
          JOIN public.sale_order_detail d ON d.order_id = o.id
          WHERE o.store_id = 1
            AND o.status = 'delivered'
            AND o.payment_status = 'paid'
            AND o.customer_id IS NOT NULL
          GROUP BY o.customer_id
          HAVING COUNT(DISTINCT o.id) >= 5
        `),
        orderPool.query(`
          SELECT o.customer_id,
                 d.product_id,
                 SUM(d.quantity)::int AS qty
          FROM public.sale_order o
          JOIN public.sale_order_detail d ON d.order_id = o.id
          WHERE o.store_id = 1
            AND o.status = 'delivered'
            AND o.payment_status = 'paid'
            AND o.customer_id IS NOT NULL
            AND d.product_id IS NOT NULL
          GROUP BY o.customer_id, d.product_id
        `),
        authPool.query(`
          SELECT c.id AS customer_id, u.username, c.full_name
          FROM public.customer c
          JOIN public.user_account u ON u.id = c.user_id
          WHERE c.is_active = TRUE AND u.is_active = TRUE
        `)
      ]);

    const getRootName = buildRootCategoryResolver(catRows);
    const prodRootMap = new Map();
    for (const p of prodRows) {
      prodRootMap.set(Number(p.id), getRootName(Number(p.category_id)));
    }

    const accountMap = new Map(accountRows.map(a => [Number(a.customer_id), a]));
    const summaryMap = new Map(orderSummaryRows.map(s => [Number(s.customer_id), s]));

    const catQtyByCustomer = new Map();
    for (const row of orderItemRows) {
      const cid = Number(row.customer_id);
      if (!bundleUserSet.has(cid) || !summaryMap.has(cid) || !accountMap.has(cid)) continue;
      const rootName = prodRootMap.get(Number(row.product_id));
      if (!rootName) continue;
      if (!catQtyByCustomer.has(cid)) catQtyByCustomer.set(cid, new Map());
      const cmap = catQtyByCustomer.get(cid);
      cmap.set(rootName, (cmap.get(rootName) || 0) + Number(row.qty));
    }

    const candidates = [];
    for (const [cid, cmap] of catQtyByCustomer.entries()) {
      const summary = summaryMap.get(cid);
      const acct = accountMap.get(cid);
      const sortedCats = [...cmap.entries()].sort((a, b) => b[1] - a[1]);
      if (sortedCats.length === 0) continue;
      const [dominantCategory, dominantQty] = sortedCats[0];
      const totalItems = Number(summary.total_items) || 1;
      candidates.push({
        customerId: cid,
        username: acct.username,
        fullName: acct.full_name,
        orderCount: Number(summary.order_count),
        totalItems,
        dominantCategory,
        dominantShare: dominantQty / totalItems
      });
    }

    candidates.sort((a, b) => {
      if (b.dominantShare !== a.dominantShare) return b.dominantShare - a.dominantShare;
      if (b.orderCount !== a.orderCount) return b.orderCount - a.orderCount;
      return a.customerId - b.customerId;
    });

    const picked = [];
    const usedIds = new Set();
    const usedCategories = new Set();

    for (const bucket of INDUSTRY_BUCKETS) {
      const match = candidates.find(
        c => !usedIds.has(c.customerId) && bucket.pattern.test(c.dominantCategory)
      );
      if (match) {
        picked.push({ industry: bucket.label, ...match });
        usedIds.add(match.customerId);
        usedCategories.add(match.dominantCategory);
      }
    }

    for (const c of candidates) {
      if (picked.length >= 3) break;
      if (usedIds.has(c.customerId) || usedCategories.has(c.dominantCategory)) continue;
      picked.push({ industry: c.dominantCategory, ...c });
      usedIds.add(c.customerId);
      usedCategories.add(c.dominantCategory);
    }

    console.log('| Ngành | Username | Customer ID | Họ tên | Số đơn | Tổng SL | Nhóm hàng chủ đạo |');
    console.log('|---|---|---|---|---:|---:|---|');
    for (const row of picked) {
      console.log(
        `| ${row.industry} | ${row.username} | ${row.customerId} | ${row.fullName} | ${row.orderCount} | ${row.totalItems} | ${row.dominantCategory} |`
      );
    }
  } finally {
    await orderPool.end();
    await catalogPool.end();
    await authPool.end();
  }
}

main().catch(err => {
  console.error('Demo customer query failed:', err.message);
  process.exit(1);
});
