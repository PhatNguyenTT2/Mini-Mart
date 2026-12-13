import api from './api';

const DEFAULT_CUSTOMER_DISCOUNTS = { retail: 0, wholesale: 0, vip: 0 };

const couponService = {
  /**
   * Get available public coupons for the checkout coupon drawer
   */
  async getAvailableCoupons() {
    const res = await api.get('/coupons/available');
    return res.data;
  },

  /**
   * Validate a coupon code before applying it
   * body: { code, subtotal }
   */
  async validateCoupon(code, subtotal) {
    const res = await api.post('/coupons/validate', { code, subtotal });
    return res.data;
  },

  /**
   * Get customer discount settings (retail, wholesale, vip rates)
   */
  async getCustomerDiscounts() {
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('customerToken') : null;
    if (!token) {
      return { success: true, data: { ...DEFAULT_CUSTOMER_DISCOUNTS } };
    }
    const res = await api.get('/customer-discount-settings');
    return res.data;
  }
};

export default couponService;
