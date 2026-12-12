/**
 * Internal API Client — Service-to-service HTTP calls
 * Calls Catalog(:3002), Inventory(:3006), Order(:3003) via internal network
 */

const logger = require('../../../../shared/common/logger');
const { generateToken } = require('../../../../shared/auth-middleware');

const SERVICE_URLS = {
    catalog: process.env.CATALOG_SERVICE_URL || 'http://catalog:3002',
    inventory: process.env.INVENTORY_SERVICE_URL || 'http://inventory:3006',
    order: process.env.ORDER_SERVICE_URL || 'http://order:3003',
    auth: process.env.AUTH_SERVICE_URL || 'http://auth:3001',
    statistics: process.env.STATISTICS_SERVICE_URL || 'http://statistics:3009',
    supplier: process.env.SUPPLIER_SERVICE_URL || 'http://supplier:3005'
};

class ApiClient {
    constructor(token = null) {
        // Use provided token or generate internal service token for S2S calls
        this.token = token || generateToken({
            id: 0,
            username: 'chatbot-service',
            role: 'Admin',
            storeId: 1,
            permissions: [
                'products.read', 'inventory.read', 'orders.read', 'customers.read',
                'orders.write', 'payments.write'
            ]
        }, '24h');
    }

    _buildAuthHeader(authHeader = null, storeId = null) {
        if (authHeader) return authHeader;
        if (storeId) {
            return `Bearer ${generateToken({
                id: 0,
                username: 'chatbot-service',
                role: 'Admin',
                storeId: Number(storeId),
                permissions: [
                    'products.read', 'inventory.read', 'orders.read', 'customers.read',
                    'orders.write', 'payments.write', 'manage_inventory', 'view_reports'
                ]
            }, '10m')}`;
        }
        return this.token ? `Bearer ${this.token}` : null;
    }

    async _fetch(url, options = {}) {
        const startTime = Date.now();
        const { authHeader, storeId, headers: customHeaders, ...fetchOptions } = options;
        const headers = { 'Content-Type': 'application/json', ...(customHeaders || {}) };
        const resolvedAuth = this._buildAuthHeader(authHeader, storeId);
        if (resolvedAuth) headers['Authorization'] = resolvedAuth;

        try {
            const response = await fetch(url, { ...fetchOptions, headers });
            const data = await response.json();
            const latencyMs = Date.now() - startTime;

            logger.info({ url, status: response.status, latencyMs }, 'Internal API call');

            if (!response.ok) {
                return {
                    success: false,
                    status: response.status,
                    error: data.error || data.message || 'Service error',
                    latencyMs
                };
            }
            return { success: true, data: data.data, latencyMs };
        } catch (err) {
            const latencyMs = Date.now() - startTime;
            logger.error({ err, url, latencyMs }, 'Internal API call failed');
            return { success: false, status: 502, error: err.message, latencyMs };
        }
    }

    // ── Catalog Service ───────────────────────────
    async searchProducts(query) {
        const url = `${SERVICE_URLS.catalog}/api/products?search=${encodeURIComponent(query)}`;
        return this._fetch(url);
    }

    async getProductById(productId) {
        const url = `${SERVICE_URLS.catalog}/api/products/${productId}`;
        return this._fetch(url);
    }

