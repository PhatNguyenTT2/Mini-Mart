/**
 * AIClient — Node.js Client with Per-Endpoint Circuit Breakers
 *
 * Communicates with Python FastAPI AI Inference Service.
 * Keeps independent circuit breakers for /recommend and /related so
 * errors on one endpoint never shut down the other, and ignores 4xx inputs.
 */
const logger = require('../../../../shared/common/logger');

const MAX_CANDIDATES = 5000;
const MAX_CONTEXT_IDS = 100;
const MAX_RELATED_K = 50;

class AIClient {
  constructor(baseUrl = process.env.AI_SERVICE_URL || 'http://localhost:8000', options = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    const envTimeout = Number(process.env.AI_TIMEOUT_MS);
    this.timeoutMs = options.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 300);
    this.failureThreshold = options.failureThreshold ?? 3;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 30000;

    this.breakers = {
      recommend: { state: 'CLOSED', failureCount: 0, nextAttemptTime: 0 },
      related: { state: 'CLOSED', failureCount: 0, nextAttemptTime: 0 },
      insights: { state: 'CLOSED', failureCount: 0, nextAttemptTime: 0 }
    };
    const envInsightsTimeout = Number(process.env.INSIGHTS_TIMEOUT_MS);
    this.insightsTimeoutMs = options.insightsTimeoutMs
      ?? (Number.isFinite(envInsightsTimeout) && envInsightsTimeout > 0 ? envInsightsTimeout : 5000);
    this.manuallyDisabled = false;
  }

  get state() {
    return this.breakers.recommend.state;
  }

  set state(value) {
    this.breakers.recommend.state = value;
  }

  get failureCount() {
    return this.breakers.recommend.failureCount;
  }

  set failureCount(value) {
    this.breakers.recommend.failureCount = value;
  }

  get nextAttemptTime() {
    return this.breakers.recommend.nextAttemptTime;
  }

  set nextAttemptTime(value) {
    this.breakers.recommend.nextAttemptTime = value;
  }

  _getBreaker(endpoint = 'recommend') {
    if (!this.breakers[endpoint]) {
      this.breakers[endpoint] = { state: 'CLOSED', failureCount: 0, nextAttemptTime: 0 };
    }
    return this.breakers[endpoint];
  }

  disable() {
    this.manuallyDisabled = true;
    logger.info('AIClient manually DISABLED by admin toggle');
  }

  enable() {
    this.manuallyDisabled = false;
    logger.info('AIClient manually ENABLED by admin toggle');
  }

  isDisabled() {
    return this.manuallyDisabled;
  }

  _canAttempt(endpoint) {
    const breaker = this._getBreaker(endpoint);
    if (breaker.state === 'OPEN') {
      if (Date.now() >= breaker.nextAttemptTime) {
        breaker.state = 'HALF_OPEN';
        logger.info({ endpoint }, 'AIClient Circuit Breaker entering HALF_OPEN probe state');
      } else {
        logger.debug({ endpoint }, 'AIClient Circuit Breaker is OPEN — skipping AI Service');
        return false;
      }
    }
    return true;
  }

  _recordSuccess(endpoint, inferenceMs) {
    const breaker = this._getBreaker(endpoint);
    if (breaker.state !== 'CLOSED') {
      logger.info({ endpoint, inferenceMs }, 'AIClient Circuit Breaker restored to CLOSED state');
    }
    breaker.state = 'CLOSED';
    breaker.failureCount = 0;
  }

  async scoreProducts(params) {
    if (!params?.candidateProductIds || params.candidateProductIds.length === 0) {
      return [];
    }
    const detailed = await this.scoreProductsDetailed(params);
    return detailed ? detailed.rankings : null;
  }

  async scoreProductsDetailed({
    storeId,
    userId = null,
    personaCluster = null,
    candidateProductIds = [],
    contextProductId = null,
    contextProductIds = [],
    explain = false,
    excludeHistory = false,
    timeoutMs = null
  }) {
    if (!candidateProductIds || candidateProductIds.length === 0) {
      return {
        rankings: [],
        historySource: 'none',
        inferenceMs: 0,
        totalMs: 0,
        modelVersion: null,
        bundleId: null,
        ruleWeightLambda: null,
        fallbackItems: []
      };
    }

    if (this.manuallyDisabled) {
      logger.debug('AIClient is manually DISABLED — skipping AI Service (using Fallback)');
      return null;
    }

    let normalizedStoreId;
    let normalizedCandidates;
    let normalizedUserId;
    let normalizedPersona;
    let normalizedContext;
    let normalizedContextIds;

    try {
      normalizedStoreId = Number(storeId);
      normalizedCandidates = candidateProductIds.map(Number);
      if (!Number.isInteger(normalizedStoreId) || normalizedStoreId <= 0) {
        throw new TypeError('storeId must be a positive integer');
      }
      if (
        normalizedCandidates.length > MAX_CANDIDATES
        || normalizedCandidates.some(value => !Number.isInteger(value) || value <= 0)
        || new Set(normalizedCandidates).size !== normalizedCandidates.length
      ) {
        throw new TypeError(`candidateProductIds must contain 1-${MAX_CANDIDATES} unique positive integers`);
      }
      normalizedUserId = userId == null ? null : Number(userId);
      normalizedPersona = personaCluster == null ? null : Number(personaCluster);
      normalizedContext = contextProductId == null ? null : Number(contextProductId);
      if (normalizedUserId !== null && (!Number.isInteger(normalizedUserId) || normalizedUserId <= 0)) {
        throw new TypeError('userId must be null or a positive integer');
      }
      if (normalizedPersona !== null && (
        !Number.isInteger(normalizedPersona) || normalizedPersona < 0 || normalizedPersona > 7
      )) {
        throw new TypeError('personaCluster must be null or an integer from 0 to 7');
      }
      if (normalizedContext !== null && (!Number.isInteger(normalizedContext) || normalizedContext <= 0)) {
        throw new TypeError('contextProductId must be null or a positive integer');
      }
      const rawContexts = Array.isArray(contextProductIds) ? contextProductIds : [];
      normalizedContextIds = [...new Set(rawContexts.map(Number))];
      if (
        normalizedContextIds.length > MAX_CONTEXT_IDS
        || normalizedContextIds.some(value => !Number.isInteger(value) || value <= 0)
      ) {
        throw new TypeError(`contextProductIds must contain at most ${MAX_CONTEXT_IDS} positive integers`);
      }
    } catch (validationErr) {
      logger.warn({ err: validationErr.message }, 'AIClient invalid /recommend input — using Fallback');
      return null;
    }

    if (!this._canAttempt('recommend')) {
      return null;
    }

    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : this.timeoutMs;
    const callStartedAt = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    try {
      const payload = {
        store_id: normalizedStoreId,
        user_id: normalizedUserId,
        persona_cluster: normalizedPersona,
        candidate_product_ids: normalizedCandidates,
        context_product_id: normalizedContext
      };
      if (normalizedContextIds.length > 0) {
        payload.context_product_ids = normalizedContextIds;
      }
      if (explain === true) {
        payload.explain = true;
      }
      if (excludeHistory === true) {
        payload.exclude_history = true;
      }

      const response = await fetch(`${this.baseUrl}/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok) {
        const httpErr = new Error(`HTTP ${response.status} ${response.statusText}`);
        httpErr.status = response.status;
        if (response.status >= 400 && response.status < 500) {
          logger.warn({ err: httpErr.message, status: response.status, endpoint: '/recommend' }, 'AIClient 4xx ignored by circuit breaker');
          return null;
        }
        throw httpErr;
      }

      const data = await response.json();
      const rankings = data?.rankings;
      const validLength = Array.isArray(rankings) && (
        excludeHistory === true
          ? rankings.length <= normalizedCandidates.length
          : rankings.length === normalizedCandidates.length
      );
      if (!validLength) {
        throw new Error('AI response does not contain every requested candidate');
      }
      const expected = new Set(normalizedCandidates);
      const returned = new Set();
      const returnedRanks = new Set();
      for (const ranking of rankings) {
        const productId = Number(ranking?.product_id);
        const score = ranking?.ai_score;
        const rank = Number(ranking?.rank);
        if (
          !expected.has(productId) || returned.has(productId)
          || typeof score !== 'number' || !Number.isFinite(score)
          || !Number.isInteger(rank) || rank < 1 || rank > rankings.length
          || returnedRanks.has(rank)
        ) {
          throw new Error('AI response contains unknown, duplicate, or non-finite ranking data');
        }
        returned.add(productId);
        returnedRanks.add(rank);
      }

      this._recordSuccess('recommend', data.inference_ms);
      const totalMs = Date.now() - callStartedAt;
      logger.info({
        endpoint: '/recommend',
        candidateCount: normalizedCandidates.length,
        inferenceMs: data.inference_ms ?? null,
        totalMs,
        historySource: data.history_source ?? 'none'
      }, 'AIClient /recommend completed');

      return {
        rankings,
        historySource: data.history_source ?? 'none',
        inferenceMs: data.inference_ms ?? null,
        totalMs,
        modelVersion: data.model_version ?? null,
        bundleId: data.bundle_id ?? null,
        ruleWeightLambda: data.rule_weight_lambda ?? null,
        fallbackItems: Array.isArray(data.fallback_items) ? data.fallback_items : []
      };
    } catch (err) {
      this._handleFailure(err, 'recommend');
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async getRelated({
    storeId,
    productId,
    k = 10,
    candidateProductIds = null,
    timeoutMs = null
  }) {
    if (this.manuallyDisabled) {
      logger.debug('AIClient is manually DISABLED — skipping /related');
      return null;
    }

    let normalizedStoreId;
    let normalizedProductId;
    let normalizedK;
    let normalizedCandidates = null;

    try {
      normalizedStoreId = Number(storeId);
      normalizedProductId = Number(productId);
      normalizedK = Number(k);
      if (!Number.isInteger(normalizedStoreId) || normalizedStoreId <= 0) {
        throw new TypeError('storeId must be a positive integer');
      }
      if (!Number.isInteger(normalizedProductId) || normalizedProductId <= 0) {
        throw new TypeError('productId must be a positive integer');
      }
      if (!Number.isInteger(normalizedK) || normalizedK < 1 || normalizedK > MAX_RELATED_K) {
        throw new TypeError(`k must be an integer between 1 and ${MAX_RELATED_K}`);
      }
      if (candidateProductIds !== null && candidateProductIds !== undefined) {
        if (!Array.isArray(candidateProductIds)) {
          throw new TypeError('candidateProductIds must be an array');
        }
        normalizedCandidates = [...new Set(candidateProductIds.map(Number))];
        if (
          normalizedCandidates.length > MAX_CANDIDATES
          || normalizedCandidates.some(value => !Number.isInteger(value) || value <= 0)
        ) {
          throw new TypeError(`candidateProductIds must contain 0-${MAX_CANDIDATES} positive integers`);
        }
      }
    } catch (validationErr) {
      logger.warn({ err: validationErr.message }, 'AIClient invalid /related input — skipping AI Service');
      return null;
    }

    if (!this._canAttempt('related')) {
      return null;
    }

    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : this.timeoutMs;
    const callStartedAt = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    try {
      const payload = {
        store_id: normalizedStoreId,
        product_id: normalizedProductId,
        k: normalizedK
      };
      if (normalizedCandidates !== null) {
        payload.candidate_product_ids = normalizedCandidates;
      }

      const response = await fetch(`${this.baseUrl}/related`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok) {
        const httpErr = new Error(`HTTP ${response.status} ${response.statusText}`);
        httpErr.status = response.status;
        if (response.status >= 400 && response.status < 500) {
          logger.warn({ err: httpErr.message, status: response.status, endpoint: '/related' }, 'AIClient 4xx ignored by circuit breaker');
          return null;
        }
        throw httpErr;
      }

      const data = await response.json();
      if (!Array.isArray(data?.bought_together) || !Array.isArray(data?.similar)) {
        throw new Error('AI /related response missing bought_together or similar arrays');
      }

      this._recordSuccess('related', data.inference_ms);
      const totalMs = Date.now() - callStartedAt;
      logger.info({
        endpoint: '/related',
        productId: normalizedProductId,
        candidateCount: normalizedCandidates?.length ?? null,
        inferenceMs: data.inference_ms ?? null,
        totalMs
      }, 'AIClient /related completed');

      return {
        boughtTogether: data.bought_together,
        similar: data.similar,
        inCatalog: Boolean(data.in_catalog),
        bundleId: data.bundle_id ?? null,
        inferenceMs: data.inference_ms ?? null,
        totalMs
      };
    } catch (err) {
      this._handleFailure(err, 'related');
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  _handleFailure(err, endpoint = 'recommend') {
    if (err?.status >= 400 && err?.status < 500) {
      logger.warn({ err: err.message, status: err.status, endpoint }, 'AIClient 4xx ignored');
      return;
    }

    const breaker = this._getBreaker(endpoint);
    breaker.failureCount++;
    const isTimeout = err.name === 'AbortError';
    logger.warn({
      endpoint,
      err: err.message,
      isTimeout,
      failureCount: breaker.failureCount,
      threshold: this.failureThreshold,
      circuitState: breaker.state
    }, 'AIClient call failed');

    if (breaker.state === 'HALF_OPEN' || breaker.failureCount >= this.failureThreshold) {
      breaker.state = 'OPEN';
      breaker.nextAttemptTime = Date.now() + this.resetTimeoutMs;
      logger.error({
        endpoint,
        nextAttemptMs: this.resetTimeoutMs,
        reason: err.message
      }, '🚨 AIClient Circuit Breaker TRIPPED to OPEN state!');
    }
  }

  async isHealthy() {
    try {
      const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async getModelCard(timeoutMs = 2000) {
    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : 2000;
    try {
      const res = await fetch(`${this.baseUrl}/model-card`, {
        signal: AbortSignal.timeout(effectiveTimeoutMs)
      });
      if (!res.ok) return null;
      return await res.json();
    } catch (err) {
      logger.warn({ err: err.message }, 'AIClient /model-card request failed');
      return null;
    }
  }

  async getInsightsForecast(storeId = 1, maxWeeks = 26, timeoutMs = null) {
    const qs = new URLSearchParams({
      store_id: String(storeId || 1),
      max_weeks: String(maxWeeks || 26)
    });
    return this._getInsights(`/insights/forecast?${qs.toString()}`, timeoutMs);
  }

  async getInsightsTrends(storeId = 1, maxWeeks = 26, timeoutMs = null) {
    const qs = new URLSearchParams({
      store_id: String(storeId || 1),
      max_weeks: String(maxWeeks || 26)
    });
    return this._getInsights(`/insights/trends?${qs.toString()}`, timeoutMs);
  }

  async getInsightsReorderInputs(storeId = 1, maxWeeks = 26, timeoutMs = null) {
    const qs = new URLSearchParams({
      store_id: String(storeId || 1),
      max_weeks: String(maxWeeks || 26)
    });
    return this._getInsights(`/insights/reorder-inputs?${qs.toString()}`, timeoutMs);
  }

  async getInsightsCombos(storeId = 1, { minCoCount = 5, limit = 200, maxWeeks = 26 } = {}, timeoutMs = null) {
    const qs = new URLSearchParams({
      store_id: String(storeId || 1),
      max_weeks: String(maxWeeks || 26),
      min_co_count: String(minCoCount || 5),
      limit: String(limit || 200)
    });
    return this._getInsights(`/insights/combos?${qs.toString()}`, timeoutMs);
  }

  async _getInsights(path, timeoutMs = null) {
    if (this.manuallyDisabled || !this._canAttempt('insights')) {
      return null;
    }

    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : (this.insightsTimeoutMs || 5000);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    try {
      const startTime = Date.now();
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'GET',
        signal: controller.signal
      });
      if (!res.ok) {
        const err = new Error(`AI Service Insights returned HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      this._recordSuccess('insights', Date.now() - startTime);
      return data;
    } catch (err) {
      this._handleFailure(err, 'insights');
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  getState() {
    const formatBreaker = (b) => ({
      state: b.state,
      failureCount: b.failureCount,
      nextAttemptInMs: Math.max(0, b.nextAttemptTime - Date.now())
    });
    const recommendState = formatBreaker(this.breakers.recommend);
    return {
      ...recommendState,
      manuallyDisabled: this.manuallyDisabled,
      endpoints: {
        recommend: recommendState,
        related: formatBreaker(this.breakers.related),
        insights: formatBreaker(this.breakers.insights)
      }
    };
  }
}

module.exports = AIClient;
