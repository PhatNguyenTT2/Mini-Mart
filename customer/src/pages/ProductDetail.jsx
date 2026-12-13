import { useState, useEffect, useMemo } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ShoppingCart, Minus, Plus, Package, Clock, AlertTriangle, Leaf, Sparkles, RefreshCw } from 'lucide-react';
import { Header } from '../components/Header';
import Footer from '../components/Footer/Footer';
import api from '../services/api';
import productService from '../services/productService';
import { useCart } from '../contexts/CartContext';
import { useStore } from '../contexts/StoreContext';
import { lazy, Suspense } from 'react';
import chatFeedbackService from '../services/chatFeedbackService';

const ProductCard = lazy(() => import('../components/Product/ProductCard').then(module => ({ default: module.ProductCard })));

/**
 * ProductDetail — Customer PDP with FEFO batch display
 * Aggregates data from:
 *   - Catalog Service: product info (name, price, image, vendor, category)
 *   - Inventory Service: FEFO-sorted batches (public endpoint)
 */
const formatVND = (price) => {
  if (price === undefined || price === null) return '0 đ';
  return new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(price);
};

const formatDate = (dateString) => {
  if (!dateString) return 'N/A';
  return new Date(dateString).toLocaleDateString('vi-VN');
};
export default function ProductDetail() {
  const { productId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { addToCart } = useCart();
  const { selectedStore } = useStore();

  const chatRef = searchParams.get('ref');
  const chatSource = searchParams.get('src') || searchParams.get('source');
  const chatSurface = searchParams.get('surface');
  const chatRequestId = searchParams.get('rid');
  const chatPositionRaw = searchParams.get('pos');

  const [product, setProduct] = useState(null);
  const [batches, setBatches] = useState([]);
  const [totalOnShelf, setTotalOnShelf] = useState(0);
  const [quantity, setQuantity] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [addedToCart, setAddedToCart] = useState(false);
  const [descExpanded, setDescExpanded] = useState(false);

  const [relatedProducts, setRelatedProducts] = useState([]);
  const [boughtTogether, setBoughtTogether] = useState([]);
  const [similarProducts, setSimilarProducts] = useState([]);
  const [substitutes, setSubstitutes] = useState([]);
  const [relatedSource, setRelatedSource] = useState('hybrid_ai');
  const [relatedRequestId, setRelatedRequestId] = useState(null);

  useEffect(() => {
    let cancelled = false;

    const hydrateWithInventory = (list, inventoryMap) => {
      if (!inventoryMap) return list;
      return list
        .map(item => {
          const inv = inventoryMap.get(Number(item.id));
          return {
            ...item,
            quantityOnShelf: inv ? inv.quantityOnShelf : 0,
            discountPercentage: inv ? inv.discountPercentage : (item.discountPercentage || 0)
          };
        })
        .filter(item => item.quantityOnShelf > 0);
    };

    const fetchData = async () => {
      setLoading(true);
      setError(null);
      setQuantity(1);
      setBoughtTogether([]);
      setSimilarProducts([]);
      setSubstitutes([]);
      setRelatedProducts([]);
      setRelatedRequestId(null);
      try {
        const storeId = selectedStore?.id || 1;

        // Parallel fetch: Catalog + Inventory batches + Store summary
        const [productRes, batchRes, invRes] = await Promise.all([
          productService.getProductById(productId),
          productService.getProductBatches(storeId, productId),
          productService.getStoreInventorySummary(storeId).catch(() => null)
        ]);
        if (cancelled) return;

        const fetchedProduct = productRes?.data?.product || null;
        const onShelf = Number(batchRes?.data?.totalOnShelf || 0);
        const isOos = onShelf <= 0;
        setProduct(fetchedProduct);
        setBatches(batchRes?.data?.batches || []);
        setTotalOnShelf(onShelf);

        let inventoryMap = null;
        if (Array.isArray(invRes?.data)) {
          inventoryMap = new Map(
            invRes.data.map(inv => [
              Number(inv.productId),
              {
                quantityOnShelf: Number(inv.quantityOnShelf) || 0,
                discountPercentage: Number(inv.discountPercentage) || 0
              }
            ])
          );
        }

        const catId = fetchedProduct?.category?.id || fetchedProduct?.categoryId;
        let fetchedBought = [];
        let fetchedSimilar = [];

        try {
          const relatedRes = await api.get(`/chatbot/related/${productId}`, {
            params: { storeId, k: 12, surface: isOos ? 'substitute' : 'pdp' }
          });
          if (cancelled) return;
          const relData = relatedRes?.data?.data || {};
          const rawBought = relData.boughtTogether || [];
          const rawSimilar = relData.similar || [];
          setRelatedSource(relData.source || 'hybrid_ai');
          setRelatedRequestId(relData.requestId || null);

          const candidateIds = [
            ...rawBought.map(item => Number(item.productId)),
            ...rawSimilar.map(item => Number(item.productId))
          ].filter(id => Number.isInteger(id) && id > 0 && id !== Number(productId));

          if (candidateIds.length > 0) {
            const hydratedList = await productService.getProductsByIds(candidateIds);
            if (cancelled) return;
            const prodMap = new Map(hydratedList.map(p => [Number(p.id), p]));

            fetchedBought = hydrateWithInventory(
              rawBought
                .map(item => {
                  const p = prodMap.get(Number(item.productId));
                  return p ? { ...p, confidence: item.confidence } : null;
                })
                .filter(Boolean),
              inventoryMap
            );

            fetchedSimilar = hydrateWithInventory(
              rawSimilar
                .map(item => {
                  const p = prodMap.get(Number(item.productId));
                  return p ? { ...p, similarity: item.similarity } : null;
                })
                .filter(Boolean),
              inventoryMap
            );

            const visibleBought = fetchedBought.slice(0, 5);
            const boughtIds = new Set(visibleBought.map(p => Number(p.id)));
            const dedupedSimilar = fetchedSimilar.filter(p => !boughtIds.has(Number(p.id)));
            setBoughtTogether(visibleBought);
            setSimilarProducts(dedupedSimilar.slice(0, 5));
          }
        } catch (relErr) {
          console.error('Failed to fetch /chatbot/related, falling back to category', relErr);
        }

        let categoryInStock = [];
        const sameCatSimilar = fetchedSimilar.filter(
          p => catId && Number(p.category?.id || p.categoryId) === Number(catId)
        );
        const needCategoryFallback = (fetchedBought.length === 0 && fetchedSimilar.length === 0)
          || (isOos && sameCatSimilar.length < 4);

        if (catId && needCategoryFallback) {
          try {
            const catRes = await productService.getProductsByCategory(catId);
            if (cancelled) return;
            const rawCat = catRes?.data?.products || catRes?.products || [];
            categoryInStock = hydrateWithInventory(
              rawCat.filter(p => Number(p.id) !== Number(productId)),
              inventoryMap
            );
            if (fetchedBought.length === 0 && fetchedSimilar.length === 0) {
              setRelatedProducts(categoryInStock.slice(0, 5));
            }
          } catch (rErr) {
            console.error('Failed to fetch category products', rErr);
          }
        }

        if (isOos) {
          const picked = [];
          const seenIds = new Set([Number(productId)]);
          for (const item of [...sameCatSimilar, ...categoryInStock, ...fetchedSimilar]) {
            const itemId = Number(item.id);
            if (seenIds.has(itemId)) continue;
            seenIds.add(itemId);
            picked.push(item);
            if (picked.length >= 4) break;
          }
          setSubstitutes(picked);
        }
      } catch (err) {
        if (cancelled) return;
        console.error('Failed to fetch product detail:', err);
        setError(err.response?.status === 404 ? 'not_found' : 'error');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    fetchData();
    return () => {
      cancelled = true;
    };
  }, [productId, selectedStore]);

  // Compute best price from batches (lowest discounted price)
  const priceInfo = useMemo(() => {
    if (!product) return { basePrice: 0, finalPrice: 0, hasDiscount: false, discountPct: 0 };

    const basePrice = product.unitPrice || 0;

    if (batches.length === 0) {
      return { basePrice, finalPrice: basePrice, hasDiscount: false, discountPct: 0 };
    }

    // Find the batch with the highest discount (customer gets best price)
    const maxDiscount = Math.max(...batches.map(b => b.discountPercentage || 0));
    const finalPrice = maxDiscount > 0 ? basePrice * (1 - maxDiscount / 100) : basePrice;

    return {
      basePrice,
      finalPrice,
      hasDiscount: maxDiscount > 0,
      discountPct: maxDiscount
    };
  }, [product, batches]);

  // Save to recently viewed
  useEffect(() => {
    if (product && priceInfo.basePrice > 0) {
      try {
        const saved = localStorage.getItem('recently_viewed');
        let viewed = saved ? JSON.parse(saved) : [];

        // Remove if already exists
        viewed = viewed.filter(p => p.id !== product.id);

        // Add to front
        viewed.unshift({
          id: product.id,
          name: product.name,
          image: product.image,
          unitPrice: priceInfo.basePrice,
          discountPercentage: priceInfo.discountPct,
          category: product.category,
          vendor: product.vendor,
          isActive: product.isActive
        });

        // Keep only max 10
        if (viewed.length > 10) {
          viewed = viewed.slice(0, 10);
        }

        localStorage.setItem('recently_viewed', JSON.stringify(viewed));
      } catch (err) {
        console.error('Failed to save recently viewed', err);
      }
    }
  }, [product, priceInfo]);



  const isOutOfStock = totalOnShelf <= 0;

  const handleAddToCart = () => {
    if (!product || isOutOfStock) return;

    addToCart({
      id: product.id,
      name: product.name,
      image: product.image,
      price: priceInfo.finalPrice,
      originalPrice: priceInfo.basePrice,
      category: product.categoryName || 'Uncategorized',
    }, quantity);

    const validStoreId = selectedStore?.id || 1;
    const trackingSource = chatSource || (chatRef === 'chat' ? 'content' : 'organic');
    const parsedPos = Number(chatPositionRaw);
    const trackingMeta = {
      ...(chatSurface ? { surface: chatSurface } : {}),
      ...(chatRequestId ? { requestId: chatRequestId } : {}),
      ...(Number.isInteger(parsedPos) && parsedPos > 0 ? { position: parsedPos } : {})
    };
    chatFeedbackService.trackAddToCart(Number(productId), validStoreId, trackingSource, trackingMeta);

    if (chatRef === 'chat' || chatSource || chatSurface || chatRequestId) {
      // Clean up tracking parameters from URL to avoid duplicate tracking on page refresh
      window.history.replaceState(null, '', window.location.pathname);
    }

    setAddedToCart(true);
    setTimeout(() => setAddedToCart(false), 2000);
  };

  // ── Loading State ──
  if (loading) {
    return (
      <>
        <Header />
        <main className="max-w-[1440px] mx-auto px-4 lg:px-8 py-8">
          <div className="animate-pulse">
            <div className="h-6 w-32 bg-gray-200 rounded mb-8" />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-8 lg:gap-12">
              <div className="aspect-square bg-gray-100 rounded-2xl" />
              <div className="space-y-4">
                <div className="h-4 w-24 bg-gray-200 rounded" />
                <div className="h-8 w-3/4 bg-gray-200 rounded" />
                <div className="h-6 w-1/3 bg-gray-200 rounded" />
                <div className="h-40 bg-gray-100 rounded-xl mt-6" />
              </div>
            </div>
          </div>
        </main>
        <Footer />
      </>
    );
  }

  // ── Error / Not Found State ──
  if (error || !product) {
    return (
      <>
        <Header />
        <main className="max-w-[1440px] mx-auto px-4 lg:px-8 py-20">
          <div className="flex flex-col items-center justify-center text-center">
            <div className="text-6xl mb-4">{error === 'not_found' ? '🔍' : '⚠️'}</div>
            <h2 className="text-xl font-bold text-gray-800 mb-2">
              {error === 'not_found' ? 'Product not found' : 'An error occurred'}
            </h2>
            <p className="text-gray-500 mb-6">
              {error === 'not_found'
                ? 'This product may have been deleted or does not exist.'
                : 'Unable to load product information. Please try again.'}
            </p>
            <button
              onClick={() => navigate('/')}
              className="bg-emerald-600 text-white font-semibold px-6 py-2.5 rounded-xl hover:bg-emerald-700 transition-colors"
            >
              ← Back to Home
            </button>
          </div>
        </main>
        <Footer />
      </>
    );
  }

  return (
    <>
      <Header />
      <main className="max-w-[1440px] mx-auto px-4 lg:px-8 py-8">
        {/* Breadcrumb Navigation */}
        <nav className="flex items-center gap-2 text-sm text-gray-500 mb-6">
          <button
            onClick={() => navigate('/')}
            className="hover:text-emerald-600 transition-colors"
          >
            Trang chủ
          </button>
          <span className="text-gray-300">/</span>
          {product.category?.name && (
            <>
              <span className="hover:text-emerald-600 transition-colors cursor-default">
                {product.category.name}
              </span>
              <span className="text-gray-300">/</span>
            </>
          )}
          <span className="text-gray-800 font-medium truncate max-w-[200px] sm:max-w-md">
            {product.name}
          </span>
        </nav>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-8 lg:gap-12">
          {/* ── Left Column: Product Image ── */}
          <div className="relative">
            <div className="aspect-square bg-gray-50 rounded-2xl flex items-center justify-center overflow-hidden border border-gray-100">
              {product.image ? (
                <img
                  src={product.image}
                  alt={product.name}
                  className={`max-w-full max-h-full object-contain p-6 ${isOutOfStock ? 'grayscale opacity-50' : ''}`}
                  onError={(e) => {
                    e.target.style.display = 'none';
                    e.target.nextElementSibling.style.display = 'flex';
                  }}
                />
              ) : null}
              <div
                className="w-full h-full flex flex-col items-center justify-center text-gray-300"
                style={{ display: product.image ? 'none' : 'flex' }}
              >
                <svg className="w-24 h-24 mb-2" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M4 3a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V5a2 2 0 00-2-2H4zm12 12H4l4-8 3 6 2-4 3 6z" clipRule="evenodd" />
                </svg>
                <span className="text-sm">Chưa có ảnh</span>
              </div>

              {/* Out-of-stock overlay */}
              {isOutOfStock && (
                <div className="absolute inset-0 bg-gray-900/30 rounded-2xl flex items-center justify-center">
                  <span className="bg-gray-800 text-white text-sm font-bold px-6 py-3 rounded-xl shadow-lg">
                    Hết hàng tại chi nhánh này
                  </span>
                </div>
              )}

              {/* Discount badge */}
              {priceInfo.hasDiscount && !isOutOfStock && (
                <div className="absolute top-4 right-4 bg-red-500 text-white text-sm font-bold px-3 py-1.5 rounded-xl shadow-sm">
                  -{priceInfo.discountPct}%
                </div>
              )}
            </div>
          </div>

          {/* ── Right Column: Product Info ── */}
          <div className="flex flex-col">
            {/* Category */}
            <span className="text-xs text-gray-400 uppercase tracking-wider font-semibold mb-2">
              {product.categoryName || 'Chưa phân loại'}
            </span>

            {/* Product Name */}
            <h1 className="text-2xl lg:text-3xl font-bold text-gray-900 mb-2 leading-tight">
              {product.name}
            </h1>

            {/* Vendor */}
            {product.vendor && (
              <p className="text-sm text-gray-400 mb-4 flex items-center gap-1.5">
                <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M4 4a2 2 0 00-2 2v8a2 2 0 002 2h12a2 2 0 002-2V8a2 2 0 00-2-2h-5L9 4H4zm7 5a1 1 0 10-2 0v1H8a1 1 0 100 2h1v1a1 1 0 102 0v-1h1a1 1 0 100-2h-1V9z" clipRule="evenodd" />
                </svg>
                {product.vendor}
              </p>
            )}

            {/* Price */}
            <div className="flex items-baseline gap-3 mb-6">
              <span className={`text-3xl font-bold ${priceInfo.hasDiscount ? 'text-red-600' : 'text-emerald-600'}`}>
                {formatVND(priceInfo.finalPrice)}
              </span>
              {priceInfo.hasDiscount && (
                <span className="text-lg text-gray-400 line-through">
                  {formatVND(priceInfo.basePrice)}
                </span>
              )}
            </div>

            {/* Store info */}
            <div className="text-sm text-gray-500 mb-4 flex items-center gap-1.5">
              <Package className="w-4 h-4" />
              Chi nhánh: <span className="font-medium text-gray-700">{selectedStore?.name || 'Chưa chọn'}</span>
            </div>

            {/* ── FEFO Batch Table ── */}
            <BatchTable
              batches={batches}
              formatDate={formatDate}
              storeName={selectedStore?.name}
            />

            {/* ── Quantity Selector + Add to Cart ── */}
            <div className="mt-6 flex items-center gap-4">
              {/* Quantity */}
              <div className="flex items-center border-2 border-gray-200 rounded-xl overflow-hidden">
                <button
                  onClick={() => setQuantity(q => Math.max(1, q - 1))}
                  disabled={isOutOfStock}
                  className="w-10 h-10 flex items-center justify-center text-gray-500 hover:bg-gray-50 transition-colors disabled:opacity-30"
                >
                  <Minus className="w-4 h-4" />
                </button>
                <span className="w-12 text-center font-semibold text-gray-800">{quantity}</span>
                <button
                  onClick={() => setQuantity(q => Math.min(totalOnShelf, q + 1))}
                  disabled={isOutOfStock || quantity >= totalOnShelf}
                  className="w-10 h-10 flex items-center justify-center text-gray-500 hover:bg-gray-50 transition-colors disabled:opacity-30"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>

              {/* Add to Cart Button */}
              <button
                id="pdp-add-to-cart"
                onClick={handleAddToCart}
                disabled={isOutOfStock}
                className={`flex-1 flex items-center justify-center gap-2 py-3 px-6 rounded-xl font-bold text-sm transition-all duration-200 ${addedToCart
                  ? 'bg-emerald-100 text-emerald-700 border-2 border-emerald-300'
                  : isOutOfStock
                    ? 'bg-gray-100 text-gray-400 cursor-not-allowed'
                    : 'bg-emerald-600 text-white hover:bg-emerald-700 shadow-lg hover:shadow-xl active:scale-[0.98]'
                  }`}
              >
                <ShoppingCart className="w-5 h-5" />
                {addedToCart
                  ? '✓ Đã thêm vào giỏ!'
                  : isOutOfStock
                    ? 'Hết hàng'
                    : 'Thêm vào giỏ'}
              </button>
            </div>

            {/* Total price hint */}
            {!isOutOfStock && quantity > 1 && (
              <p className="text-sm text-gray-400 mt-2">
                Tạm tính: <span className="font-semibold text-gray-600">{formatVND(priceInfo.finalPrice * quantity)}</span>
              </p>
            )}

            {/* ── Out-of-Stock Substitute Recommendations (Task 1.5) ── */}
            {isOutOfStock && substitutes.length > 0 && (
              <div
                id="pdp-substitutes-section"
                className="mt-6 bg-amber-50/70 border border-amber-200 rounded-2xl p-4"
              >
                <div className="flex items-center gap-2 mb-3">
                  <RefreshCw className="w-4 h-4 text-amber-600" />
                  <h3 className="text-sm font-bold text-amber-900">Sản phẩm thay thế còn hàng</h3>
                </div>
                <Suspense fallback={<div className="h-32 bg-amber-100/50 rounded-xl animate-pulse" />}>
                  <div className="grid grid-cols-2 gap-3">
                    {substitutes.map((sub, idx) => (
                      <ProductCard
                        key={sub.id}
                        product={sub}
                        trackingSource={relatedSource === 'hybrid_ai' ? 'hybrid_ai' : 'content'}
                        surface="substitute"
                        requestId={relatedRequestId}
                        position={idx + 1}
                        reason="Sản phẩm thay thế tương tự"
                        onAddToCart={(p) => {
                          addToCart({
                            id: p.id,
                            name: p.name,
                            image: p.image,
                            price: p.discountPercentage > 0
                              ? p.unitPrice * (1 - p.discountPercentage / 100)
                              : p.unitPrice,
                            originalPrice: p.unitPrice,
                            category: p.category?.name || p.categoryName || 'Uncategorized',
                          });
                        }}
                      />
                    ))}
                  </div>
                </Suspense>
              </div>
            )}

            {/* ── Product Description ── */}
            <div className="mt-8 border-t border-gray-100 pt-6">
              <h3 className="text-lg font-bold text-gray-800 mb-3">Mô tả sản phẩm</h3>
              <div className={`text-sm text-gray-600 leading-relaxed whitespace-pre-line ${!descExpanded ? 'line-clamp-4' : ''}`}>
                {product.description || 'Đang cập nhật mô tả sản phẩm.'}
              </div>
              {product.description && product.description.length > 200 && (
                <button
                  onClick={() => setDescExpanded(!descExpanded)}
                  className="text-emerald-600 hover:text-emerald-700 text-sm font-semibold mt-2"
                >
                  {descExpanded ? 'Thu gọn' : 'Xem thêm'}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* ── Bought Together & Similar Products (Task 1.4) ── */}
        {boughtTogether.length > 0 && (
          <section id="pdp-bought-together-section" className="mt-16 pt-10 border-t border-gray-100">
            <h2 className="text-2xl font-bold text-gray-800 mb-6 flex items-center gap-2">
              <ShoppingCart className="w-6 h-6 text-amber-600" />
              Thường được mua cùng
            </h2>
            <Suspense fallback={
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="h-64 bg-gray-100 rounded-xl animate-pulse" />
                ))}
              </div>
            }>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                {boughtTogether.map((relProduct, idx) => (
                  <ProductCard
                    key={relProduct.id}
                    product={relProduct}
                    trackingSource="apriori"
                    surface="pdp"
                    requestId={relatedRequestId}
                    position={idx + 1}
                    reason={
                      relProduct.confidence >= 0.995
                        ? 'Hầu như luôn mua cùng'
                        : relProduct.confidence > 0
                          ? `${Math.round(relProduct.confidence * 100)}% đơn có món này cũng mua`
                          : 'Thường mua cùng'
                    }
                    reasonTooltip={
                      relProduct.confidence > 0
                        ? `Trong các đơn có "${product.name}", ${Math.round(relProduct.confidence * 100)}% có thêm sản phẩm này (độ tin cậy của luật kết hợp)`
                        : `Sản phẩm thường được mua cùng "${product.name}"`
                    }
                    onAddToCart={(p) => {
                      addToCart({
                        id: p.id,
                        name: p.name,
                        image: p.image,
                        price: p.discountPercentage > 0
                          ? p.unitPrice * (1 - p.discountPercentage / 100)
                          : p.unitPrice,
                        originalPrice: p.unitPrice,
                        category: p.category?.name || p.categoryName || 'Uncategorized',
                      });
                    }}
                  />
                ))}
              </div>
            </Suspense>
          </section>
        )}

        {similarProducts.length > 0 && (
          <section id="pdp-similar-section" className="mt-12 pt-10 border-t border-gray-100">
            <h2 className="text-2xl font-bold text-gray-800 mb-6 flex items-center gap-2">
              <Sparkles className="w-6 h-6 text-emerald-600" />
              Sản phẩm tương tự
            </h2>
            <Suspense fallback={
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="h-64 bg-gray-100 rounded-xl animate-pulse" />
                ))}
              </div>
            }>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                {similarProducts.map((relProduct, idx) => (
                  <ProductCard
                    key={relProduct.id}
                    product={relProduct}
                    trackingSource={relatedSource === 'hybrid_ai' ? 'hybrid_ai' : 'content'}
                    surface="pdp"
                    requestId={relatedRequestId}
                    position={idx + 1}
                    onAddToCart={(p) => {
                      addToCart({
                        id: p.id,
                        name: p.name,
                        image: p.image,
                        price: p.discountPercentage > 0
                          ? p.unitPrice * (1 - p.discountPercentage / 100)
                          : p.unitPrice,
                        originalPrice: p.unitPrice,
                        category: p.category?.name || p.categoryName || 'Uncategorized',
                      });
                    }}
                  />
                ))}
              </div>
            </Suspense>
          </section>
        )}

        {/* Fallback Related Products Section when /related fails or returns empty */}
        {boughtTogether.length === 0 && similarProducts.length === 0 && relatedProducts.length > 0 && (
          <section className="mt-16 pt-10 border-t border-gray-100">
            <h2 className="text-2xl font-bold text-gray-800 mb-6">Có thể bạn cũng thích</h2>
            <Suspense fallback={
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="h-64 bg-gray-100 rounded-xl animate-pulse" />
                ))}
              </div>
            }>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                {relatedProducts.map(relProduct => (
                  <ProductCard
                    key={relProduct.id}
                    product={relProduct}
                    surface="pdp"
                    onAddToCart={(p) => {
                      addToCart({
                        id: p.id,
                        name: p.name,
                        image: p.image,
                        price: p.discountPercentage > 0
                          ? p.unitPrice * (1 - p.discountPercentage / 100)
                          : p.unitPrice,
                        originalPrice: p.unitPrice,
                        category: p.category?.name || 'Uncategorized',
                      });
                    }}
                  />
                ))}
              </div>
            </Suspense>
          </section>
        )}
      </main>
      <Footer />
    </>
  );
}

