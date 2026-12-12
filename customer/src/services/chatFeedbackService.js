import api from './api'

const VALID_SURFACES = new Set(['home', 'pdp', 'cart', 'substitute']);

const buildMetadata = (meta = {}, dwellTimeMs = null) => {
  const out = {};
  if (meta && typeof meta.surface === 'string' && VALID_SURFACES.has(meta.surface)) {
    out.surface = meta.surface;
  }
  if (meta && typeof meta.requestId === 'string' && meta.requestId.trim()) {
    out.requestId = meta.requestId.trim();
  }
  const pos = Number(meta?.position);
  if (Number.isInteger(pos) && pos > 0) {
    out.position = pos;
  }
  const dwellRaw = dwellTimeMs ?? meta?.dwellTimeMs;
  if (dwellRaw !== null && dwellRaw !== undefined) {
    const dwell = Math.round(Number(dwellRaw));
    if (Number.isInteger(dwell) && dwell >= 0) {
      out.dwellTimeMs = dwell;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

/**
 * Chatbot Feedback Service — Fire-and-forget tracking
 * Tracks recommendation funnel: clicked → added_to_cart
 * Purchase tracking is handled by backend ORDER_SHIPPING / ORDER_COMPLETED subscriber
 * 
 * Endpoint: POST /chatbot/feedback (matches Phase 4 feedback.routes.js)
 */
const chatFeedbackService = {
  /**
   * Track product click from chatbot recommendation
   * @param {number} productId
   * @param {number} storeId
   * @param {string} source - recommendation source (CF, apriori, content, etc.)
   * @param {object} [meta] - optional { surface, requestId, position }
   */
  trackClick: (productId, storeId, source, meta = {}) => {
    const metadata = buildMetadata(meta);
    api.post('/chatbot/feedback', {
      productId,
      storeId,
      source,
      action: 'clicked',
      ...(metadata ? { metadata } : {})
    }).catch(() => {}) // Fire-and-forget
  },

  /**
   * Track add-to-cart from chatbot recommendation
   * @param {number} productId
   * @param {number} storeId
   * @param {string} source
   * @param {object} [meta] - optional { surface, requestId, position }
   */
  trackAddToCart: (productId, storeId, source, meta = {}) => {
    const metadata = buildMetadata(meta);
    api.post('/chatbot/feedback', {
      productId,
      storeId,
      source,
      action: 'added_to_cart',
      ...(metadata ? { metadata } : {})
    }).catch(() => {})
  },

  /**
   * Track hover dwell (>=1.5s) on recommended product
   * @param {number} productId
   * @param {number} storeId
   * @param {string} source - recommendation source
   * @param {number} dwellTimeMs - actual dwell duration in ms
   * @param {object} [meta] - optional { surface, requestId, position }
   */
  trackHover: (productId, storeId, source, dwellTimeMs, meta = {}) => {
    const metadata = buildMetadata(meta, dwellTimeMs);
    const dwell = metadata?.dwellTimeMs;
    api.post('/chatbot/feedback', {
      productId,
      storeId,
      source,
      action: 'hovered',
      ...(dwell !== undefined ? { dwellTimeMs: dwell } : {}),
      ...(metadata ? { metadata } : {})
    }).catch(() => {})
  }
}

export default chatFeedbackService
