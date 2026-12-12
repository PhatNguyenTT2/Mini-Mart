/**
 * Validate internal navigation hrefs rendered from chat Markdown links.
 * Accepts single-leading-slash relative paths (e.g. "/reports/insights?tab=reorder")
 * and rejects protocol-relative paths ("//evil.com"), full URLs, and scripts.
 */
export function isSafeInternalPath(href) {
  return typeof href === 'string' && href.startsWith('/') && !href.startsWith('//')
}
