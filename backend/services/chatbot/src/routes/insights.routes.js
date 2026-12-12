const express = require('express');
const { verifyToken, requirePermission } = require('../../../../shared/auth-middleware');
const { ForbiddenError } = require('../../../../shared/common/errors');

function resolveStoreIdFromJwt(req) {
    const storeId = Number(req.user?.storeId);
    if (!Number.isInteger(storeId) || storeId <= 0) {
        throw new ForbiddenError('Token không có thông tin cửa hàng hợp lệ (storeId)');
    }
    return storeId;
}

/**
 * Manager Store Insights routes (Phase 3).
 *
 * Read endpoints require `view_reports`; per-batch discount action requires `manage_inventory`.
 * storeId is resolved strictly from req.user (JWT), never from query or body (G3).
 */
module.exports = function insightsRoutes({ insightsService }) {
    const router = express.Router();

    router.get('/insights/reorder', verifyToken, requirePermission('view_reports'), async (req, res, next) => {
        try {
            const storeId = resolveStoreIdFromJwt(req);
            const leadTimeDays = req.query.leadTimeDays ? Number(req.query.leadTimeDays) : null;
            const limit = req.query.limit ? parseInt(req.query.limit, 10) : 50;
            const data = await insightsService.getReorderSuggestions(storeId, {
                leadTimeDays,
                limit,
                authHeader: req.headers.authorization
            });
            res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    });

    router.get('/insights/trends', verifyToken, requirePermission('view_reports'), async (req, res, next) => {
        try {
            const storeId = resolveStoreIdFromJwt(req);
            const data = await insightsService.getTrendsAndRisks(storeId, {
                authHeader: req.headers.authorization
            });
            res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    });

    router.get('/insights/combos', verifyToken, requirePermission('view_reports'), async (req, res, next) => {
        try {
            const storeId = resolveStoreIdFromJwt(req);
            const limit = req.query.limit ? parseInt(req.query.limit, 10) : 20;
            const discountPct = req.query.discountPct !== undefined ? Number(req.query.discountPct) : 5;
            const data = await insightsService.getComboSuggestions(storeId, {
                limit,
                discountPct,
                authHeader: req.headers.authorization
            });
            res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    });

    router.post(
        '/insights/batches/:batchId/discount',
        verifyToken,
        requirePermission('manage_inventory'),
        async (req, res, next) => {
            try {
                const storeId = resolveStoreIdFromJwt(req);
                const batchId = Number(req.params.batchId);
                const discountPercentage = req.body?.discountPercentage ?? req.body?.discount_percentage;
                const data = await insightsService.applyBatchDiscount(storeId, batchId, discountPercentage, {
                    authHeader: req.headers.authorization
                });
                res.json({ success: true, data });
            } catch (err) {
                next(err);
            }
        }
    );

    return router;
};
