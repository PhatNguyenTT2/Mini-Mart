import { useEffect, useMemo, useState } from 'react';
import api from '../services/api';
import productService from '../services/productService';

const DEBOUNCE_MS = 400;

/**
 * Debounced cart upsell recommendations (surface='cart').
 * Server resolves in-stock store candidates from its 60s cache (no candidateIds sent).
 */
export function useCartUpsell({ storeId, cartItems = [], enabled = true, limit = 4 }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);

  const cartIds = useMemo(
    () =>
      [...new Set((cartItems || []).map(item => Number(item.id)).filter(id => Number.isInteger(id) && id > 0))]
        .sort((a, b) => a - b),
    [cartItems]
  );

  const cartKey = cartIds.join(',');

  useEffect(() => {
    if (!enabled || !storeId || cartIds.length === 0) {
      setItems([]);
      setLoading(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await api.post('/chatbot/recommendations', {
          storeId,
          surface: 'cart',
          contextProductIds: cartIds,
          limit
        });
        if (cancelled) return;

        const requestId = res?.data?.data?.requestId || null;
        const recItems = res?.data?.data?.items || [];
        const cartSet = new Set(cartIds);
        const filteredRecs = recItems.filter(rec => !cartSet.has(Number(rec.productId))).slice(0, limit);
        if (filteredRecs.length === 0) {
          setItems([]);
          return;
        }

        const cartNameMap = new Map(
          (cartItems || []).map(item => [Number(item.id), item.name])
        );
        const idsToFetch = [];
        for (const rec of filteredRecs) {
          idsToFetch.push(Number(rec.productId));
          const reasonPid = Number(rec.reasonProductId);
          if (Number.isInteger(reasonPid) && reasonPid > 0 && !cartNameMap.has(reasonPid)) {
            idsToFetch.push(reasonPid);
          }
        }

        const fetchedProducts = await productService.getProductsByIds(idsToFetch);
        if (cancelled) return;

        const prodMap = new Map(fetchedProducts.map(p => [Number(p.id), p]));
        const hydrated = filteredRecs
          .map(rec => {
            const p = prodMap.get(Number(rec.productId));
            if (!p) return null;
            const reasonPid = Number(rec.reasonProductId);
            const reasonProductName = Number.isInteger(reasonPid) && reasonPid > 0
              ? (cartNameMap.get(reasonPid) || prodMap.get(reasonPid)?.name || null)
              : null;
            return {
              ...p,
              source: rec.source || 'hybrid_ai',
              reason: rec.reason || null,
              reasonProductId: rec.reasonProductId || null,
              reasonProductName,
              requestId
            };
          })
          .filter(Boolean);

        setItems(hydrated);
      } catch (err) {
        if (!cancelled) {
          console.error('Failed to load cart upsell recommendations', err);
          setItems([]);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, storeId, cartKey, limit]);

  return { items, loading };
}
