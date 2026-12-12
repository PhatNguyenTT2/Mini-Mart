const express = require('express');
const router = express.Router();
const logger = require('../../../../shared/common/logger');

/**
 * Feedback routes — Phase 3 Feedback Loop
 * Records user interactions with recommended products.
 *
 * @param {object} hybridService - HybridRecommendationService instance
 */
module.exports = function feedbackRoutes(hybridService) {
    /**
     * POST /api/chatbot/recommendations { storeId, candidateIds, limit }
     * Ranks the caller's candidates (e.g. in-stock products) for the home page.
     * A customer JWT personalizes the ranking; without one the ranking is cold-start.
     */
    router.post('/recommendations', async (req, res, next) => {
        try {
            const storeId = Number(req.body?.storeId);
            const limit = Math.min(Math.max(Number(req.body?.limit) || 10, 1), 50);
            const candidateIds = [...new Set((req.body?.candidateIds || []).map(Number))]
                .filter(id => Number.isInteger(id) && id > 0)
                .slice(0, 5000);
            if (!Number.isInteger(storeId) || storeId <= 0 || candidateIds.length === 0) {
                return res.status(400).json({
                    success: false,
                    error: { message: 'storeId and a non-empty candidateIds array are required' }
                });
            }

            let userId = null;
            const authHeader = req.headers.authorization;
            if (authHeader?.startsWith('Bearer ')) {
                try {
                    const jwt = require('jsonwebtoken');
                    const decoded = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET || 'dev-secret');
                    userId = decoded.customerId || null;
                } catch (err) {
                    // Invalid or expired token: rank as an anonymous visitor
                }
            }

            const ranked = await hybridService.score(
                candidateIds.map(id => ({ product_id: id })), userId, storeId, 'retail',
                { isGeneralRecQuery: true }
            );
            const items = ranked.slice(0, limit).map(r => ({
                productId: Number(r.product_id),
                score: Number(r.final_score),
                source: r.topSource || 'content'
            }));
            res.json({ success: true, data: { items, personalized: userId !== null } });
        } catch (err) {
            next(err);
        }
    });

    router.post('/feedback', async (req, res, next) => {
        try {
            let { userId, productId, storeId, source, action, sessionId, sequenceOrder, score } = req.body;

            // Extract userId from JWT if not provided in body
            if (!userId) {
                const authHeader = req.headers.authorization;
                if (authHeader?.startsWith('Bearer ')) {
                    try {
                        const jwt = require('jsonwebtoken');
                        const decoded = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET || 'dev-secret');
                        userId = decoded.customerId || decoded.id || null;
                    } catch (err) {
                        // Token invalid/expired — proceed with null userId
                    }
                }
            }

            if (!productId || !storeId || !source || !action) {
                return res.status(400).json({
                    success: false,
                    error: { message: 'Missing required fields: productId, storeId, source, action' }
                });
            }

            const validSources = ['content', 'cf', 'apriori', 'session', 'organic', 'hybrid_ai', 'two_tower_onnx'];
            const validActions = ['recommended', 'hovered', 'clicked', 'added_to_cart', 'purchased'];

            if (!validSources.includes(source)) {
                return res.status(400).json({
                    success: false,
                    error: { message: `Invalid source. Must be one of: ${validSources.join(', ')}` }
                });
            }
            if (!validActions.includes(action)) {
                return res.status(400).json({
                    success: false,
                    error: { message: `Invalid action. Must be one of: ${validActions.join(', ')}` }
                });
            }

            // Optional: hover dwell duration in ms (for future analysis)
            const dwellTimeMs = req.body.dwellTimeMs || null;

            await hybridService.recordFeedback(
                userId || null, productId, storeId, source, action,
                sessionId || null, score || null,
                dwellTimeMs ? { dwellTimeMs } : null,
                sequenceOrder ? parseInt(sequenceOrder) : 1
            );

            logger.info({ userId, productId, source, action }, 'Feedback recorded');
            res.status(201).json({ success: true });
        } catch (err) {
            next(err);
        }
    });

    return router;
};
