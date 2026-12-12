const express = require('express');
const logger = require('../../../../shared/common/logger');
const { verifyToken, requirePermission } = require('../../../../shared/auth-middleware');

const VALID_STATS_SURFACES = new Set(['all', 'home', 'pdp', 'cart', 'substitute', 'chat']);
const VALID_SIMULATED_MODES = new Set(['exclude', 'only', 'include']);
const VALID_STREAM_SOURCES = new Set(['hybrid_ai', 'content', 'cf', 'apriori', 'session', 'organic']);
const SIMULATED_SOURCES = new Set(['hybrid_ai', 'apriori', 'content', 'cf']);
const SIMULATED_ACTIONS = new Set(['recommended', 'clicked']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function buildSurfaceAndSimulatedClauses(surface, simulated, initialParams = []) {
    const params = [...initialParams];
    const clauses = [];

    if (surface === 'chat') {
        clauses.push(`COALESCE(metadata->>'surface', '') = ''`);
    } else if (surface !== 'all') {
        params.push(surface);
        clauses.push(`metadata->>'surface' = $${params.length}`);
    }

    if (simulated === 'exclude') {
        clauses.push(`COALESCE(metadata->>'simulated', 'false') <> 'true'`);
    } else if (simulated === 'only') {
        clauses.push(`metadata->>'simulated' = 'true'`);
    }

    return {
        sql: clauses.length > 0 ? ' AND ' + clauses.join(' AND ') : '',
        params
    };
}

/**
 * Stats/Monitoring routes — Phase 4 Observability
 *
 * Provides CTR (Click-Through Rate) and CVR (Conversion Rate) metrics
 * plus latency breakdown for bottleneck identification.
 *
 * @param {object} deps - { pool, hybridService, nightlyBatch, weightLearner }
 */
module.exports = function statsRoutes({ pool, hybridService, nightlyBatch, weightLearner }) {
    const router = express.Router();

    // EventSource cannot send headers, so the live stream may pass the JWT as ?token=
    router.use('/stats/feedback-stream/live', (req, res, next) => {
        if (!req.headers.authorization && typeof req.query.token === 'string') {
            req.headers.authorization = `Bearer ${req.query.token}`;
        }
        next();
    });
    router.use('/stats', verifyToken, requirePermission('view_reports'));
    router.use('/admin', verifyToken, requirePermission('manager_setting'));

    /**
     * GET /api/chatbot/stats/recommendations?storeId=1&days=30&surface=all&simulated=exclude
     * Aggregated recommendation performance metrics
     */
    router.get('/stats/recommendations', async (req, res, next) => {
        try {
            const storeId = parseInt(req.query.storeId) || 1;
            const days = parseInt(req.query.days) || 30;
            const rawSurface = typeof req.query.surface === 'string' ? req.query.surface : 'all';
            const surface = VALID_STATS_SURFACES.has(rawSurface) ? rawSurface : 'all';
            const rawSimulated = typeof req.query.simulated === 'string' ? req.query.simulated : 'exclude';
            const simulated = VALID_SIMULATED_MODES.has(rawSimulated) ? rawSimulated : 'exclude';

            const filterDays = buildSurfaceAndSimulatedClauses(surface, simulated, [storeId, days]);

            // Action counts (exclude cancelled purchases per S1)
            const { rows: actionStats } = await pool.query(`
                SELECT action, COUNT(*)::int AS count
                FROM recommendation_feedback
                WHERE store_id = $1 AND created_at > NOW() - INTERVAL '1 day' * $2
                  AND source != 'organic'
                  AND NOT (action = 'purchased' AND COALESCE(metadata->>'cancelled', 'false') = 'true')
                  ${filterDays.sql}
                GROUP BY action
            `, filterDays.params);

            const actionMap = {};
            for (const r of actionStats) {
                actionMap[r.action] = r.count;
            }

            const totalRecommended = actionMap.recommended || 0;
            const totalHovered = actionMap.hovered || 0;
            const totalClicked = actionMap.clicked || 0;
            const totalAddedToCart = actionMap.added_to_cart || 0;
            const totalPurchased = actionMap.purchased || 0;

            // Source breakdown (with optional sourceFilter)
            const sourceFilter = req.query.sourceFilter; // 'all', 'ai', or specific source
            const sourceFilterState = buildSurfaceAndSimulatedClauses(surface, simulated, [storeId, days]);
            let sourceWhere = `
                WHERE store_id = $1 AND created_at > NOW() - INTERVAL '1 day' * $2
                  ${sourceFilterState.sql}
            `;
            const sourceParams = [...sourceFilterState.params];
            if (sourceFilter === 'ai') {
                sourceWhere += ` AND source != 'organic'`;
            } else if (sourceFilter && sourceFilter !== 'all') {
                sourceParams.push(sourceFilter);
                sourceWhere += ` AND source = $${sourceParams.length}`;
            }

            const { rows: sourceStats } = await pool.query(`
                SELECT source,
                    COUNT(*) FILTER (WHERE action = 'recommended')::int AS recommended,
                    COUNT(*) FILTER (WHERE action = 'hovered')::int AS hovered,
                    COUNT(*) FILTER (WHERE action = 'clicked')::int AS clicked,
                    COUNT(*) FILTER (WHERE action = 'added_to_cart')::int AS added_to_cart,
                    COUNT(*) FILTER (
                        WHERE action = 'purchased'
                          AND COALESCE(metadata->>'cancelled', 'false') <> 'true'
                    )::int AS purchased
                FROM recommendation_feedback
                ${sourceWhere}
                GROUP BY source
            `, sourceParams);

            const sourceBreakdown = {};
            for (const r of sourceStats) {
                sourceBreakdown[r.source] = {
                    recommended: r.recommended,
                    hovered: r.hovered,
                    clicked: r.clicked,
                    added_to_cart: r.added_to_cart,
                    purchased: r.purchased,
                    hoverRate: r.recommended > 0 ? Math.round((r.hovered / r.recommended) * 10000) / 10000 : 0,
                    ctr: r.recommended > 0 ? Math.round((r.clicked / r.recommended) * 10000) / 10000 : 0,
                    addToCartRate: r.recommended > 0 ? Math.round((r.added_to_cart / r.recommended) * 10000) / 10000 : 0,
                    cvr: r.recommended > 0 ? Math.round((r.purchased / r.recommended) * 10000) / 10000 : 0
                };
            }

            // Surface x source breakdown (with null on zero denominator and non-cancelled revenue)
            const { rows: surfaceRows } = await pool.query(`
                SELECT
                    CASE WHEN COALESCE(metadata->>'surface', '') = '' THEN 'chat' ELSE metadata->>'surface' END AS surface,
                    source,
                    COUNT(*) FILTER (WHERE action = 'recommended')::int AS recommended,
                    COUNT(*) FILTER (WHERE action = 'clicked')::int AS clicked,
                    COUNT(*) FILTER (WHERE action = 'added_to_cart')::int AS added_to_cart,
                    COUNT(*) FILTER (
                        WHERE action = 'purchased'
                          AND COALESCE(metadata->>'cancelled', 'false') <> 'true'
                    )::int AS purchased,
                    COALESCE(
                        SUM((metadata->>'revenue')::numeric) FILTER (
                            WHERE action = 'purchased'
                              AND COALESCE(metadata->>'cancelled', 'false') <> 'true'
                              AND metadata->>'revenue' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                        ),
                        0
                    )::float8 AS revenue
                FROM recommendation_feedback
                WHERE store_id = $1 AND created_at > NOW() - INTERVAL '1 day' * $2
                  AND source != 'organic'
                  ${filterDays.sql}
                GROUP BY 1, source
                ORDER BY 1 ASC, source ASC
            `, filterDays.params);

            const bySurface = surfaceRows.map(r => ({
                surface: r.surface,
                source: r.source,
                recommended: r.recommended,
                clicked: r.clicked,
                addedToCart: r.added_to_cart,
                purchased: r.purchased,
                revenue: Number(r.revenue) || 0,
                ctr: r.recommended > 0 ? Math.round((r.clicked / r.recommended) * 10000) / 10000 : null,
                atcRate: r.clicked > 0 ? Math.round((r.added_to_cart / r.clicked) * 10000) / 10000 : null,
                cvr: r.clicked > 0 ? Math.round((r.purchased / r.clicked) * 10000) / 10000 : null
            }));

            // 7-day non-cancelled attributed revenue matching current filters
            const filter7d = buildSurfaceAndSimulatedClauses(surface, simulated, [storeId]);
            const { rows: revenueRows } = await pool.query(`
                SELECT COALESCE(
                    SUM((metadata->>'revenue')::numeric) FILTER (
                        WHERE action = 'purchased'
                          AND COALESCE(metadata->>'cancelled', 'false') <> 'true'
                          AND metadata->>'revenue' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                    ),
                    0
                )::float8 AS revenue_7d
                FROM recommendation_feedback
                WHERE store_id = $1
                  AND created_at > NOW() - INTERVAL '7 days'
                  AND source != 'organic'
                  ${filter7d.sql}
            `, filter7d.params);
            const revenue7d = Number(revenueRows?.[0]?.revenue_7d) || 0;

            // Current weights
            const weights = hybridService ? hybridService.getWeights() : null;

            // Nightly batch status
            const batchStatus = nightlyBatch ? nightlyBatch.getStatus() : null;

            res.json({
                success: true,
                data: {
                    period: { days, storeId, surface, simulated },
                    funnel: {
                        totalRecommended,
                        totalHovered,
                        totalClicked,
                        totalAddedToCart,
                        totalPurchased
                    },
                    rates: {
                        hoverRate: totalRecommended > 0
                            ? Math.round((totalHovered / totalRecommended) * 10000) / 10000 : 0,
                        clickThroughRate: totalRecommended > 0
                            ? Math.round((totalClicked / totalRecommended) * 10000) / 10000 : 0,
                        addToCartRate: totalRecommended > 0
                            ? Math.round((totalAddedToCart / totalRecommended) * 10000) / 10000 : 0,
                        conversionRate: totalRecommended > 0
                            ? Math.round((totalPurchased / totalRecommended) * 10000) / 10000 : 0
                    },
                    sourceBreakdown,
                    bySurface,
                    revenue7d,
                    currentWeights: weights,
                    lastBatchRun: batchStatus?.lastRunAt || null,
                    batchResult: batchStatus?.lastResult || null
                }
            });
        } catch (err) {
            next(err);
        }
    });

    /**
     * GET /api/chatbot/stats/model-card
     * Runtime metadata and optional offline benchmark metrics from ai-service (view_reports)
     */
    router.get('/stats/model-card', async (req, res, next) => {
        try {
            const aiClient = hybridService?.aiClient;
            if (!aiClient?.getModelCard) {
                return res.status(503).json({
                    success: false,
                    error: { message: 'AI model card service unavailable' }
                });
            }
            const card = await aiClient.getModelCard();
            if (!card) {
                return res.status(503).json({
                    success: false,
                    error: { message: 'AI model card unavailable' }
                });
            }
            return res.json({ success: true, data: card });
        } catch (err) {
            return next(err);
        }
    });

    /**
     * GET /api/chatbot/stats/latency?storeId=1
     * Pipeline latency metrics (from recent chat_message metadata)
     */
    router.get('/stats/latency', async (req, res, next) => {
        try {
            const storeId = parseInt(req.query.storeId) || 1;

            // Query recent metadata from chat messages (last 24h)
            const { rows } = await pool.query(`
                SELECT metadata
                FROM chat_message
                WHERE role = 'assistant'
                  AND metadata IS NOT NULL
                  AND metadata::text != 'null'
                  AND created_at > NOW() - INTERVAL '24 hours'
                ORDER BY created_at DESC
                LIMIT 100
            `);

            if (rows.length === 0) {
                return res.json({
                    success: true,
                    data: {
                        sampleSize: 0,
                        message: 'No recent chat messages with metadata found'
                    }
                });
            }

            const latencies = { total: [], hybrid: [], generation: [], embedding: [] };

            for (const row of rows) {
                const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
                if (!meta?.totalLatencyMs) continue;

                latencies.total.push(meta.totalLatencyMs);
                if (meta.steps?.hybrid?.latencyMs) latencies.hybrid.push(meta.steps.hybrid.latencyMs);
                if (meta.steps?.generation?.latencyMs) latencies.generation.push(meta.steps.generation.latencyMs);
                if (meta.steps?.embedding?.latencyMs) latencies.embedding.push(meta.steps.embedding.latencyMs);
            }

            const calc = (arr) => {
                if (arr.length === 0) return { avg: 0, p95: 0, min: 0, max: 0 };
                const sorted = [...arr].sort((a, b) => a - b);
                return {
                    avg: Math.round(sorted.reduce((s, v) => s + v, 0) / sorted.length),
                    p95: sorted[Math.floor(sorted.length * 0.95)] || sorted[sorted.length - 1],
                    min: sorted[0],
                    max: sorted[sorted.length - 1]
                };
            };

            res.json({
                success: true,
                data: {
                    sampleSize: latencies.total.length,
                    period: 'last 24 hours',
                    total: calc(latencies.total),
                    hybrid: calc(latencies.hybrid),
                    generation: calc(latencies.generation),
                    embedding: calc(latencies.embedding)
                }
            });
        } catch (err) {
            next(err);
        }
    });

    // ── Phase 5: Feedback Stream ──

    /**
     * GET /api/chatbot/stats/feedback-stream/live
     * SSE endpoint that pushes new feedback events in real-time
     */
    router.get('/stats/feedback-stream/live', (req, res) => {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });

        // Heartbeat connection established
        res.write(':\n\n');

        const onFeedback = async (data) => {
            try {
                // Fetch product name from knowledge base using pool
                const { rows } = await pool.query(
                    'SELECT content FROM product_knowledge_base WHERE product_id = $1 AND store_id = $2 LIMIT 1',
                    [data.productId, data.storeId]
                );
                let productName = `Product #${data.productId}`;
                if (rows.length > 0 && rows[0].content) {
                    const match = rows[0].content.match(/Sản phẩm "([^"]+)"/);
                    if (match) productName = match[1];
                }

                const meta = data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
                const parsedPos = Number(meta.position);
                const enrichedData = {
                    id: data.id,
                    userId: data.userId ? parseInt(data.userId) : null,
                    productId: parseInt(data.productId),
                    storeId: parseInt(data.storeId),
                    source: data.source,
                    action: data.action,
                    sessionId: data.sessionId,
                    score: data.score != null ? parseFloat(data.score) : null,
                    surface: typeof meta.surface === 'string' && meta.surface ? meta.surface : null,
                    position: Number.isInteger(parsedPos) && parsedPos > 0 ? parsedPos : null,
                    simulated: String(meta.simulated) === 'true',
                    revenue: meta.revenue != null && Number.isFinite(Number(meta.revenue)) ? Number(meta.revenue) : null,
                    cancelled: String(meta.cancelled) === 'true',
                    createdAt: data.createdAt,
                    productName
                };

                res.write(`data: ${JSON.stringify(enrichedData)}\n\n`);
            } catch (err) {
                logger.warn({ err }, 'SSE: Failed to format or send feedback event');
            }
        };

        hybridService.on('feedback', onFeedback);

        const heartbeat = setInterval(() => {
            res.write(':\n\n');
        }, 15000);

        req.on('close', () => {
            hybridService.off('feedback', onFeedback);
            clearInterval(heartbeat);
        });
    });

    /**
     * GET /api/chatbot/stats/feedback-stream?storeId=1&limit=50&source=content&recency=1h&simulated=exclude
     * Recent recommendation interactions for live dashboard (filtered by source, recency, and simulated)
     */
    router.get('/stats/feedback-stream', async (req, res, next) => {
        try {
            const storeId = parseInt(req.query.storeId) || 1;
            const limit = Math.min(parseInt(req.query.limit) || 50, 100);
            const source = req.query.source;
            const recency = req.query.recency;
            const rawSimulated = typeof req.query.simulated === 'string' ? req.query.simulated : 'exclude';
            const simulated = VALID_SIMULATED_MODES.has(rawSimulated) ? rawSimulated : 'exclude';

            const RECENCY_MAP = {
                '30m': '30 minutes',
                '1h': '1 hour',
                '6h': '6 hours',
                '24h': '24 hours'
            };

            let query = `
                SELECT rf.id, rf.user_id, rf.product_id, rf.source, rf.action,
                       rf.recommendation_score, rf.metadata, rf.created_at,
                       pkb.content AS product_info
                FROM recommendation_feedback rf
                LEFT JOIN product_knowledge_base pkb
                    ON pkb.product_id = rf.product_id AND pkb.store_id = rf.store_id
                WHERE rf.store_id = $1
            `;
            const params = [storeId];

            if (source && source !== 'all' && VALID_STREAM_SOURCES.has(source)) {
                params.push(source);
                query += ` AND rf.source = $${params.length}`;
            }

            if (simulated === 'exclude') {
                query += ` AND COALESCE(rf.metadata->>'simulated', 'false') <> 'true'`;
            } else if (simulated === 'only') {
                query += ` AND rf.metadata->>'simulated' = 'true'`;
            }

            if (recency && recency !== 'all' && RECENCY_MAP[recency]) {
                query += ` AND rf.created_at > NOW() - INTERVAL '${RECENCY_MAP[recency]}'`;
            }

            params.push(limit);
            query += `
                ORDER BY rf.created_at DESC
                LIMIT $${params.length}
            `;

            const { rows } = await pool.query(query, params);

            // Extract product name from content field
            const feedbacks = rows.map(r => {
                let productName = `Product #${r.product_id}`;
                if (r.product_info) {
                    const match = r.product_info.match(/Sản phẩm "([^"]+)"/);
                    if (match) productName = match[1];
                }
                const meta = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
                const parsedPos = Number(meta.position);
                return {
                    id: r.id,
                    userId: r.user_id,
                    productId: r.product_id,
                    productName,
                    source: r.source,
                    action: r.action,
                    score: r.recommendation_score != null ? Number(r.recommendation_score) : null,
                    surface: typeof meta.surface === 'string' && meta.surface ? meta.surface : null,
                    position: Number.isInteger(parsedPos) && parsedPos > 0 ? parsedPos : null,
                    simulated: String(meta.simulated) === 'true',
                    revenue: meta.revenue != null && Number.isFinite(Number(meta.revenue)) ? Number(meta.revenue) : null,
                    cancelled: String(meta.cancelled) === 'true',
                    createdAt: r.created_at
                };
            });

            res.json({ success: true, data: { feedbacks } });
        } catch (err) {
            next(err);
        }
    });

    /**
     * GET /api/chatbot/stats/weight-history?storeId=1&limit=30
     * Ensemble weight change log for trend visualization
     */
    router.get('/stats/weight-history', async (req, res, next) => {
        try {
            const storeId = parseInt(req.query.storeId) || 1;
            const limit = Math.min(parseInt(req.query.limit) || 30, 90);

            const { rows } = await pool.query(`
                SELECT alpha, beta, gamma, delta, feedback_count,
                       trigger_type, created_at
                FROM ensemble_weights_history
                WHERE store_id = $1
                ORDER BY created_at DESC
                LIMIT $2
            `, [storeId, limit]);

            // Reverse to chronological order for chart
            const history = rows.reverse().map(r => ({
                alpha: Number(r.alpha),
                beta: Number(r.beta),
                gamma: Number(r.gamma),
                delta: Number(r.delta),
                feedbackCount: r.feedback_count,
                triggerType: r.trigger_type,
                date: r.created_at
            }));

            res.json({ success: true, data: { history } });
        } catch (err) {
            next(err);
        }
    });

    /**
     * GET /api/chatbot/stats/cf-matrix?storeId=1
     * CF Matrix and Dual-Tracking statistics
     */
    router.get('/stats/cf-matrix', async (req, res, next) => {
        try {
            const storeId = parseInt(req.query.storeId) || 1;

            // 1. Interaction Matrix Density
            const { rows: densityRows } = await pool.query(`
                WITH counts AS (
                    SELECT 
                        COUNT(DISTINCT user_id)::float AS users,
                        COUNT(DISTINCT product_id)::float AS products,
                        COUNT(*)::float AS interactions
                    FROM user_product_interaction
                    WHERE store_id = $1 AND interaction_score > 0
                )
                SELECT 
                    users, products, interactions,
                    CASE WHEN users * products > 0 THEN interactions / (users * products) ELSE 0 END AS density
                FROM counts
            `, [storeId]);
            const density = densityRows[0] || { users: 0, products: 0, interactions: 0, density: 0 };

            // 2. Implicit Signals (Dual-Stream Breakdown)
            const { rows: signalRows } = await pool.query(`
                SELECT 
                    COUNT(*) FILTER (WHERE action = 'clicked')::int AS clicks,
                    COUNT(*) FILTER (WHERE action = 'added_to_cart')::int AS carts,
                    COUNT(*) FILTER (WHERE action = 'hovered')::int AS hovers,
                    COUNT(*) FILTER (WHERE source = 'organic')::int AS organic,
                    COUNT(*) FILTER (WHERE source != 'organic')::int AS chatbot
                FROM recommendation_feedback
                WHERE user_id IS NOT NULL AND store_id = $1
                  AND created_at > NOW() - INTERVAL '90 days'
            `, [storeId]);
            const signals = signalRows[0] || { clicks: 0, carts: 0, hovers: 0, organic: 0, chatbot: 0 };

            // 3. Similarity Quality
            const { rows: simRows } = await pool.query(`
                SELECT 
                    COUNT(*)::int AS total_pairs,
                    COUNT(*) FILTER (WHERE similarity >= 0.5)::int AS high,
                    COUNT(*) FILTER (WHERE similarity >= 0.2 AND similarity < 0.5)::int AS medium,
                    COUNT(*) FILTER (WHERE similarity >= 0.05 AND similarity < 0.2)::int AS low,
                    AVG(common_users)::float AS avg_common,
                    MAX(computed_at) AS last_computed
                FROM item_similarity
                WHERE store_id = $1
            `, [storeId]);
            const sim = simRows[0] || { total_pairs: 0, high: 0, medium: 0, low: 0, avg_common: 0, last_computed: null };

            res.json({
                success: true,
                data: {
                    interactionMatrix: {
                        totalUsers: density.users,
                        totalProducts: density.products,
                        totalInteractions: density.interactions,
                        density: density.density,
                        avgInteractionsPerUser: density.users > 0 ? density.interactions / density.users : 0
                    },
                    implicitSignals: {
                        totalClicks: signals.clicks,
                        totalCarts: signals.carts,
                        totalHovers: signals.hovers,
                        organicCount: signals.organic,
                        chatbotCount: signals.chatbot
                    },
                    similarityMatrix: {
                        totalPairs: sim.total_pairs,
                        highSimilarity: sim.high,
                        mediumSimilarity: sim.medium,
                        lowSimilarity: sim.low,
                        avgCommonUsers: sim.avg_common || 0,
                        lastComputedAt: sim.last_computed
                    }
                }
            });
        } catch (err) {
            next(err);
        }
    });

    /**
     * GET /api/chatbot/admin/ai-status
     * Fetch current AI service status and manual toggle state
     */
    router.get('/admin/ai-status', async (req, res, next) => {
        try {
            const aiClient = hybridService?.aiClient;
            if (!aiClient) {
                return res.json({
                    success: true,
                    data: { enabled: false, healthy: false, mode: 'fallback_only' }
                });
            }

            const healthy = await aiClient.isHealthy();
            const disabled = aiClient.isDisabled();
            res.json({
                success: true,
                data: {
                    enabled: !disabled,
                    healthy,
                    mode: disabled ? 'fallback_manual' : (healthy ? 'fast_path' : 'fallback_circuit'),
                    circuitState: aiClient.getState()
                }
            });
        } catch (err) {
            next(err);
        }
    });

    /**
     * POST /api/chatbot/admin/ai-toggle
     * Enable/Disable AI Fast Path manually (Admin toggle for Fallback demo)
     */
    router.post('/admin/ai-toggle', async (req, res, next) => {
        try {
            const aiClient = hybridService?.aiClient;
            if (!aiClient) {
                return res.status(503).json({
                    success: false,
                    error: { message: 'AI Client not available' }
                });
            }

            const { enabled } = req.body;
            if (enabled === false) {
                aiClient.disable();
            } else {
                aiClient.enable();
            }

            const healthy = await aiClient.isHealthy();
            const disabled = aiClient.isDisabled();

            res.json({
                success: true,
                data: {
                    enabled: !disabled,
                    healthy,
                    mode: disabled ? 'fallback_manual' : (healthy ? 'fast_path' : 'fallback_circuit'),
                    message: disabled ? 'AI Fast Path disabled (Fallback active)' : 'AI Fast Path enabled'
                }
            });
        } catch (err) {
            next(err);
        }
    });

    /**
     * POST /api/chatbot/admin/force-learn
     * Trigger weight learning immediately (Admin only)
     */
    router.post('/admin/force-learn', async (req, res, next) => {
        try {
            if (!weightLearner) {
                return res.status(503).json({
                    success: false,
                    error: { message: 'WeightLearner not available' }
                });
            }

            const storeId = parseInt(req.body.storeId) || 1;
            const result = await weightLearner.learn(storeId, 'manual');

            // Refresh in-memory cache immediately
            if (!result.skipped && hybridService) {
                await hybridService.warmUp(storeId);
            }

            res.json({
                success: true,
                data: {
                    ...result,
                    triggerType: result.triggerType || (result.usedSimulated ? 'simulated' : 'manual'),
                    usedSimulated: Boolean(result.usedSimulated),
                    message: result.skipped
                        ? `Skipped: only ${result.feedbackCount} feedbacks (need ${20})`
                        : result.usedSimulated
                            ? 'Weights updated from simulated data and cache refreshed'
                            : 'Weights updated and cache refreshed'
                }
            });
        } catch (err) {
            next(err);
        }
    });

    /**
     * POST /api/chatbot/admin/run-batch
     * Trigger full nightly batch pipeline manually (Admin only)
     */
    router.post('/admin/run-batch', async (req, res, next) => {
        try {
            if (!nightlyBatch) {
                return res.status(503).json({
                    success: false,
                    error: { message: 'NightlyBatchPipeline not available' }
                });
            }

            const storeId = parseInt(req.body.storeId) || 1;
            const result = await nightlyBatch.run(storeId);

            res.json({
                success: true,
                data: {
                    ...result,
                    message: result.failCount === 0
                        ? `All 4 steps completed successfully in ${result.totalMs}ms`
                        : `Completed with ${result.failCount} failure(s) in ${result.totalMs}ms`
                }
            });
        } catch (err) {
            next(err);
        }
    });

    /**
     * POST /api/chatbot/admin/simulated-feedback
     * Bulk insert simulated offline A/B feedback in a single SQL statement (no dedup, no SSE)
     */
    router.post('/admin/simulated-feedback', async (req, res, next) => {
        try {
            const storeId = req.body?.storeId !== undefined ? Number(req.body.storeId) : 1;
            const items = req.body?.items;

            if (!Number.isInteger(storeId) || storeId <= 0) {
                return res.status(400).json({
                    success: false,
                    error: { message: 'Valid positive storeId is required' }
                });
            }
            if (!Array.isArray(items) || items.length === 0 || items.length > 1000) {
                return res.status(400).json({
                    success: false,
                    error: { message: 'items must be a non-empty array with at most 1000 entries' }
                });
            }

            const validatedRows = [];
            for (let idx = 0; idx < items.length; idx++) {
                const raw = items[idx] || {};
                const userId = Number(raw.userId);
                const productId = Number(raw.productId);
                const source = raw.source;
                const action = raw.action;
                const rawMeta = raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};
                const arm = typeof (rawMeta.arm ?? raw.arm) === 'string'
                    ? (rawMeta.arm ?? raw.arm).trim()
                    : '';
                const requestId = typeof (rawMeta.requestId ?? raw.requestId) === 'string'
                    ? (rawMeta.requestId ?? raw.requestId).trim()
                    : '';
                const position = Number(rawMeta.position ?? raw.position);
                const score = raw.score === undefined || raw.score === null ? null : Number(raw.score);

                if (
                    raw.revenue !== undefined ||
                    raw.orderId !== undefined ||
                    rawMeta.revenue !== undefined ||
                    rawMeta.orderId !== undefined
                ) {
                    return res.status(400).json({
                        success: false,
                        error: { message: `items[${idx}]: revenue and orderId are forbidden on simulated feedback` }
                    });
                }
                if (!Number.isInteger(userId) || userId < 1 || userId > 5000) {
                    return res.status(400).json({
                        success: false,
                        error: { message: `items[${idx}]: userId must be an integer in 1..5000` }
                    });
                }
                if (!Number.isInteger(productId) || productId <= 0) {
                    return res.status(400).json({
                        success: false,
                        error: { message: `items[${idx}]: productId must be a positive integer` }
                    });
                }
                if (!SIMULATED_SOURCES.has(source)) {
                    return res.status(400).json({
                        success: false,
                        error: { message: `items[${idx}]: invalid source ${source}` }
                    });
                }
                if (!SIMULATED_ACTIONS.has(action)) {
                    return res.status(400).json({
                        success: false,
                        error: { message: `items[${idx}]: action must be recommended or clicked` }
                    });
                }
                if (score !== null && !Number.isFinite(score)) {
                    return res.status(400).json({
                        success: false,
                        error: { message: `items[${idx}]: score must be finite or null` }
                    });
                }
                if (!arm || arm.length > 40) {
                    return res.status(400).json({
                        success: false,
                        error: { message: `items[${idx}]: metadata.arm is required` }
                    });
                }
                if (!UUID_RE.test(requestId)) {
                    return res.status(400).json({
                        success: false,
                        error: { message: `items[${idx}]: valid UUID requestId is required` }
                    });
                }
                if (!Number.isInteger(position) || position < 1 || position > 5) {
                    return res.status(400).json({
                        success: false,
                        error: { message: `items[${idx}]: position must be an integer in 1..5` }
                    });
                }

                validatedRows.push({
                    userId,
                    productId,
                    source,
                    action,
                    score,
                    metadata: {
                        simulated: true,
                        surface: 'home',
                        arm,
                        requestId: requestId.toLowerCase(),
                        position
                    }
                });
            }

            const valuesSql = [];
            const queryParams = [];
            for (const row of validatedRows) {
                const base = queryParams.length;
                queryParams.push(
                    row.userId,
                    row.productId,
                    storeId,
                    row.source,
                    row.action,
                    row.score,
                    JSON.stringify(row.metadata)
                );
                valuesSql.push(
                    `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}::jsonb)`
                );
            }

            const insertResult = await pool.query(
                `
                INSERT INTO recommendation_feedback
                    (user_id, product_id, store_id, source, action, recommendation_score, metadata)
                VALUES ${valuesSql.join(', ')}
                `,
                queryParams
            );

            return res.status(201).json({
                success: true,
                data: {
                    insertedCount: insertResult.rowCount ?? validatedRows.length
                }
            });
        } catch (err) {
            return next(err);
        }
    });

    /**
     * POST /api/chatbot/admin/reset-demo
     * Reset real recommendation feedback and weights to baseline (preserves simulated rows)
     */
    router.post('/admin/reset-demo', async (req, res, next) => {
        let client;
        try {
            const storeId = parseInt(req.body.storeId) || 1;
            client = await pool.connect();

            await client.query('BEGIN');

            // 1. Clear real recommendation feedback (preserve offline simulated benchmark rows)
            const { rowCount: feedbackCleared } = await client.query(
                `DELETE FROM recommendation_feedback WHERE store_id = $1 AND COALESCE(metadata->>'simulated', 'false') <> 'true'`,
                [storeId]
            );

            // 2. Reset weights of store_id to default values
            await client.query(`
                INSERT INTO ensemble_weights (store_id, alpha, beta, gamma, delta, updated_at)
                VALUES ($1, 0.400, 0.250, 0.250, 0.100, NOW())
                ON CONFLICT (store_id) 
                DO UPDATE SET alpha = 0.400, beta = 0.250, gamma = 0.250, delta = 0.100, updated_at = NOW()
            `, [storeId]);

            // 3. Reset weight history to baseline record only
            await client.query('DELETE FROM ensemble_weights_history WHERE store_id = $1', [storeId]);
            await client.query(`
                INSERT INTO ensemble_weights_history (store_id, alpha, beta, gamma, delta, feedback_count, trigger_type, created_at)
                VALUES ($1, 0.400, 0.250, 0.250, 0.100, 0, 'baseline', NOW())
            `, [storeId]);

            await client.query('COMMIT');

            // 4. Refresh in-memory cache and weights directly
            if (hybridService) {
                await hybridService.warmUp(storeId);
            }

            logger.info({ storeId, feedbackCleared }, 'Admin: Reset recommendation demo completed successfully');

            res.json({
                success: true,
                data: {
                    feedbackCleared,
                    weights: { alpha: 0.40, beta: 0.25, gamma: 0.25, delta: 0.10 },
                    message: `Baseline reset completed successfully. Cleared ${feedbackCleared} feedback rows.`
                }
            });
        } catch (err) {
            if (client) {
                await client.query('ROLLBACK');
            }
            next(err);
        } finally {
            if (client) {
                client.release();
            }
        }
    });

    return router;
};
