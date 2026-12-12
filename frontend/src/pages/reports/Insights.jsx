import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Chart, registerables } from 'chart.js'
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Download,
  Gift,
  Info,
  PackagePlus,
  RefreshCw,
  ShoppingCart,
  Tag,
  TrendingUp
} from 'lucide-react'
import { Breadcrumb } from '../../components/Breadcrumb'
import insightsService from '../../services/insightsService'

Chart.register(...registerables)

const VALID_TABS = new Set(['reorder', 'trends', 'combos'])

function formatVnd(value) {
  return `${new Intl.NumberFormat('vi-VN').format(Math.round(Number(value || 0)))} ₫`
}

function formatDateVi(isoDate) {
  if (!isoDate || typeof isoDate !== 'string') return 'N/A'
  const clean = isoDate.slice(0, 10)
  const parts = clean.split('-')
  if (parts.length !== 3) return clean
  return `${parts[2]}/${parts[1]}/${parts[0]}`
}

function formatPValue(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '1.0000'
  const num = Number(val)
  if (num > 0 && num < 0.0001) return num.toExponential(2)
  return num.toFixed(4)
}

function escapeCsvField(val) {
  const str = String(val ?? '')
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function exportReorderCsv(items, meta) {
  const headers = [
    'Ma_SP',
    'Ten_SP',
    'Danh_muc',
    'Trang_thai',
    'Ton_hien_tai',
    'Du_bao_tuan',
    'Ton_an_toan',
    'Diem_dat_lai',
    'SL_can_nhap',
    'So_ngay_phu_con_lai',
    'Chi_phi_du_kien_VND',
    'Du_lieu_ban_den',
    'Ton_kho_ngay'
  ]
  const rows = items.map((item) => [
    item.productId,
    item.productName,
    item.categoryName,
    item.status === 'out_of_stock' ? 'Het hang' : 'Sap thieu',
    item.currentStock,
    item.forecastWeekly,
    item.safetyStock,
    item.reorderPoint,
    item.needToOrder,
    item.daysOfCover ?? '',
    item.estimatedCost,
    meta?.asOfSales || '',
    meta?.asOfInventory || ''
  ])
  const csv = [headers, ...rows]
    .map((row) => row.map(escapeCsvField).join(','))
    .join('\r\n')
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `de-xuat-nhap-hang-${meta?.asOfInventory || 'store-1'}.csv`
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

const CategoryTrendsBarChart = ({ categories }) => {
  const canvasRef = useRef(null)
  const chartRef = useRef(null)

  const topActive = useMemo(() => {
    return [...(categories || [])]
      .filter((c) => (c.last4wUnits || 0) + (c.prev4wUnits || 0) > 0)
      .sort((a, b) => (b.last4wUnits + b.prev4wUnits) - (a.last4wUnits + a.prev4wUnits))
      .slice(0, 12)
  }, [categories])

  useEffect(() => {
    if (!canvasRef.current || topActive.length === 0) return
    if (chartRef.current) {
      chartRef.current.destroy()
    }
    const ctx = canvasRef.current.getContext('2d')
    chartRef.current = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: topActive.map((c) => c.categoryName),
        datasets: [
          {
            label: '4 tuần trước',
            data: topActive.map((c) => c.prev4wUnits),
            backgroundColor: 'rgba(148, 163, 184, 0.7)',
            borderColor: '#64748b',
            borderWidth: 1,
            borderRadius: 4
          },
          {
            label: '4 tuần gần nhất',
            data: topActive.map((c) => c.last4wUnits),
            backgroundColor: 'rgba(37, 99, 235, 0.78)',
            borderColor: '#2563eb',
            borderWidth: 1,
            borderRadius: 4
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'top' }
        },
        scales: {
          y: { beginAtZero: true, title: { display: true, text: 'Số lượng bán (đơn vị)' } }
        }
      }
    })
    return () => {
      if (chartRef.current) {
        chartRef.current.destroy()
      }
    }
  }, [topActive])

  if (topActive.length === 0) {
    return (
      <div className="text-sm text-gray-500 py-8 text-center">
        Không có dữ liệu bán hàng trong 8 tuần hoàn chỉnh gần nhất.
      </div>
    )
  }

  return (
    <div className="h-72 w-full">
      <canvas ref={canvasRef} />
    </div>
  )
}

