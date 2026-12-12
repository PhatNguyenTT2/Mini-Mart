import React from 'react';
import { TrendingDown, Send, Eye, MousePointerClick, ShoppingCart, CreditCard } from 'lucide-react';

const STEPS = [
  { key: 'totalRecommended', label: 'Recommended', color: 'bg-gray-400', textColor: 'text-gray-700', icon: <Send size={16} /> },
  { key: 'totalHovered', label: 'Hovered', color: 'bg-indigo-400', textColor: 'text-indigo-700', icon: <Eye size={16} /> },
  { key: 'totalClicked', label: 'Clicked', color: 'bg-blue-500', textColor: 'text-blue-700', icon: <MousePointerClick size={16} /> },
  { key: 'totalAddedToCart', label: 'Added to Cart', color: 'bg-amber-500', textColor: 'text-amber-700', icon: <ShoppingCart size={16} /> },
  { key: 'totalPurchased', label: 'Purchased', color: 'bg-emerald-500', textColor: 'text-emerald-700', icon: <CreditCard size={16} /> },
];

const SIM_BADGE = {
  only: { text: 'Đang xem dữ liệu mô phỏng', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  include: { text: 'Đang gộp dữ liệu mô phỏng', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
};

export const ConversionFunnel = ({ data, loading, surface = 'all', simulatedMode = 'exclude' }) => {
  const funnel = data?.funnel || {};
  const rates = data?.rates || {};
  const bySurface = data?.bySurface || [];
  const simBadge = SIM_BADGE[simulatedMode] || null;

  const values = STEPS.map(s => funnel[s.key] || 0);
  const maxValue = Math.max(...values, 1);

  const rateLabels = [
    null,
    rates.hoverRate ? `${(rates.hoverRate * 100).toFixed(1)}% Hover` : null,
    rates.clickThroughRate ? `${(rates.clickThroughRate * 100).toFixed(1)}% CTR` : null,
    rates.addToCartRate ? `${(rates.addToCartRate * 100).toFixed(1)}% A2C` : null,
    rates.conversionRate ? `${(rates.conversionRate * 100).toFixed(1)}% CVR` : null,
  ];

  return (
    <div className="bg-white rounded-xl shadow-sm p-6">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-gray-800">Conversion Funnel</h3>
          <span className="px-2 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] font-mono">
            {surface === 'all' ? 'Tất cả vị trí' : surface}
          </span>
        </div>
        {simBadge && (
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${simBadge.cls}`}>
            {simBadge.text}
          </span>
        )}
      </div>

      {loading ? (
        <div className="space-y-4">
          {[1, 2, 3, 4].map(i => (
            <div key={i} className="h-10 bg-gray-100 rounded-lg animate-pulse" />
          ))}
        </div>
      ) : values.every(v => v === 0) ? (
        <div className="text-center py-8 text-gray-400">
          <p className="text-sm">No recommendation data yet</p>
        </div>
      ) : (
        <div className="space-y-3">
          {STEPS.map((step, idx) => {
            const value = values[idx];
            const width = maxValue > 0 ? Math.max((value / maxValue) * 100, 4) : 4;
            const rate = rateLabels[idx];

            return (
              <div key={step.key}>
                {idx > 0 && rate && (
                  <div className="flex items-center gap-1 text-xs text-gray-400 mb-1 ml-2">
                    <TrendingDown size={10} />
                    <span>{rate}</span>
                  </div>
                )}

                <div className="flex items-center gap-3">
                  <span className="text-base w-5 text-center">{step.icon}</span>
                  <div className="flex-1">
                    <div className="flex items-center justify-between mb-1">
                      <span className={`text-xs font-medium ${step.textColor}`}>{step.label}</span>
                      <span className="text-xs font-bold text-gray-700">{value.toLocaleString()}</span>
                    </div>
                    <div className="h-5 bg-gray-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full ${step.color} rounded-full transition-all duration-700`}
                        style={{ width: `${width}%` }}
                      />
                    </div>
                  </div>
                </div>
              </div>
            );
          })}

          {bySurface.length > 0 && (
            <div className="pt-3 mt-3 border-t border-gray-100">
              <div className="text-[11px] font-semibold text-gray-600 mb-2">Phễu theo vị trí hiển thị</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                {bySurface.map((row, i) => (
                  <div key={`${row.surface}-${row.source}-${i}`} className="flex items-center justify-between px-2 py-1 bg-gray-50 rounded border border-gray-100">
                    <span className="font-mono text-gray-700">
                      {row.surface} · <span className="text-indigo-700">{row.source}</span>
                    </span>
                    <span className="text-gray-600 font-medium">
                      {row.recommended}→{row.clicked}→{row.purchased} ({row.ctr != null ? `${(row.ctr * 100).toFixed(1)}%` : '—'})
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