// ── Batch Table Component ──────────────────────

function BatchTable({ batches, formatDate, storeName }) {
  if (batches.length === 0) {
    return (
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
        <div className="flex items-center gap-2 text-amber-700">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span className="text-sm font-medium">
            Sản phẩm hiện đang hết hàng tại chi nhánh này
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-gray-50 border border-gray-200 rounded-xl overflow-hidden">
      {/* Header */}
      <div className="px-4 py-3 bg-white border-b border-gray-100">
        <h3 className="text-sm font-bold text-gray-800 flex items-center gap-2">
          <Package className="w-4 h-4 text-emerald-600" />
          Các lô đang có tại {storeName || 'chi nhánh'}
        </h3>
      </div>

      {/* Batch Rows */}
      <div className="divide-y divide-gray-100">
        {batches.map((batch, index) => (
          <BatchRow
            key={batch.id}
            batch={batch}
            index={index}
            formatDate={formatDate}
          />
        ))}
      </div>

      {/* FEFO Notice */}
      <div className="px-4 py-2.5 bg-emerald-50 border-t border-emerald-100">
        <p className="text-xs text-emerald-700 flex items-center gap-1.5">
          <Leaf className="w-3.5 h-3.5" />
          Hệ thống tự động xuất lô cận hạn trước (FEFO)
        </p>
      </div>
    </div>
  );
}

// ── Batch Row Component ──────────────────────

function BatchRow({ batch, index, formatDate }) {
  const expiryStatus = getExpiryStatus(batch.expiryDate);

  return (
    <div className={`px-4 py-3 flex items-center justify-between ${index === 0 ? 'bg-emerald-50/50' : 'bg-white'}`}>
      <div className="flex items-center gap-3">
        {/* FEFO Priority Indicator */}
        <div className={`w-2 h-2 rounded-full shrink-0 ${expiryStatus.dotColor}`} />

        <div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-gray-800">
              Lô {batch.batchCode}
            </span>
            {index === 0 && (
              <span className="text-[10px] font-bold bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded-full">
                Xuất trước
              </span>
            )}
            {batch.promotionApplied === 'auto_fresh' && (
              <span className="text-[10px] font-bold bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full flex items-center gap-0.5">
                Giảm giá cận hạn
              </span>
            )}
          </div>

          {/* Expiry Date */}
          <div className="flex items-center gap-1.5 mt-0.5">
            <Clock className={`w-3 h-3 ${expiryStatus.iconColor}`} />
            <span className={`text-xs font-medium ${expiryStatus.textColor}`}>
              {batch.expiryDate
                ? `HSD: ${formatDate(batch.expiryDate)}`
                : 'Không có HSD'}
              {expiryStatus.label && ` · ${expiryStatus.label}`}
            </span>
          </div>
        </div>
      </div>

      {/* Quantity available */}
      <div className="text-right">
        <span className="text-sm font-bold text-gray-700">
          {batch.quantityAvailable}
        </span>
        <span className="text-xs text-gray-400 ml-1">sp</span>
      </div>
    </div>
  );
}

// ── Expiry Status Helper ──────────────────────

function getExpiryStatus(expiryDate) {
  if (!expiryDate) {
    return {
      dotColor: 'bg-gray-300',
      iconColor: 'text-gray-400',
      textColor: 'text-gray-500',
      label: null
    };
  }

  const now = new Date();
  const expiry = new Date(expiryDate);
  const diffDays = Math.ceil((expiry - now) / (1000 * 60 * 60 * 24));

  if (diffDays <= 0) {
    return {
      dotColor: 'bg-red-500',
      iconColor: 'text-red-500',
      textColor: 'text-red-600',
      label: 'Hết hạn'
    };
  }
  if (diffDays <= 7) {
    return {
      dotColor: 'bg-red-500',
      iconColor: 'text-red-500',
      textColor: 'text-red-600',
      label: `Còn ${diffDays} ngày`
    };
  }
  if (diffDays <= 30) {
    return {
      dotColor: 'bg-amber-400',
      iconColor: 'text-amber-500',
      textColor: 'text-amber-600',
      label: `Còn ${diffDays} ngày`
    };
  }
  return {
    dotColor: 'bg-emerald-500',
    iconColor: 'text-emerald-500',
    textColor: 'text-gray-500',
    label: null
  };
}
