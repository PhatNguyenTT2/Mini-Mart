'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

require('dotenv').config({ path: path.resolve(__dirname, '../.env.local') });
const { assertLocalDbUrl } = require('./local-db-guard');

async function queryDowDistribution(client) {
  const { rows } = await client.query(`
    SELECT EXTRACT(DOW FROM order_date)::int AS dow, COUNT(*)::int AS order_count
    FROM public.sale_order
    WHERE benchmark_run_id IS NOT NULL
    GROUP BY 1
    ORDER BY 1
  `);
  return rows;
}

async function main() {
  const dbConfig = assertLocalDbUrl('ORDER_DATABASE_URL', process.env.ORDER_DATABASE_URL, {
    allowDockerHostRewrite: true
  });

  const sqlPath = path.resolve(__dirname, 'local-shift-order-dates.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');

  const pool = new Pool({
    connectionString: dbConfig.connectionString,
    ssl: dbConfig.ssl,
    max: 2
  });

  const client = await pool.connect();
  try {
    console.log(`Connected to local order DB (${dbConfig.host}/${dbConfig.database})`);
    const beforeDow = await queryDowDistribution(client);

    await client.query(sql);

    const afterDow = await queryDowDistribution(client);
    const { rows: summaryRows } = await client.query(`
      SELECT
        MIN(order_date) AS min_order_date,
        MAX(order_date) AS max_order_date,
        EXTRACT(EPOCH FROM (NOW() - MAX(order_date))) / 86400.0 AS days_since_max,
        COUNT(*)::int AS total_orders
      FROM public.sale_order
      WHERE benchmark_run_id IS NOT NULL
    `);
    const { rows: metaRows } = await client.query(`
      SELECT key, value FROM public.local_data_meta ORDER BY key
    `);

    const beforeStr = JSON.stringify(beforeDow);
    const afterStr = JSON.stringify(afterDow);
    if (beforeStr !== afterStr) {
      throw new Error(`Day-of-week distribution changed! before=${beforeStr} after=${afterStr}`);
    }

    const summary = summaryRows[0];
    if (summary.total_orders > 0) {
      const daysSinceMax = Number(summary.days_since_max);
      if (!Number.isFinite(daysSinceMax) || daysSinceMax < -1 || daysSinceMax > 7) {
        throw new Error(`Expected MAX(order_date) within last 7 days, got days_since_max=${daysSinceMax}`);
      }
    }

    console.log('Summary:', summary);
    console.log('Meta:', metaRows);
    console.log('Day-of-week counts preserved:', afterDow);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(err => {
  console.error('Order date shift failed:', err.message);
  process.exit(1);
});
