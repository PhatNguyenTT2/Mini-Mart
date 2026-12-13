jest.mock('../../../../shared/common/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const logger = require('../../../../shared/common/logger');
const AIClient = require('../../src/services/ai.client');

const response = (rankings, overrides = {}) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => ({ rankings, inference_ms: 0.2, ...overrides })
});

describe('AIClient production contract', () => {
  beforeEach(() => {
    global.fetch = jest.fn();
    jest.useRealTimers();
  });

  it('propagates store and preserves nullable user, persona and context', async () => {
    global.fetch.mockResolvedValue(response([
      { product_id: 11, rank: 1, ai_score: 2.5 },
      { product_id: 12, rank: 2, ai_score: 1.5 }
    ]));
    const client = new AIClient('http://ai:8000');

    await client.scoreProducts({
      storeId: 7,
      userId: null,
      personaCluster: null,
      candidateProductIds: [11, 12],
      contextProductId: null
    });

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body).toEqual({
      store_id: 7,
      user_id: null,
      persona_cluster: null,
      candidate_product_ids: [11, 12],
      context_product_id: null
    });
  });

  it.each([
    [[{ product_id: 11, rank: 1, ai_score: Number.NaN }]],
    [[{ product_id: 11, rank: 1, ai_score: 1 }, { product_id: 11, rank: 2, ai_score: 0 }]],
    [[{ product_id: 11, rank: 1, ai_score: 1 }]]
  ])('falls back when rankings are malformed or incomplete', async rankings => {
    global.fetch.mockResolvedValue(response(rankings));
    const client = new AIClient('http://ai:8000', { failureThreshold: 1 });
    const candidates = rankings.length === 1 && Number.isFinite(rankings[0].ai_score)
      ? [11, 12]
      : [11];

    await expect(client.scoreProducts({
      storeId: 1,
      userId: 2,
      personaCluster: 3,
      candidateProductIds: candidates,
      contextProductId: 11
    })).resolves.toBeNull();
    expect(client.getState().state).toBe('OPEN');
  });

  it('opens on timeout, probes HALF_OPEN, then recovers CLOSED', async () => {
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    global.fetch.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'AbortError' }));
    const client = new AIClient('http://ai:8000', {
      failureThreshold: 1,
      resetTimeoutMs: 50
    });
    const request = {
      storeId: 1,
      userId: 2,
      personaCluster: 3,
      candidateProductIds: [11],
      contextProductId: null
    };

    await expect(client.scoreProducts(request)).resolves.toBeNull();
    expect(client.getState().state).toBe('OPEN');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await expect(client.scoreProducts(request)).resolves.toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);

    now += 51;
    global.fetch.mockResolvedValueOnce(response([{ product_id: 11, rank: 1, ai_score: 1 }]));
    await expect(client.scoreProducts(request)).resolves.toHaveLength(1);
    expect(client.getState().state).toBe('CLOSED');
    Date.now.mockRestore();
  });

  it('accepts up to 5000 unique candidate IDs', async () => {
    const candidates = Array.from({ length: 5000 }, (_, idx) => idx + 1);
    const rankings = candidates.map((pid, idx) => ({
      product_id: pid,
      rank: idx + 1,
      ai_score: 5000 - idx
    }));
    global.fetch.mockResolvedValueOnce(response(rankings));
    const client = new AIClient('http://ai:8000');

    const result = await client.scoreProducts({
      storeId: 1,
      userId: 51,
      candidateProductIds: candidates
    });

    expect(result).toHaveLength(5000);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.candidate_product_ids).toHaveLength(5000);
    expect(client.getState().state).toBe('CLOSED');
  });

  it('rejects >5000 candidates without calling fetch or tripping the circuit breaker', async () => {
    const candidates = Array.from({ length: 5001 }, (_, idx) => idx + 1);
    const client = new AIClient('http://ai:8000', { failureThreshold: 1 });

    await expect(client.scoreProducts({
      storeId: 1,
      userId: 51,
      candidateProductIds: candidates
    })).resolves.toBeNull();

    expect(global.fetch).not.toHaveBeenCalled();
    expect(client.getState().state).toBe('CLOSED');
    expect(client.getState().failureCount).toBe(0);
  });

  it('reads AI_TIMEOUT_MS from env and supports per-call timeoutMs without mutating default', async () => {
    const prevEnv = process.env.AI_TIMEOUT_MS;
    process.env.AI_TIMEOUT_MS = '450';
    try {
      const timeoutSpy = jest.spyOn(global, 'setTimeout');
      global.fetch.mockResolvedValueOnce(response(
        [{ product_id: 11, rank: 1, ai_score: 2.1 }],
        { inference_ms: 4.5, history_source: 'order_db' }
      ));

      const client = new AIClient('http://ai:8000');
      expect(client.timeoutMs).toBe(450);

      const detailed = await client.scoreProductsDetailed({
        storeId: 1,
        userId: 601,
        candidateProductIds: [11],
        timeoutMs: 800
      });

      expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 800);
      expect(client.timeoutMs).toBe(450);
      expect(detailed.inferenceMs).toBe(4.5);
      expect(typeof detailed.totalMs).toBe('number');
      expect(detailed.historySource).toBe('order_db');
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: '/recommend',
          candidateCount: 1,
          inferenceMs: 4.5,
          totalMs: expect.any(Number),
          historySource: 'order_db'
        }),
        'AIClient /recommend completed'
      );
      timeoutSpy.mockRestore();
    } finally {
      if (prevEnv === undefined) {
        delete process.env.AI_TIMEOUT_MS;
      } else {
        process.env.AI_TIMEOUT_MS = prevEnv;
      }
    }
  });

  it('forwards context_product_ids and explain=true when requested and returns ruleWeightLambda', async () => {
    global.fetch.mockResolvedValueOnce(response(
      [{
        product_id: 11,
        rank: 1,
        ai_score: 2.5,
        deep_z: 0.4,
        rule_z: 1.5,
        because_product_id: 99,
        because_kind: 'context'
      }],
      { rule_weight_lambda: 0.5, history_source: 'order_db', inference_ms: 3.1 }
    ));

    const client = new AIClient('http://ai:8000');
    const detailed = await client.scoreProductsDetailed({
      storeId: 1,
      userId: 601,
      candidateProductIds: [11],
      contextProductIds: [99],
      explain: true
    });

    const sentBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(sentBody.context_product_ids).toEqual([99]);
    expect(sentBody.explain).toBe(true);
    expect(detailed.ruleWeightLambda).toBe(0.5);
    expect(detailed.rankings[0].because_product_id).toBe(99);
    expect(detailed.rankings[0].because_kind).toBe('context');
  });

  it('isolates /related circuit breaker from /recommend and ignores 4xx errors', async () => {
    const client = new AIClient('http://ai:8000', { failureThreshold: 2 });

    // Two 422 responses must NOT open /related or /recommend breakers
    global.fetch
      .mockResolvedValueOnce({ ok: false, status: 422, statusText: 'Unprocessable Entity' })
      .mockResolvedValueOnce({ ok: false, status: 400, statusText: 'Bad Request' });

    await expect(client.getRelated({ storeId: 1, productId: 101, k: 5 })).resolves.toBeNull();
    await expect(client.getRelated({ storeId: 1, productId: 102, k: 5 })).resolves.toBeNull();
    expect(client.getState().endpoints.related.state).toBe('CLOSED');
    expect(client.getState().endpoints.related.failureCount).toBe(0);

    // Two 500 errors open ONLY the /related breaker; /recommend stays CLOSED
    global.fetch
      .mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Internal Server Error' })
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Service Unavailable' })
      .mockResolvedValueOnce(response([{ product_id: 11, rank: 1, ai_score: 1.0 }]));

    await expect(client.getRelated({ storeId: 1, productId: 101, k: 5 })).resolves.toBeNull();
    await expect(client.getRelated({ storeId: 1, productId: 101, k: 5 })).resolves.toBeNull();

    expect(client.getState().endpoints.related.state).toBe('OPEN');
    expect(client.getState().endpoints.recommend.state).toBe('CLOSED');
    expect(client.getState().state).toBe('CLOSED');

    await expect(client.scoreProducts({
      storeId: 1,
      userId: 601,
      candidateProductIds: [11]
    })).resolves.toHaveLength(1);
  });

  it('fetches GET /model-card and returns null on error without tripping /recommend breaker', async () => {
    const client = new AIClient('http://ai:8000', { failureThreshold: 1 });
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ bundle_id: 'abc123', rule_weight_lambda: 0.5, offline_metrics: null })
    });

    const card = await client.getModelCard();
    expect(card).toEqual({ bundle_id: 'abc123', rule_weight_lambda: 0.5, offline_metrics: null });
    expect(global.fetch).toHaveBeenCalledWith(
      'http://ai:8000/model-card',
      expect.objectContaining({ signal: expect.any(Object) })
    );

    global.fetch.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(client.getModelCard()).resolves.toBeNull();
    expect(client.getState().endpoints.recommend.state).toBe('CLOSED');
    expect(client.getState().endpoints.related.state).toBe('CLOSED');
  });

  it('isolates /insights/* circuit breaker from /recommend and /related', async () => {
    const client = new AIClient('http://ai:8000', { failureThreshold: 2 });
    global.fetch
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce(response([{ product_id: 11, rank: 1, ai_score: 1.0 }]));

    await expect(client.getInsightsTrends(1)).resolves.toBeNull();
    await expect(client.getInsightsReorderInputs(1)).resolves.toBeNull();

    expect(client.getState().endpoints.insights.state).toBe('OPEN');
    expect(client.getState().endpoints.recommend.state).toBe('CLOSED');
    expect(client.getState().endpoints.related.state).toBe('CLOSED');

    await expect(client.scoreProducts({
      storeId: 1,
      userId: 601,
      candidateProductIds: [11]
    })).resolves.toHaveLength(1);
  });

  it('forwards exclude_history and accepts fewer rankings when excludeHistory is true (E2)', async () => {
    global.fetch.mockResolvedValueOnce(response(
      [{ product_id: 22, rank: 1, ai_score: 1.8, deep_z: 1.0, rule_z: 0.0 }],
      { history_source: 'order_db', inference_ms: 2.0, rule_weight_lambda: 0.5 }
    ));

    const client = new AIClient('http://ai:8000', { failureThreshold: 2 });
    const detailed = await client.scoreProductsDetailed({
      storeId: 1,
      userId: 700,
      candidateProductIds: [11, 22],
      explain: true,
      excludeHistory: true
    });

    const sentBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(sentBody.exclude_history).toBe(true);
    expect(detailed.rankings).toHaveLength(1);
    expect(detailed.rankings[0].product_id).toBe(22);
    expect(client.getState().endpoints.recommend.failureCount).toBe(0);
  });
});
