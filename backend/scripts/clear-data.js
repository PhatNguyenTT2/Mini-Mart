/**
 * Clear Catalog + Inventory data on local DB.
 * Refuses to run unless DATABASE_URL targets localhost or 127.0.0.1.
 */
const path = require('path');
const { Pool } = require('pg');
require('dotenv').config({ path: path.resolve(__dirname, '../.env.local') });
const { assertLocalDbUrl } = require('./local-db-guard');

async function clearData() {
  const dbConfig = assertLocalDbUrl('DATABASE_URL', process.env.DATABASE_URL);
  const pool = new Pool({
    connectionString: dbConfig.connectionString,
    ssl: dbConfig.ssl,
    max: 2
  });

  const client = await pool.connect();

  try {
    console.log(`🔗 Connected to local DB (${dbConfig.host}/${dbConfig.database})`);
    console.log('');

    // Phase A: Clear Inventory data
    console.log('=== PHASE A: Clearing Inventory data ===');
    
    const inventoryTables = [
      'stock_out_detail',
      'stock_out_order', 
      'inventory_movement',
      'inventory_item',
      'product_batch'
    ];

    for (const table of inventoryTables) {
      try {
        const result = await client.query(`TRUNCATE TABLE ${table} CASCADE`);
        console.log(`  ✅ TRUNCATED: ${table}`);
      } catch (err) {
        if (err.message.includes('does not exist')) {
          console.log(`  ⚠️  SKIPPED: ${table} (table does not exist)`);
        } else {
          throw err;
        }
      }
    }

    // Phase B: Clear Catalog data
    console.log('');
    console.log('=== PHASE B: Clearing Catalog data ===');
    
    const catalogTables = [
      'product_price_history',
      'product',
      'category'
    ];

    for (const table of catalogTables) {
      try {
        await client.query(`TRUNCATE TABLE ${table} CASCADE`);
        console.log(`  ✅ TRUNCATED: ${table}`);
      } catch (err) {
        if (err.message.includes('does not exist')) {
          console.log(`  ⚠️  SKIPPED: ${table} (table does not exist)`);
        } else {
          throw err;
        }
      }
    }

    // Verification
    console.log('');
    console.log('=== VERIFICATION ===');
    
    const allTables = [...inventoryTables, ...catalogTables];
    for (const table of allTables) {
      try {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS cnt FROM ${table}`);
        const count = rows[0].cnt;
        const icon = count === 0 ? '✅' : '❌';
        console.log(`  ${icon} ${table}: ${count} rows`);
      } catch (err) {
        console.log(`  ⚠️  ${table}: cannot verify (${err.message})`);
      }
    }

    console.log('');
    console.log('🎉 Data clearing complete!');

  } catch (err) {
    console.error('❌ Error:', err.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

clearData();
