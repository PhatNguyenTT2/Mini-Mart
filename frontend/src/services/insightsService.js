import api from './api'

export const insightsService = {
  async getReorderInsights(params = {}) {
    const response = await api.get('/chatbot/insights/reorder', { params })
    return response.data?.data
  },

  async getTrendsInsights(params = {}) {
    const response = await api.get('/chatbot/insights/trends', { params })
    return response.data?.data
  },

  async getComboInsights(params = {}) {
    const response = await api.get('/chatbot/insights/combos', { params })
    return response.data?.data
  },

  async applyBatchDiscount(batchId, discountPercentage) {
    const response = await api.post(`/chatbot/insights/batches/${batchId}/discount`, {
      discountPercentage
    })
    return response.data?.data
  }
}

export default insightsService
