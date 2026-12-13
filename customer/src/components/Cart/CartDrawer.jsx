import { Fragment } from 'react';
import { Dialog, Transition } from '@headlessui/react';
import { X, ShoppingCart, Trash2, Plus, Minus, Sparkles } from 'lucide-react';
import { useCart } from '../../contexts/CartContext';
import { useStore } from '../../contexts/StoreContext';
import { Link, useNavigate } from 'react-router-dom';
import { useCartUpsell } from '../../hooks/useCartUpsell';
import chatFeedbackService from '../../services/chatFeedbackService';
import { formatRecommendationReason } from '../../utils/recommendationReason';

export const CartDrawer = () => {
  const { 
    cartItems, 
    addToCart,
    isCartOpen, 
    setIsCartOpen, 
    keepCartOpen, 
    resumeCartTimer,
    removeFromCart,
    updateQuantity,
    getCartTotal
  } = useCart();
  const { selectedStore } = useStore();
  const navigate = useNavigate();

  const { items: upsellItems, loading: upsellLoading } = useCartUpsell({
    storeId: selectedStore?.id,
    cartItems,
    enabled: isCartOpen && cartItems.length > 0,
    limit: 4
  });

  const handleQuickAddUpsell = (item, idx) => {
    const unitPrice = Number(item.unitPrice) || 0;
    const discountPct = Number(item.discountPercentage) || 0;
    const finalPrice = discountPct > 0 ? unitPrice * (1 - discountPct / 100) : unitPrice;
    addToCart({
      id: item.id,
      name: item.name,
      image: item.image,
      price: finalPrice,
      originalPrice: unitPrice,
      category: item.category?.name || item.categoryName || 'Uncategorized'
    }, 1);
    keepCartOpen();
    if (selectedStore?.id) {
      chatFeedbackService.trackAddToCart(item.id, selectedStore.id, item.source || 'hybrid_ai', {
        surface: 'cart',
        requestId: item.requestId || null,
        position: idx + 1
      });
    }
  };

  const formatVND = (amount) =>
    new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(amount);

  const handleCheckout = () => {
    setIsCartOpen(false);
    navigate('/checkout');
  };

  return (
    <Transition.Root show={isCartOpen} as={Fragment}>
      <Dialog 
        as="div" 
        className="relative z-50" 
        onClose={setIsCartOpen}
      >
        <Transition.Child
          as={Fragment}
          enter="ease-in-out duration-500"
          enterFrom="opacity-0"
          enterTo="opacity-100"
          leave="ease-in-out duration-500"
          leaveFrom="opacity-100"
          leaveTo="opacity-0"
        >
          <div className="fixed inset-0 bg-gray-900/50 backdrop-blur-sm transition-opacity" />
        </Transition.Child>

        <div className="fixed inset-0 overflow-hidden">
          <div className="absolute inset-0 overflow-hidden">
            <div className="pointer-events-none fixed inset-y-0 right-0 flex max-w-full pl-10">
              <Transition.Child
                as={Fragment}
                enter="transform transition ease-in-out duration-500 sm:duration-700"
                enterFrom="translate-x-full"
                enterTo="translate-x-0"
                leave="transform transition ease-in-out duration-500 sm:duration-700"
                leaveFrom="translate-x-0"
                leaveTo="translate-x-full"
              >
                <Dialog.Panel 
                  className="pointer-events-auto w-screen max-w-md"
                  onMouseEnter={keepCartOpen}
                  onMouseLeave={resumeCartTimer}
                >
                  <div className="flex h-full flex-col bg-white shadow-2xl">
                    <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
                      <div className="flex items-start justify-between">
                        <Dialog.Title className="text-lg font-bold text-gray-900 flex items-center gap-2">
                          <ShoppingCart className="w-5 h-5 text-emerald-600" />
                          Giỏ hàng
                        </Dialog.Title>
                        <div className="ml-3 flex h-7 items-center">
                          <button
                            type="button"
                            className="relative -m-2 p-2 text-gray-400 hover:text-gray-500"
                            onClick={() => setIsCartOpen(false)}
                          >
                            <span className="absolute -inset-0.5" />
                            <span className="sr-only">Đóng giỏ hàng</span>
                            <X className="h-6 w-6" aria-hidden="true" />
                          </button>
                        </div>
                      </div>

                      <div className="mt-8">
                        <div className="flow-root">
                          {cartItems.length === 0 ? (
                            <div className="text-center py-12">
                              <div className="w-20 h-20 bg-gray-50 rounded-full flex items-center justify-center mx-auto mb-4">
                                <ShoppingCart className="h-10 w-10 text-gray-300" />
                              </div>
                              <h3 className="text-sm font-medium text-gray-900">Giỏ hàng đang trống</h3>
                              <p className="mt-1 text-sm text-gray-500">
                                Hãy thêm sản phẩm vào giỏ hàng của bạn!
                              </p>
                              <div className="mt-6">
                                <button
                                  type="button"
                                  onClick={() => setIsCartOpen(false)}
                                  className="text-sm font-medium text-emerald-600 hover:text-emerald-500"
                                >
                                  Tiếp tục mua sắm &rarr;
                                </button>
                              </div>
                            </div>
                          ) : (
                            <ul role="list" className="-my-6 divide-y divide-gray-100">
                              {cartItems.map((item) => (
                                <li key={item.id} className="flex py-6 group">
                                  <div className="h-24 w-24 flex-shrink-0 overflow-hidden rounded-xl border border-gray-100 bg-gray-50 p-2 flex items-center justify-center">
                                    {item.image ? (
                                      <img
                                        src={item.image}
                                        alt={item.name}
                                        className="h-full w-full object-contain object-center mix-blend-multiply"
                                        onError={(e) => {
                                          e.currentTarget.style.display = 'none';
                                          if (e.currentTarget.nextElementSibling) {
                                            e.currentTarget.nextElementSibling.style.display = 'flex';
                                          }
                                        }}
                                      />
                                    ) : null}
                                    <div
                                      className="h-full w-full items-center justify-center text-gray-300"
                                      style={{ display: item.image ? 'none' : 'flex' }}
                                    >
                                      <ShoppingCart className="w-8 h-8" />
                                    </div>
                                  </div>

                                  <div className="ml-4 flex flex-1 flex-col">
                                    <div>
                                      <div className="flex justify-between text-base font-medium text-gray-900">
                                        <h3 className="line-clamp-2 text-sm">
                                          <Link to={`/product/${item.id}`} onClick={() => setIsCartOpen(false)} className="hover:text-emerald-600">
                                            {item.name}
                                          </Link>
                                        </h3>
                                        <p className="ml-4 whitespace-nowrap text-emerald-600 font-bold text-sm">
                                          {formatVND(item.price * item.quantity)}
                                        </p>
                                      </div>
                                    </div>
                                    <div className="flex flex-1 items-end justify-between text-sm">
                                      <div className="flex items-center gap-2 bg-gray-50 rounded-lg p-1 border border-gray-100">
                                        <button 
                                          type="button"
                                          onClick={() => updateQuantity(item.id, item.quantity - 1)}
                                          className="w-6 h-6 flex items-center justify-center text-gray-500 hover:text-emerald-600 hover:bg-white rounded shadow-sm transition-all disabled:opacity-50"
                                          disabled={item.quantity <= 1}
                                        >
                                          <Minus className="w-3 h-3" />
                                        </button>
                                        <span className="w-6 text-center font-semibold text-gray-700 text-xs">{item.quantity}</span>
                                        <button 
                                          type="button"
                                          onClick={() => updateQuantity(item.id, item.quantity + 1)}
                                          className="w-6 h-6 flex items-center justify-center text-gray-500 hover:text-emerald-600 hover:bg-white rounded shadow-sm transition-all"
                                        >
                                          <Plus className="w-3 h-3" />
                                        </button>
                                      </div>

                                      <div className="flex">
                                        <button
                                          type="button"
                                          onClick={() => removeFromCart(item.id)}
                                          className="font-medium text-red-500 hover:text-red-600 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity"
                                        >
                                          <Trash2 className="w-4 h-4" />
                                          <span className="sr-only">Xóa</span>
                                        </button>
                                      </div>
                                    </div>
                                  </div>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>

                        {/* ── Cart Upsell inside Drawer (Task 1.6) ── */}
                        {cartItems.length > 0 && (upsellLoading || upsellItems.length > 0) && (
                          <div id="cart-drawer-upsell" className="mt-8 pt-5 border-t border-gray-100">
                            <h3 className="text-sm font-bold text-gray-800 flex items-center gap-1.5 mb-3">
                              <Sparkles className="w-4 h-4 text-emerald-600" />
                              Mua thêm cho trọn bữa
                            </h3>
                            {upsellLoading && upsellItems.length === 0 ? (
                              <div className="space-y-2">
                                {Array.from({ length: 2 }).map((_, i) => (
                                  <div key={i} className="h-14 bg-gray-100 rounded-xl animate-pulse" />
                                ))}
                              </div>
                            ) : (
                              <div className="space-y-2.5">
                                {upsellItems.map((item, idx) => {
                                  const reasonText = formatRecommendationReason(item.reason, item.reasonProductName);
                                  const unitPrice = Number(item.unitPrice) || 0;
                                  const discountPct = Number(item.discountPercentage) || 0;
                                  const finalPrice = discountPct > 0 ? unitPrice * (1 - discountPct / 100) : unitPrice;
                                  const linkParams = new URLSearchParams({
                                    ref: 'chat',
                                    src: item.source || 'hybrid_ai',
                                    surface: 'cart',
                                    pos: String(idx + 1)
                                  });
                                  if (item.requestId) linkParams.set('rid', item.requestId);
                                  const detailUrl = `/product/${item.id}?${linkParams.toString()}`;
                                  const handleUpsellClick = () => {
                                    if (selectedStore?.id) {
                                      chatFeedbackService.trackClick(item.id, selectedStore.id, item.source || 'hybrid_ai', {
                                        surface: 'cart',
                                        requestId: item.requestId || null,
                                        position: idx + 1
                                      });
                                    }
                                    setIsCartOpen(false);
                                  };
                                  return (
                                    <div
                                      key={item.id}
                                      className="flex items-center gap-2.5 p-2 rounded-xl border border-gray-100 bg-gray-50/60 hover:border-emerald-200 transition-colors"
                                    >
                                      <Link
                                        to={detailUrl}
                                        onClick={handleUpsellClick}
                                        className="w-11 h-11 flex-shrink-0 rounded-lg bg-white border border-gray-100 flex items-center justify-center overflow-hidden"
                                      >
                                        {item.image ? (
                                          <img
                                            src={item.image}
                                            alt={item.name}
                                            className="w-full h-full object-contain"
                                            onError={(e) => {
                                              e.currentTarget.style.display = 'none';
                                              if (e.currentTarget.nextElementSibling) {
                                                e.currentTarget.nextElementSibling.style.display = 'flex';
                                              }
                                            }}
                                          />
                                        ) : null}
                                        <div
                                          className="w-full h-full items-center justify-center text-gray-300"
                                          style={{ display: item.image ? 'none' : 'flex' }}
                                        >
                                          <ShoppingCart className="w-4 h-4" />
                                        </div>
                                      </Link>
                                      <div className="flex-1 min-w-0">
                                        {reasonText && (
                                          <p className="text-[10px] font-medium text-emerald-700 truncate">{reasonText}</p>
                                        )}
                                        <Link
                                          to={detailUrl}
                                          onClick={handleUpsellClick}
                                          className="text-xs font-semibold text-gray-800 hover:text-emerald-600 line-clamp-1"
                                        >
                                          {item.name}
                                        </Link>
                                        <p className="text-xs font-bold text-emerald-600">{formatVND(finalPrice)}</p>
                                      </div>
                                      <button
                                        type="button"
                                        onClick={() => handleQuickAddUpsell(item, idx)}
                                        className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-600 hover:text-white text-xs font-semibold border border-emerald-200 transition-colors flex-shrink-0"
                                      >
                                        <Plus className="w-3.5 h-3.5" />
                                        Thêm
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {cartItems.length > 0 && (
                      <div className="border-t border-gray-100 bg-gray-50 px-4 py-6 sm:px-6">
                        <div className="flex justify-between text-base font-bold text-gray-900 mb-4">
                          <p>Tạm tính</p>
                          <p className="text-emerald-600 text-xl">{formatVND(getCartTotal())}</p>
                        </div>
                        <p className="mt-0.5 text-sm text-gray-500 mb-6">
                          Phí giao hàng và ưu đãi được tính ở bước thanh toán.
                        </p>
                        <div className="grid grid-cols-2 gap-4">
                          <button
                            type="button"
                            onClick={() => {
                              setIsCartOpen(false);
                              navigate('/cart');
                            }}
                            className="flex items-center justify-center rounded-xl border border-emerald-500 bg-white px-6 py-3 text-sm font-semibold text-emerald-600 shadow-sm hover:bg-emerald-50 transition-colors"
                          >
                            Xem giỏ hàng
                          </button>
                          <button
                            type="button"
                            onClick={handleCheckout}
                            className="flex items-center justify-center rounded-xl border border-transparent bg-emerald-500 px-6 py-3 text-sm font-semibold text-white shadow-sm shadow-emerald-200 hover:bg-emerald-600 transition-colors"
                          >
                            Thanh toán
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </Dialog.Panel>
              </Transition.Child>
            </div>
          </div>
        </div>
      </Dialog>
    </Transition.Root>
  );
};