    async getProductsByIds(productIds, timeoutMs = 3000) {
        const url = `${SERVICE_URLS.catalog}/api/products/batch`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await this._fetch(url, {
                method: 'POST',
                body: JSON.stringify({ ids: productIds }),
                signal: controller.signal
            });
        } finally {
            clearTimeout(timer);
        }
    }

    async getAllProducts() {
        const url = `${SERVICE_URLS.catalog}/api/products`;
        return this._fetch(url);
    }

    // ── Inventory Service ─────────────────────────
    async getInventorySummary(storeId, productId = null, opts = {}) {
        const params = new URLSearchParams();
        if (storeId) params.set('storeId', storeId);
        if (productId) params.set('productId', productId);
        const qs = params.toString();
        const url = `${SERVICE_URLS.inventory}/api/inventory/summary${qs ? '?' + qs : ''}`;
        return this._fetch(url, opts);
    }

    async getStoreInventory(storeId, opts = {}) {
        const url = `${SERVICE_URLS.inventory}/api/inventory/summary?storeId=${storeId}`;
        return this._fetch(url, opts);
    }

    async getInventoryPublicSummary(storeId) {
        const url = `${SERVICE_URLS.inventory}/api/inventory/public/summary/${storeId}`;
        return this._fetch(url);
    }

    async getStoreMapData(storeId) {
        const url = `${SERVICE_URLS.inventory}/api/warehouse/store-map-data`;
        return this._fetch(url);
    }

    async getProductBatches(productId) {
        const url = `${SERVICE_URLS.inventory}/api/batches?productId=${productId}`;
        return this._fetch(url);
    }

    async getActiveBatches(storeId, opts = {}) {
        const url = `${SERVICE_URLS.inventory}/api/batches?status=active`;
        return this._fetch(url, { storeId, ...opts });
    }

    async updateBatch(batchId, data, opts = {}) {
        const url = `${SERVICE_URLS.inventory}/api/batches/${encodeURIComponent(batchId)}`;
        return this._fetch(url, {
            method: 'PUT',
            body: JSON.stringify(data),
            ...opts
        });
    }

    async bulkUpdateBatches(productId, data) {
        const url = `${SERVICE_URLS.inventory}/api/batches/bulk-update`;
        return this._fetch(url, {
            method: 'PUT',
            body: JSON.stringify({ productId, ...data })
        });
    }

    // ── Order Service ─────────────────────────────
    async getOrderById(orderId) {
        const url = `${SERVICE_URLS.order}/api/orders/${orderId}`;
        return this._fetch(url);
    }

    async getOrderDetails(orderId) {
        const url = `${SERVICE_URLS.order}/api/order-details?order=${orderId}`;
        return this._fetch(url);
    }

    async getOrders(filters = {}) {
        const params = new URLSearchParams();
        if (filters.status) params.set('status', filters.status);
        if (filters.paymentStatus) params.set('paymentStatus', filters.paymentStatus);
        if (filters.customerId) params.set('customer', filters.customerId);
        const url = `${SERVICE_URLS.order}/api/orders?${params.toString()}`;
        return this._fetch(url);
    }

    // ── Auth Service ──────────────────────────────
    async getCustomerProfile(customerId) {
        const url = `${SERVICE_URLS.auth}/api/customers/${customerId}`;
        return this._fetch(url);
    }

    async getStores() {
        const url = `${SERVICE_URLS.auth}/api/stores`;
        return this._fetch(url);
    }

    async getCategories() {
        const url = `${SERVICE_URLS.catalog}/api/categories`;
        return this._fetch(url);
    }

    // ── Write API Methods (New Action Assistant) ──
    async createOrder(orderData) {
        const url = `${SERVICE_URLS.order}/api/orders`;
        return this._fetch(url, {
            method: 'POST',
            body: JSON.stringify(orderData)
        });
    }

    async cancelOrder(orderId) {
        const url = `${SERVICE_URLS.order}/api/orders/${orderId}/status`;
        return this._fetch(url, {
            method: 'PATCH',
            body: JSON.stringify({ status: 'cancelled' })
        });
    }

    async updateOrderItems(orderId, items) {
        const url = `${SERVICE_URLS.order}/api/orders/${orderId}/items`;
        return this._fetch(url, {
            method: 'PUT',
            body: JSON.stringify({ items })
        });
    }

    async createDirectPayment(data) {
        const url = `${SERVICE_URLS.order}/api/payments/direct`; // Route goes through gateway / service
        return this._fetch(url, {
            method: 'POST',
            body: JSON.stringify(data)
        });
    }

    async createVNPayUrl(data) {
        const url = `${SERVICE_URLS.order}/api/payments/vnpay/create-url`;
        return this._fetch(url, {
            method: 'POST',
            body: JSON.stringify(data)
        });
    }

    // ── Statistics Service Methods (Manager BI Reports) ──
    async getDashboardStats(period = 'month') {
        const url = `${SERVICE_URLS.statistics}/api/statistics/dashboard?period=${period}`;
        return this._fetch(url);
    }

    async getSalesReport(params = {}) {
        const query = new URLSearchParams(params).toString();
        const url = `${SERVICE_URLS.statistics}/api/statistics/sales?${query}`;
        return this._fetch(url);
    }

    async getInventoryReport(params = {}) {
        const query = new URLSearchParams(params).toString();
        const url = `${SERVICE_URLS.statistics}/api/statistics/inventory?${query}`;
        return this._fetch(url);
    }

    async getProfitReport(params = {}) {
        const query = new URLSearchParams(params).toString();
        const url = `${SERVICE_URLS.statistics}/api/statistics/profit?${query}`;
        return this._fetch(url);
    }

    // ── Supplier Service & Customer Search ──
    async getSuppliers(query = {}) {
        const params = new URLSearchParams(query).toString();
        const url = `${SERVICE_URLS.supplier}/api/suppliers?${params}`;
        return this._fetch(url);
    }

    async getSupplierById(supplierId) {
        const url = `${SERVICE_URLS.supplier}/api/suppliers/${supplierId}`;
        return this._fetch(url);
    }

    async searchCustomers(query = {}) {
        const params = new URLSearchParams(query).toString();
        const url = `${SERVICE_URLS.auth}/api/customers?${params}`;
        return this._fetch(url);
    }
}

module.exports = ApiClient;
