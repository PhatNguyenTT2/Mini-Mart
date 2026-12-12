/**
 * Format recommendation reason code + optional anchor product name into concise Vietnamese label.
 */
export function formatRecommendationReason(reason, reasonProductName = null) {
  if (!reason) return null;

  switch (reason) {
    case 'bought_with':
      return reasonProductName ? `Thường mua cùng ${reasonProductName}` : 'Thường mua cùng';
    case 'because_you_bought':
      return reasonProductName ? `Vì bạn đã mua ${reasonProductName}` : 'Vì bạn đã mua trước đây';
    case 'taste':
      return 'Hợp sở thích của bạn';
    case 'popular':
      return 'Đang được mua nhiều';
    default:
      return String(reason);
  }
}
