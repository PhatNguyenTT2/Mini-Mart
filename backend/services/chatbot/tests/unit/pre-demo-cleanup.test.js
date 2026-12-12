'use strict';

jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const {
  NON_SIMULATED_PREDICATE,
  parseArgs,
  resolveCleanupDbConfig,
  runCleanup
} = require('../../../../docs/script/pre-demo-cleanup');

function buildMockPool({ beforeCounts, afterCounts, deletedRows = 12, trapPairs = 0 }) {
  let countsCall = 0;
  const query = jest.fn((sql) => {
    if (sql.includes('FROM recommendation_feedback') && sql.includes('FILTER')) {
      countsCall += 1;
      const c = countsCall === 1 ? beforeCounts : afterCounts;
      return Promise.resolve({ rows: [c] });
    }
    if (sql.startsWith('DELETE FROM recommendation_feedback')) {
      return Promise.resolve({ rowCount: deletedRows });
    }
    if (sql.includes('FROM co_purchase_stats') && sql.includes('trap_pairs')) {
      return Promise.resolve({
        rows: [{ pair_count: 7043, max_freq: 30, trap_pairs: trapPairs }]
      });
    }
    if (sql.includes('FROM product_order_frequency')) {
      return Promise.resolve({ rows: [{ product_count: 4143, max_orders: 36 }] });
    }
    if (sql.includes('FROM user_product_interaction')) {
      return Promise.resolve({ rows: [{ user_count: 5000, total_rows: 120000 }] });
    }
    if (sql.includes('FROM product_knowledge_base')) {
      return Promise.resolve({ rows: [{ total: 5200, in_stock: 4784 }] });
    }
    if (sql.includes('SELECT product_id_a, product_id_b')) {
      return Promise.resolve({
        rows: [{ product_id_a: 2081, product_id_b: 2086, co_purchase_count: 30 }]
      });
    }
    return Promise.resolve({ rowCount: 0, rows: [] });
  });
  return { query };
}

describe('pre-demo-cleanup script (P3)', () => {
  it('enforces local-db-guard and rewrites host.docker.internal', () => {
    expect(() =>
      resolveCleanupDbConfig({
        CHATBOT_DATABASE_URL: 'postgresql://user:pass@remote.supabase.co:5432/chatbot_db'
      })
    ).toThrow(/non-local host/i);

    const localCfg = resolveCleanupDbConfig({
      CHATBOT_DATABASE_URL: 'postgresql://minimart:minimart@host.docker.internal:5432/chatbot_db'
    });
    expect(localCfg.host).toBe('127.0.0.1');
    expect(localCfg.ssl).toBe(false);
  });

  it('uses text predicate COALESCE(metadata->>\'simulated\', \'false\') <> \'true\' instead of boolean cast', () => {
    expect(NON_SIMULATED_PREDICATE).toBe("COALESCE(metadata->>'simulated', 'false') <> 'true'");
    expect(NON_SIMULATED_PREDICATE).not.toContain('::boolean');
  });

  it('supports --dry-run without deleting rows and reports before/after counts', async () => {
    const pool = buildMockPool({
      beforeCounts: { real_count: 15, simulated_count: 2069, total_count: 2084 },
      afterCounts: { real_count: 15, simulated_count: 2069, total_count: 2084 }
    });

    const logs = [];
    const res = await runCleanup({
      pool,
      storeId: 1,
      dryRun: true,
      log: (m) => logs.push(m)
    });

    expect(res.dryRun).toBe(true);
    expect(res.deletedRealCount).toBe(0);
    expect(res.before).toEqual({ realCount: 15, simulatedCount: 2069, totalCount: 2084 });
    expect(res.after).toEqual({ realCount: 15, simulatedCount: 2069, totalCount: 2084 });
    expect(res.ready).toBe(true);

    const deleteCalls = pool.query.mock.calls.filter(([s]) => s.startsWith('DELETE'));
    expect(deleteCalls).toHaveLength(0);
    expect(logs.join('\n')).toContain('[dry-run]');
  });

  it('deletes only real feedback while preserving simulated feedback and weights by default', async () => {
    const pool = buildMockPool({
      beforeCounts: { real_count: 12, simulated_count: 2069, total_count: 2081 },
      afterCounts: { real_count: 0, simulated_count: 2069, total_count: 2069 },
      deletedRows: 12
    });

    const res = await runCleanup({
      pool,
      storeId: 1,
      dryRun: false,
      resetWeights: false,
      log: () => {}
    });

    expect(res.deletedRealCount).toBe(12);
    expect(res.before.realCount).toBe(12);
    expect(res.after.realCount).toBe(0);
    expect(res.preservedSimulatedCount).toBe(2069);

    const deleteCall = pool.query.mock.calls.find(([s]) =>
      s.startsWith('DELETE FROM recommendation_feedback')
    );
    expect(deleteCall[0]).toContain("COALESCE(metadata->>'simulated', 'false') <> 'true'");
    expect(deleteCall[0]).not.toContain('::boolean');
    expect(deleteCall[1]).toEqual([1]);

    const weightCalls = pool.query.mock.calls.filter(([s]) => s.includes('ensemble_weights'));
    expect(weightCalls).toHaveLength(0);
  });

  it('resets baseline weights only when --reset-weights is enabled and flags trap pairs', async () => {
    const pool = buildMockPool({
      beforeCounts: { real_count: 0, simulated_count: 2069, total_count: 2069 },
      afterCounts: { real_count: 0, simulated_count: 2069, total_count: 2069 },
      deletedRows: 0,
      trapPairs: 5
    });

    const res = await runCleanup({
      pool,
      storeId: 1,
      dryRun: false,
      resetWeights: true,
      log: () => {}
    });

    expect(res.ready).toBe(false);
    expect(res.apriori.trapPairs).toBe(5);
    const weightCalls = pool.query.mock.calls.filter(([s]) => s.includes('ensemble_weights'));
    expect(weightCalls).toHaveLength(3);
  });

  it('parses CLI flags', () => {
    expect(parseArgs(['--dry-run', '--store-id', '1', '--reset-weights'])).toEqual({
      storeId: 1,
      dryRun: true,
      resetWeights: true
    });
    expect(() => parseArgs(['--store-id', '-1'])).toThrow(/store-id/i);
  });
});
