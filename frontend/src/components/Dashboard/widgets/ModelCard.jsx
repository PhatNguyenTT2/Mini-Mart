import React from 'react';
import { Cpu, AlertCircle, CheckCircle2 } from 'lucide-react';

export const ModelCard = ({ data, loading }) => {
  const offlineMetrics = data?.offline_metrics || null;

  return (
    <div id="ai-model-card" className="bg-white rounded-xl shadow-sm p-6 border border-gray-100">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Cpu size={16} className="text-indigo-600" />
          <h3 className="text-sm font-semibold text-gray-800">Model Card (Hybrid Serving Runtime)</h3>
        </div>
        {data?.bundle_id && (
          <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
            bundle: {data.bundle_id}
          </span>
        )}
      </div>

      {loading ? (
        <div className="h-28 bg-gray-100 rounded-lg animate-pulse" />
      ) : !data ? (
        <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800 flex items-center gap-2">
          <AlertCircle size={15} className="shrink-0" />
          <span>Model Card chưa khả dụng (ai-service chưa phản hồi hoặc chưa sẵn sàng).</span>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="p-2.5 bg-gray-50 rounded-lg border border-gray-100">
              <div className="text-[10px] text-gray-500 uppercase">Model Version</div>
              <div className="text-xs font-semibold text-gray-800 mt-0.5 truncate" title={data.model_version}>
                {data.model_version}
              </div>
            </div>
            <div className="p-2.5 bg-gray-50 rounded-lg border border-gray-100">
              <div className="text-[10px] text-gray-500 uppercase">Bundle ID</div>
              <div className="text-xs font-mono font-bold text-indigo-700 mt-0.5 truncate">
                {data.bundle_id}
              </div>
            </div>
            <div className="p-2.5 bg-gray-50 rounded-lg border border-gray-100">
              <div className="text-[10px] text-gray-500 uppercase">Rule Weight (λ)</div>
              <div className="text-xs font-mono font-bold text-emerald-700 mt-0.5">
                {data.rule_weight_lambda}
              </div>
            </div>
            <div className="p-2.5 bg-gray-50 rounded-lg border border-gray-100">
              <div className="text-[10px] text-gray-500 uppercase">Items (Bundle)</div>
              <div className="text-xs font-bold text-gray-800 mt-0.5">
                {Number(data.num_items || 0).toLocaleString()}
              </div>
            </div>
            <div className="p-2.5 bg-gray-50 rounded-lg border border-gray-100">
              <div className="text-[10px] text-gray-500 uppercase">Users (Bundle)</div>
              <div className="text-xs font-bold text-gray-800 mt-0.5">
                {Number(data.num_users || 0).toLocaleString()}
              </div>
            </div>
            <div className="p-2.5 bg-gray-50 rounded-lg border border-gray-100">
              <div className="text-[10px] text-gray-500 uppercase">Store ID</div>
              <div className="text-xs font-bold text-gray-800 mt-0.5">#{data.store_id}</div>
            </div>
          </div>

          {data.dataset_id && (
            <div className="text-[11px] text-gray-500 font-mono bg-gray-50 px-3 py-1.5 rounded border border-gray-100 truncate" title={data.dataset_id}>
              dataset_id: {data.dataset_id}
            </div>
          )}

          {offlineMetrics ? (
            <div className="p-3 bg-emerald-50/60 border border-emerald-200 rounded-lg">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-emerald-800 flex items-center gap-1.5">
                  <CheckCircle2 size={14} />
                  Chỉ số Offline tham chiếu
                </span>
                {(offlineMetrics.source || offlineMetrics.commit) && (
                  <span className="text-[10px] font-mono text-emerald-700">
                    Nguồn: {offlineMetrics.source || offlineMetrics.commit}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {Object.entries(offlineMetrics)
                  .filter(([k]) => !['source', 'commit', 'file', 'note'].includes(k))
                  .map(([key, val]) => (
                    <div key={key} className="bg-white rounded px-2.5 py-1.5 border border-emerald-100">
                      <div className="text-[10px] text-gray-500">{key}</div>
                      <div className="text-xs font-mono font-semibold text-gray-800">
                        {typeof val === 'number' ? val.toFixed(4) : String(val)}
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          ) : (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600">
              Chưa cấu hình tệp chỉ số offline (<code className="font-mono text-slate-800">AI_MODEL_CARD_PATH</code>). Các chỉ số offline được nạp từ bảng kết quả luận văn khi cấu hình biến môi trường.
            </div>
          )}
        </div>
      )}
    </div>
  );
};