export const StoreInsights = () => {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const urlTab = searchParams.get('tab')
  const activeTab = VALID_TABS.has(urlTab) ? urlTab : 'reorder'

  const [reorderData, setReorderData] = useState(null)
  const [trendsData, setTrendsData] = useState(null)
  const [combosData, setCombosData] = useState(null)

  const [loadingTab, setLoadingTab] = useState(false)
  const [errorMsg, setErrorMsg] = useState(null)
  const [statusFilter, setStatusFilter] = useState('all')
  const [searchText, setSearchText] = useState('')

  // Modal state for T6 single-batch discount
  const [selectedBatch, setSelectedBatch] = useState(null)
  const [discountInput, setDiscountInput] = useState('20')
  const [discountBusy, setDiscountBusy] = useState(false)
  const [toastMsg, setToastMsg] = useState(null)

  const breadcrumbItems = [
    { label: 'Dashboard', href: '/dashboard' },
    { label: 'Reports', href: '/reports/inventory' },
    { label: 'Gợi ý cửa hàng', href: '/reports/insights' }
  ]

  const setActiveTab = (tab) => {
    setSearchParams({ tab }, { replace: true })
  }

  const loadTabData = async (tab, force = false) => {
    try {
      setLoadingTab(true)
      setErrorMsg(null)
      if (tab === 'reorder' && (force || !reorderData)) {
        const res = await insightsService.getReorderInsights({ limit: 50 })
        setReorderData(res)
      } else if (tab === 'trends' && (force || !trendsData)) {
        const res = await insightsService.getTrendsInsights()
        setTrendsData(res)
      } else if (tab === 'combos' && (force || !combosData)) {
        const res = await insightsService.getComboInsights({ limit: 20 })
        setCombosData(res)
      }
    } catch (err) {
      const serverMsg = err?.response?.data?.error || err?.response?.data?.message || err.message
      setErrorMsg(serverMsg || 'Không thể tải dữ liệu Gợi ý cửa hàng.')
    } finally {
      setLoadingTab(false)
    }
  }

  useEffect(() => {
    loadTabData(activeTab)
  }, [activeTab])

  const activeMeta = useMemo(() => {
    const src = activeTab === 'reorder'
      ? reorderData
      : activeTab === 'trends'
        ? trendsData
        : combosData
    if (!src) return null
    return {
      asOfSales: src.asOfSales || src.windowMeta?.as_of_sales,
      asOfInventory: src.asOfInventory,
      excludedTrapOrders: src.windowMeta?.excluded_trap_orders,
      organicOrders: src.windowMeta?.organic_orders,
      firstWeek: src.windowMeta?.first_complete_week,
      lastWeek: src.windowMeta?.last_complete_week
    }
  }, [activeTab, reorderData, trendsData, combosData])

  const filteredReorderItems = useMemo(() => {
    const items = reorderData?.items || []
    const q = searchText.trim().toLowerCase()
    return items.filter((item) => {
      if (statusFilter === 'oos' && item.status !== 'out_of_stock') return false
      if (statusFilter === 'low' && item.status !== 'low_stock') return false
      if (!q) return true
      return (
        String(item.productId).includes(q)
        || (item.productName || '').toLowerCase().includes(q)
        || (item.categoryName || '').toLowerCase().includes(q)
      )
    })
  }, [reorderData, statusFilter, searchText])

  const openDiscountModal = (batch) => {
    setSelectedBatch(batch)
    setDiscountInput(String(batch.recommendedDiscount ?? 20))
    setToastMsg(null)
  }

  const handleConfirmBatchDiscount = async (e) => {
    e.preventDefault()
    if (!selectedBatch) return
    const pct = Number(discountInput)
    if (!Number.isFinite(pct) || pct < 0 || pct > 70) {
      setErrorMsg('Mức giảm giá phải từ 0% đến 70%.')
      return
    }
    try {
      setDiscountBusy(true)
      setErrorMsg(null)
      const updated = await insightsService.applyBatchDiscount(selectedBatch.batchId, pct)
      setToastMsg(
        `Đã cập nhật giảm giá ${updated.discountPercentage}% cho riêng Lô #${updated.batchId} (${selectedBatch.productName}).`
      )
      setSelectedBatch(null)
      await loadTabData('trends', true)
    } catch (err) {
      const serverMsg = err?.response?.data?.error || err?.response?.data?.message || err.message
      setErrorMsg(serverMsg || 'Không thể cập nhật giảm giá cho lô hàng.')
    } finally {
      setDiscountBusy(false)
    }
  }

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <Breadcrumb items={breadcrumbItems} />

      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Gợi ý thông minh cho cửa hàng</h1>
          <p className="text-sm text-gray-600 mt-1">
            Phân tích dự báo nhu cầu theo danh mục, kiểm định xu hướng Holm-Bonferroni, rủi ro lô cận hạn và combo mua kèm từ đơn hàng organic.
          </p>
        </div>
        <button
          type="button"
          onClick={() => loadTabData(activeTab, true)}
          disabled={loadingTab}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-gray-300 bg-white text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw size={16} className={loadingTab ? 'animate-spin' : ''} />
          Làm mới dữ liệu
        </button>
      </div>

      {/* T5 + T2 Dual reference date banner */}
      {activeMeta && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 bg-blue-50 border border-blue-200 rounded-xl p-4 text-sm">
          <div className="flex items-start gap-2.5 text-blue-900">
            <CalendarClock size={18} className="mt-0.5 text-blue-600 flex-shrink-0" />
            <div>
              <div className="font-semibold">
                Dữ liệu bán hàng (đơn organic TRAIN): đến {formatDateVi(activeMeta.asOfSales)}
              </div>
              <div className="text-xs text-blue-800 mt-0.5">
                Chuỗi tuần hoàn chỉnh {formatDateVi(activeMeta.firstWeek)} – {formatDateVi(activeMeta.lastWeek)}
                {' · '}Đã loại {activeMeta.excludedTrapOrders ?? 750} đơn <code className="bg-blue-100 px-1 rounded">semantic_trap</code> và đơn demo.
              </div>
            </div>
          </div>
          <div className="flex items-start gap-2.5 text-emerald-900">
            <CheckCircle2 size={18} className="mt-0.5 text-emerald-600 flex-shrink-0" />
            <div>
              <div className="font-semibold">
                Dữ liệu tồn kho &amp; hạn sử dụng lô hàng: cập nhật ngày {formatDateVi(activeMeta.asOfInventory)}
              </div>
              <div className="text-xs text-emerald-800 mt-0.5">
                Đếm ngược hạn sử dụng (0–21 ngày) và tồn kho hiện hành được tính theo mốc ngày hiện tại.
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-gray-200 pb-2">
        <button
          type="button"
          onClick={() => setActiveTab('reorder')}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
            activeTab === 'reorder'
              ? 'bg-blue-600 text-white'
              : 'bg-white text-gray-700 hover:bg-gray-100 border border-gray-200'
          }`}
        >
          <PackagePlus size={16} />
          Đề xuất nhập hàng
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('trends')}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
            activeTab === 'trends'
              ? 'bg-blue-600 text-white'
              : 'bg-white text-gray-700 hover:bg-gray-100 border border-gray-200'
          }`}
        >
          <TrendingUp size={16} />
          Xu hướng &amp; Rủi ro
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('combos')}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
            activeTab === 'combos'
              ? 'bg-blue-600 text-white'
              : 'bg-white text-gray-700 hover:bg-gray-100 border border-gray-200'
          }`}
        >
          <Gift size={16} />
          Gợi ý Combo
        </button>
      </div>

      {toastMsg && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 px-4 py-3 rounded-lg flex items-center justify-between text-sm">
          <span>{toastMsg}</span>
          <button type="button" onClick={() => setToastMsg(null)} className="text-emerald-700 font-semibold ml-4">
            Đóng
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="bg-red-50 border border-red-200 text-red-800 px-4 py-3 rounded-lg text-sm flex items-center gap-2">
          <AlertTriangle size={16} className="flex-shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {loadingTab && (
        <div className="bg-white rounded-xl border border-gray-200 p-10 text-center text-gray-500 text-sm">
          Đang tải dữ liệu phân tích từ AI Insights Service...
        </div>
      )}

      {/* TAB 1: REORDER */}
      {!loadingTab && activeTab === 'reorder' && reorderData && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            <div className="bg-white border border-gray-200 rounded-xl p-4">
              <div className="text-xs text-gray-500">Tổng SKU cần nhập</div>
              <div className="text-2xl font-bold text-gray-900 mt-1">
                {reorderData.summary?.totalNeedingReorder ?? 0}
              </div>
            </div>
            <div className="bg-red-50 border border-red-200 rounded-xl p-4">
              <div className="text-xs text-red-700">Đang hết hàng (OOS)</div>
              <div className="text-2xl font-bold text-red-700 mt-1">
                {reorderData.summary?.outOfStockCount ?? 0}
              </div>
            </div>
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
              <div className="text-xs text-amber-800">Sắp thiếu hàng</div>
              <div className="text-2xl font-bold text-amber-700 mt-1">
                {reorderData.summary?.lowStockCount ?? 0}
              </div>
            </div>
            <div className="bg-white border border-gray-200 rounded-xl p-4">
              <div className="text-xs text-gray-500">Tổng SL cần đặt</div>
              <div className="text-2xl font-bold text-gray-900 mt-1">
                {(reorderData.summary?.totalUnitsToOrder ?? 0).toLocaleString('vi-VN')}
              </div>
            </div>
            <div className="bg-white border border-gray-200 rounded-xl p-4">
              <div className="text-xs text-gray-500">Chi phí vốn dự kiến</div>
              <div className="text-lg font-bold text-blue-700 mt-1">
                {formatVnd(reorderData.summary?.estimatedCost)}
              </div>
            </div>
          </div>

          {(reorderData.summary?.outOfStockNoForecastCount || 0) > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 text-sm text-amber-900 flex items-center gap-2.5">
              <Info size={17} className="text-amber-600 flex-shrink-0" />
              <span>
                <strong>{reorderData.summary.outOfStockNoForecastCount}</strong> SP hết hàng nhưng danh mục không có bán trong tuần gần nhất. Không đề xuất nhập tự động.
              </span>
            </div>
          )}

          <div className="bg-white border border-gray-200 rounded-xl p-4 flex flex-col md:flex-row gap-3 md:items-center md:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Tìm mã SP, tên hoặc danh mục..."
                className="px-3 py-1.5 border border-gray-300 rounded-lg text-sm w-64"
              />
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white"
              >
                <option value="all">Tất cả ({reorderData.items?.length || 0})</option>
                <option value="oos">Chỉ Hết hàng</option>
                <option value="low">Chỉ Sắp thiếu</option>
              </select>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => exportReorderCsv(filteredReorderItems, reorderData)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                <Download size={15} />
                Xuất CSV đề xuất
              </button>
              <button
                type="button"
                onClick={() => navigate('/inventory/purchase-orders')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700"
              >
                <ShoppingCart size={15} />
                Mở Đơn đặt hàng
              </button>
            </div>
          </div>

          <div className="bg-white border border-gray-200 rounded-xl overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="bg-gray-50 text-gray-600 text-xs uppercase border-b border-gray-200">
                <tr>
                  <th className="px-4 py-3">Sản phẩm</th>
                  <th className="px-4 py-3">Trạng thái</th>
                  <th className="px-4 py-3 text-right">Tồn hiện tại</th>
                  <th className="px-4 py-3 text-right">Dự báo/tuần</th>
                  <th className="px-4 py-3 text-right">Tồn an toàn</th>
                  <th className="px-4 py-3 text-right">Điểm đặt lại</th>
                  <th className="px-4 py-3 text-right">Cần nhập</th>
                  <th className="px-4 py-3 text-right">Ngày phủ</th>
                  <th className="px-4 py-3 text-right">Chi phí dự kiến</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredReorderItems.map((item) => (
                  <tr key={item.productId} className="hover:bg-gray-50">
                    <td className="px-4 py-3">
                      <div className="font-medium text-gray-900">#{item.productId} · {item.productName}</div>
                      <div className="text-xs text-gray-500">{item.categoryName} · {item.selectedMethod}</div>
                    </td>
                    <td className="px-4 py-3">
                      {item.status === 'out_of_stock' ? (
                        <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-700">
                          Hết hàng
                        </span>
                      ) : (
                        <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">
                          Sắp thiếu
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-medium">{item.currentStock}</td>
                    <td className="px-4 py-3 text-right">{item.forecastWeekly}</td>
                    <td className="px-4 py-3 text-right text-gray-600">{item.safetyStock}</td>
                    <td className="px-4 py-3 text-right font-medium">{item.reorderPoint}</td>
                    <td className="px-4 py-3 text-right font-bold text-blue-700">{item.needToOrder}</td>
                    <td className="px-4 py-3 text-right text-gray-600">
                      {item.daysOfCover !== null ? `${item.daysOfCover} ngày` : '—'}
                    </td>
                    <td className="px-4 py-3 text-right font-medium">{formatVnd(item.estimatedCost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: TRENDS & INVENTORY RISKS */}
      {!loadingTab && activeTab === 'trends' && trendsData && (
        <div className="space-y-6">
          {/* T4 Holm summary notice */}
          {!trendsData.summary?.hasSignificantTrends && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-sm text-amber-900 flex items-start gap-2.5">
              <Info size={18} className="mt-0.5 text-amber-600 flex-shrink-0" />
              <div>
                <div className="font-semibold">
                  Không có danh mục nào thay đổi có ý nghĩa thống kê trong 4 tuần gần nhất
                </div>
                <div className="text-xs text-amber-800 mt-0.5">
                  Kiểm định hiệu chỉnh đa bội Holm-Bonferroni trên toàn bộ {trendsData.summary?.totalCategories || 54} danh mục ở ngưỡng α = 0,05 và |% thay đổi| ≥ 15%.
                </div>
              </div>
            </div>
          )}

          <div className="bg-white border border-gray-200 rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <h2 className="text-base font-semibold text-gray-900">
                Xu hướng nhu cầu theo danh mục (4 tuần gần nhất vs 4 tuần trước)
              </h2>
              <span className="text-xs text-gray-500">
                Tăng: {trendsData.summary?.risingCount || 0} · Giảm: {trendsData.summary?.decliningCount || 0} · Ổn định: {trendsData.summary?.stableCount || 0}
              </span>
            </div>
            <CategoryTrendsBarChart categories={trendsData.categories} />
          </div>

          <div className="bg-white border border-gray-200 rounded-xl overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="bg-gray-50 text-gray-600 text-xs uppercase border-b border-gray-200">
                <tr>
                  <th className="px-4 py-3">Danh mục</th>
                  <th className="px-4 py-3 text-right">4 tuần trước</th>
                  <th className="px-4 py-3 text-right">4 tuần gần nhất</th>
                  <th className="px-4 py-3 text-right">% Thay đổi</th>
                  <th className="px-4 py-3 text-right">p-value</th>
                  <th className="px-4 py-3 text-right">p-value (Holm)</th>
                  <th className="px-4 py-3">Kết luận (Holm)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {(trendsData.categories || []).slice(0, 25).map((cat) => (
                  <tr key={cat.categoryId} className="hover:bg-gray-50">
                    <td className="px-4 py-2.5 font-medium text-gray-900">{cat.categoryName}</td>
                    <td className="px-4 py-2.5 text-right">{cat.prev4wUnits}</td>
                    <td className="px-4 py-2.5 text-right">{cat.last4wUnits}</td>
                    <td className="px-4 py-2.5 text-right font-mono">
                      {cat.trendNote === 'new' || cat.pctChange === null || cat.pctChange === undefined
                        ? `Mới xuất hiện (0 → ${cat.last4wUnits})`
                        : `${cat.pctChange >= 0 ? '+' : ''}${(cat.pctChange * 100).toFixed(1)}%`}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-gray-600">{formatPValue(cat.pValue)}</td>
                    <td className="px-4 py-2.5 text-right font-mono font-medium text-gray-900">{formatPValue(cat.pHolm)}</td>
                    <td className="px-4 py-2.5">
                      {cat.trend === 'rising' && (
                        <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-700">
                          Tăng
                        </span>
                      )}
                      {cat.trend === 'declining' && (
                        <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-700">
                          Giảm
                        </span>
                      )}
                      {cat.trend === 'stable' && (
                        <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-700">
                          Ổn định
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="px-4 py-2.5 bg-gray-50 border-t border-gray-200 text-xs text-gray-600">
              Ghi chú: Dữ liệu benchmark luân phiên danh mục theo tuần nên nhiều danh mục chuyển 0 ↔ N.
            </div>
          </div>

          {/* Expiring Batches (T5 anchored at asOfInventory + T6 per-batch discount) */}
          <div className="bg-white border border-gray-200 rounded-xl p-5 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <h2 className="text-base font-semibold text-gray-900">
                Lô hàng sắp hết hạn (0–21 ngày tính từ {formatDateVi(trendsData.asOfInventory)})
              </h2>
              <span className="text-xs text-gray-500">
                Tổng {trendsData.expiringBatches?.length || 0} lô cần xử lý
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="bg-gray-50 text-gray-600 text-xs uppercase border-b border-gray-200">
                  <tr>
                    <th className="px-3 py-2.5">Lô hàng</th>
                    <th className="px-3 py-2.5">Sản phẩm</th>
                    <th className="px-3 py-2.5 text-right">SL lô</th>
                    <th className="px-3 py-2.5">HSD</th>
                    <th className="px-3 py-2.5 text-right">Giảm hiện tại</th>
                    <th className="px-3 py-2.5 text-right">Đề xuất</th>
                    <th className="px-3 py-2.5 text-right">Giá trị rủi ro</th>
                    <th className="px-3 py-2.5 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {(trendsData.expiringBatches || []).slice(0, 30).map((batch) => (
                    <tr key={batch.batchId} className="hover:bg-gray-50">
                      <td className="px-3 py-2.5 font-mono text-gray-800">#{batch.batchId}</td>
                      <td className="px-3 py-2.5">
                        <div className="font-medium text-gray-900">{batch.productName}</div>
                        <div className="text-xs text-gray-500">SP #{batch.productId} · {batch.categoryName}</div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-medium">{batch.quantity}</td>
                      <td className="px-3 py-2.5">
                        <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-semibold ${
                          batch.daysToExpiry <= 7
                            ? 'bg-red-100 text-red-700'
                            : batch.daysToExpiry <= 14
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-yellow-100 text-yellow-800'
                        }`}>
                          {formatDateVi(batch.expiryDate)} (còn {batch.daysToExpiry}d)
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right">{batch.currentDiscountPercentage}%</td>
                      <td className="px-3 py-2.5 text-right font-semibold text-blue-700">{batch.recommendedDiscount}%</td>
                      <td className="px-3 py-2.5 text-right">{formatVnd(batch.atRiskValue)}</td>
                      <td className="px-3 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => openDiscountModal(batch)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-blue-50 text-blue-700 hover:bg-blue-100 text-xs font-semibold"
                        >
                          <Tag size={13} />
                          Áp dụng giảm giá lô
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Slow Movers */}
          <div className="bg-white border border-gray-200 rounded-xl p-5 space-y-3">
            <h2 className="text-base font-semibold text-gray-900">
              Hàng chậm luân chuyển (≤ 2 sp / 8 tuần &amp; &gt; 90 ngày tồn kho, xếp theo vốn tồn)
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="bg-gray-50 text-gray-600 text-xs uppercase border-b border-gray-200">
                  <tr>
                    <th className="px-3 py-2.5">Sản phẩm</th>
                    <th className="px-3 py-2.5 text-right">Tồn kho</th>
                    <th className="px-3 py-2.5 text-right">Bán 8 tuần</th>
                    <th className="px-3 py-2.5 text-right">Ngày tồn ước tính</th>
                    <th className="px-3 py-2.5 text-right">Vốn đang đọng</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {(trendsData.slowMovers || []).slice(0, 20).map((item) => (
                    <tr key={item.productId} className="hover:bg-gray-50">
                      <td className="px-3 py-2.5">
                        <div className="font-medium text-gray-900">#{item.productId} · {item.productName}</div>
                        <div className="text-xs text-gray-500">{item.categoryName}</div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-medium">{item.currentStock}</td>
                      <td className="px-3 py-2.5 text-right">{item.unitsLast8w}</td>
                      <td className="px-3 py-2.5 text-right">{item.daysOfCover !== null ? `${item.daysOfCover}d` : '> 365d'}</td>
                      <td className="px-3 py-2.5 text-right font-semibold text-gray-900">{formatVnd(item.stockValue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: ORGANIC COMBOS */}
      {!loadingTab && activeTab === 'combos' && combosData && (
        <div className="space-y-4">
          <div className="bg-white border border-gray-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-sm text-gray-700">
            <div>
              Khám phá từ <strong>{(combosData.totalOrganicOrders || 0).toLocaleString('vi-VN')} đơn hàng organic</strong> (cả 2 sản phẩm đang còn trên kệ, tối đa 2 combo/SP).
            </div>
            <div
              title={combosData.liftDefinition}
              className="inline-flex items-center gap-1.5 text-xs bg-blue-50 text-blue-800 px-3 py-1.5 rounded-full cursor-help"
            >
              <Info size={14} />
              <span>Lift &gt; 1: mua cùng cao hơn ngẫu nhiên (đơn organic)</span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {(combosData.combos || []).map((combo, idx) => (
              <div
                key={`${combo.productA.productId}-${combo.productB.productId}`}
                className="bg-white border border-gray-200 rounded-xl p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="text-sm font-semibold text-gray-900">
                    #{idx + 1} · {combo.productA.productName} + {combo.productB.productName}
                  </div>
                  <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-700 flex-shrink-0">
                    -{combo.discountPct}% combo
                  </span>
                </div>
                <div className="text-xs text-gray-500 flex flex-wrap gap-3">
                  <span>{combo.productA.categoryName} (kệ: {combo.productA.onShelf})</span>
                  <span>·</span>
                  <span>{combo.productB.categoryName} (kệ: {combo.productB.onShelf})</span>
                </div>
                <div className="grid grid-cols-3 gap-2 text-xs bg-gray-50 rounded-lg p-2.5">
                  <div>
                    <div className="text-gray-500">Số lần mua cùng</div>
                    <div className="font-semibold text-gray-900">{combo.coCount} đơn</div>
                  </div>
                  <div>
                    <div className="text-gray-500">Độ tin cậy tối đa</div>
                    <div className="font-semibold text-gray-900">{(combo.maxConfidence * 100).toFixed(1)}%</div>
                  </div>
                  <div>
                    <div className="text-gray-500">Chỉ số Lift</div>
                    <div className="font-semibold text-blue-700">{combo.lift.toFixed(2)}x</div>
                  </div>
                </div>
                <div className="flex items-baseline justify-between pt-1">
                  <span className="text-xs text-gray-500 line-through">{formatVnd(combo.regularPrice)}</span>
                  <span className="text-base font-bold text-blue-700">Giá gợi ý: {formatVnd(combo.comboPrice)}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* PER-BATCH DISCOUNT CONFIRMATION MODAL */}
      {selectedBatch && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmBatchDiscount}
            className="bg-white rounded-xl max-w-md w-full p-6 shadow-xl space-y-4"
          >
            <h3 className="text-lg font-bold text-gray-900">
              Áp dụng giảm giá riêng cho Lô #{selectedBatch.batchId}
            </h3>
            <div className="text-sm text-gray-700 space-y-1">
              <div><strong>Sản phẩm:</strong> {selectedBatch.productName} (#{selectedBatch.productId})</div>
              <div><strong>Hạn sử dụng:</strong> {formatDateVi(selectedBatch.expiryDate)} (còn {selectedBatch.daysToExpiry} ngày)</div>
              <div><strong>Số lượng trong lô:</strong> {selectedBatch.quantity}</div>
            </div>
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 text-xs text-blue-900">
              Thao tác này chỉ cập nhật <strong>Lô #{selectedBatch.batchId}</strong> (<code className="bg-blue-100 px-1 rounded">promotion_applied = perishable</code>), hoàn toàn không ảnh hưởng các lô khác còn hạn dài của cùng sản phẩm.
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Mức giảm giá (%):
              </label>
              <input
                type="number"
                min={0}
                max={70}
                value={discountInput}
                onChange={(e) => setDiscountInput(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
                required
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setSelectedBatch(null)}
                disabled={discountBusy}
                className="px-4 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={discountBusy}
                className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-50"
              >
                {discountBusy ? 'Đang lưu...' : 'Xác nhận áp dụng'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}

export default StoreInsights
