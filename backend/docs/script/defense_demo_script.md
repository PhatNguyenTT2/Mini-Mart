# Kịch bản Demo Bảo vệ Khóa luận — Hệ gợi ý Lai POSMART (9 ACT)

> Tài liệu hợp nhất thay thế các kịch bản cũ (đã lưu trữ tại [`archive/`](./archive/)). Toàn bộ số liệu ngoại tuyến, URL, ngưỡng mạch ngắt và câu mẫu đã đối chiếu trực tiếp với hệ thống hiện hành.

---

## 0. Checklist Chuẩn bị Trước Buổi Demo

1. **Bật Docker Desktop** trên máy trình bày và chờ Docker Engine sẵn sàng.
2. **Khởi động toàn bộ cụm container local:**
   ```powershell
   Push-Location E:\UIT\cv\backend\.claude\worktrees\recsys-defense-upgrade\backend
   docker compose --env-file .env.local -f docker-compose.yml up -d
   Pop-Location
   ```
3. **Kiểm tra health các dịch vụ cốt lõi** (yêu cầu HTTP `200`, `ready: true`):
   ```powershell
   Invoke-WebRequest http://127.0.0.1:8080/health -UseBasicParsing
   Invoke-WebRequest http://127.0.0.1:8000/health/ready -UseBasicParsing
   Invoke-WebRequest http://127.0.0.1:3008/health -UseBasicParsing
   ```
4. **Kiểm tra / đo độ trễ (nếu cần) TRƯỚC khi dọn dữ liệu, rồi chạy dọn dẹp sạch:**
   - **Quy tắc bắt buộc:** Hai endpoint `GET /api/chatbot/related/:id` và `POST /api/chatbot/recommendations` đều ghi dữ liệu `recommendation_feedback` thật (`simulated=false`). Mọi lần làm ấm hoặc đo độ trễ trên 2 endpoint này phải chạy **trước** bước `pre-demo-cleanup.js`; sau khi chạy `pre-demo-cleanup.js`, **chỉ** được làm ấm `/insights/*` ở bước 7.
   ```powershell
   Push-Location E:\UIT\cv\backend\.claude\worktrees\recsys-defense-upgrade
   node backend/docs/script/pre-demo-cleanup.js
   node backend/scripts/local-test-batch-discount.js --cleanup --reset-batch 4970
   node backend/scripts/local-test-batch-discount.js --cleanup --reset-batch 2182
   node backend/scripts/local-test-batch-discount.js --cleanup --reset-batch 1465
   Pop-Location
   ```
5. **Bật 2 Vite dev server (nếu chưa chạy sẵn):**
   - Admin Portal (`5173`): `Push-Location frontend; npx vite --port 5173 --strictPort`
   - Customer Storefront (`5174`): `Push-Location customer; npx vite --port 5174 --strictPort`
6. **Tài khoản demo** *(chỉ ghi tên đăng nhập; mật khẩu xem trong tệp ngoài repo `demo-accounts.local.md`)*:

   | Vai trò | Tên đăng nhập | Mục đích |
   |---|---|---|
   | Khách quen (Đồ uống, >= 5 đơn) | `customer_601` | ACT 1, ACT 2, ACT 3, ACT 4, ACT 5 |
   | Khách quen (Mẹ & bé / Thực phẩm) | `customer_86`, `customer_50` | Dự phòng thay thế cho ACT 1–4 |
   | Khách vãng lai (ẩn danh / đã đăng xuất) | *(không đăng nhập)* | ACT 5 (fallback phổ biến, không cá nhân hóa) |
   | Quản lý cửa hàng | `demo.manager` | ACT 7, ACT 8, ACT 9 |

7. **Chỉ làm ấm bộ nhớ đệm `/insights/*` sau bước dọn dẹp** (không gọi `/related` hay `/recommendations` sau bước 4 để giữ `real = 0`, tránh cold cache ở ACT 8):
   ```powershell
   $login = Invoke-RestMethod -Method Post http://127.0.0.1:8080/api/auth/login `
     -ContentType "application/json" `
     -Body '{"username":"demo.manager","password":"<PASSWORD_FROM_demo-accounts.local.md>"}'
   $hdr = @{ Authorization = "Bearer $($login.data.token)" }
   Invoke-RestMethod http://127.0.0.1:8080/api/chatbot/insights/reorder -Headers $hdr | Out-Null
   Invoke-RestMethod http://127.0.0.1:8080/api/chatbot/insights/trends  -Headers $hdr | Out-Null
   Invoke-RestMethod http://127.0.0.1:8080/api/chatbot/insights/combos  -Headers $hdr | Out-Null
   ```

---

## 1. Bảng Số liệu Chốt Trước Hội đồng (Từ Pipeline & Script Đã Kiểm chứng)

| Hạng mục | Nguồn chuẩn | Giá trị chốt |
|---|---|---|
| Offline VAL `@10` | Nguồn luận văn (`@5dd7be6`) | Hybrid: HR `0,2073` / NDCG `0,0656`; Rule-only: HR `0,1952` / NDCG `0,0629` |
| `constrained_eval.py` (VAL có tồn kho) | `constrained-eval-gate2/constrained_eval.md` | Hybrid − Rule-only `ΔHR@5`: **`+0,0052`** / **`+0,0071`** / **`+0,0092`** tại tồn kho `1,0` / `0,92` / `0,85` *(ở `1,0`, CI `NDCG@5` là `[-0,0004, +0,0024]` chứa `0`)* |
| `forecast_eval.py` (Organic TRAIN) | `forecast-eval-gate3-final/forecast_eval.md` | WAPE danh mục: Naive `116,04%` (~`116%`), Selected `130,53%` (~`131%`), thắng/hòa `10/15` danh mục có bán (`39` danh mục `0` bán); độ phủ tuần có bán (`y > 0`): **`11,15%`** (~`11%`) vs cũ `7,27%` |

---

## 2. Kịch bản Trình diễn 9 ACT

### ACT 1 — Trang chủ Khách quen (`customer_601`): Lý do Gợi ý & Hàng "Mua lại"

- **Tài khoản:** `customer_601`
- **URL:** `http://localhost:5174/`
- **Thao tác:**
  1. Đăng nhập `customer_601` tại `http://localhost:5174/login`, chọn chi nhánh 1 (nếu hỏi) rồi về trang chủ `/`.
  2. Quan sát hàng **"Mua lại"** (`Sản phẩm bạn thường mua và đang còn hàng tại chi nhánh này`) và kệ gợi ý cá nhân hóa phía trên danh mục chung.
- **Kết quả mong đợi:**
  - Hàng **"Mua lại"** hiển thị sản phẩm từng mua `>= 2` đơn organic và hiện đang còn hàng trên kệ.
  - Kệ gợi ý gọi `POST /api/chatbot/recommendations` (`surface=home`, không gửi `candidateIds` từ client, server lấy danh sách còn hàng), trả nguồn `hybrid_ai` kèm lý do giải thích (`"Thường mua cùng ..."` hoặc `"Phù hợp sở thích của bạn"`).
- **Câu nói trình bày:**
  > *"Đây là trải nghiệm của khách hàng quen `customer_601`. Ngay tại trang chủ, hệ thống tách thành hai tầng rõ ràng: hàng **Mua lại** lấy trực tiếp từ lịch sử đơn organic còn tồn kho, và kệ gợi ý cá nhân hóa sử dụng mô hình **Hybrid Two-Tower + Luật kết hợp** (`λ = 0,5`). Lý do hiển thị dưới mỗi thẻ được chọn theo công thức đóng góp thực tế `λ·rule_z` so với `deep_z`, không tự suy diễn."*
- **Phương án dự phòng:**
  - Nếu trang chủ chưa hiện hàng "Mua lại" hoặc vừa xóa cache trình duyệt: tải lại trang (`F5`) hoặc kiểm tra bằng `customer_86`.

---

### ACT 2 — Trang Chi tiết Sản phẩm (PDP): Mua cùng & Tương tự

- **Tài khoản:** `customer_601`
- **URL:** `http://localhost:5174/product/2130` *(hoặc `http://localhost:5174/product/2081`)*
- **Thao tác:**
  1. Mở trực tiếp URL `/product/2130` (hoặc bấm vào thẻ sản phẩm trên trang chủ).
  2. Cuộn xuống 2 kệ **"Thường mua cùng"** và **"Sản phẩm tương tự"**.
  3. Di chuột vào badge phần trăm / biểu tượng chú giải (`"% khách mua cùng"`).
- **Kết quả mong đợi:**
  - Kệ **"Thường mua cùng"** có thẻ sản phẩm đính kèm `% khách mua cùng` và tooltip giải thích nghĩa xác suất có điều kiện $P(B \mid A)$ từ luật kết hợp.
  - Kệ **"Sản phẩm tương tự"** xếp theo độ tương đồng embedding từ two-tower item vectors (`GET /api/chatbot/related/2130?storeId=1&surface=pdp`).
  - Mỗi thẻ hiển thị 100% còn hàng trên kệ nhờ giao lọc tồn kho phía server.
- **Câu nói trình bày:**
  > *"Trên trang sản phẩm, hệ thống không trộn lẫn cross-sell và sản phẩm thay thế. Kệ **Thường mua cùng** lấy từ luật kết hợp cặp trong bundle (`λ`-rule branch), còn **Sản phẩm tương tự** dựa trên cosine embedding của nhánh Two-Tower, và cả hai đều bị chặn cứng bởi tồn kho hiện tại."*
- **Phương án dự phòng:**
  - Nếu sản phẩm đang xem nằm ngoài ~4,83% danh mục trong bundle (`inCatalog=false`), kệ vẫn tự động lùi về nguồn DB `fallback` (`co_purchase_stats` đã lọc organic) thay vì hiện kệ trống.

---

### ACT 3 — Giỏ hàng: Gợi ý Mua thêm Ngữ cảnh Đa sản phẩm

- **Tài khoản:** `customer_601`
- **URL:** `http://localhost:5174/product/2130` (hoặc bất kỳ trang nào đang mở Cart Drawer)
- **Thao tác:**
  1. Bấm **"Thêm vào giỏ"** trên sản phẩm `#2130`.
  2. Xác nhận ngăn kéo giỏ hàng (`CartDrawer`) tự giữ mở và hiển thị mục **"Mua thêm cho trọn bữa"** phía dưới danh sách giỏ.
- **Kết quả mong đợi:**
  - Ngăn giỏ hàng giữ mở ngay sau khi thêm sản phẩm.
  - Gửi `POST /api/chatbot/recommendations` (`surface=cart`, `contextProductIds: [2130]`), loại trừ các sản phẩm đã nằm trong giỏ, trả sản phẩm gợi ý kèm nhãn `"Thường mua cùng ..."` (hoặc lý do phù hợp).
- **Câu nói trình bày:**
  > *"Khi khách thêm món vào giỏ hàng, frontend không tự gửi hàng nghìn ID ứng viên mà chỉ gửi ngữ cảnh `contextProductIds` và `surface=cart`. Backend tự lấy tập sản phẩm còn hàng từ cache 60 giây, chấm điểm bằng tổng luật kết hợp cộng dồn trên nhiều sản phẩm trong giỏ và gán `requestId` để phục vụ đo chuyển đổi ở ACT 7."*
- **Phương án dự phòng:**
  - Nếu khay giỏ bị đóng ngoài ý muốn: bấm biểu tượng Giỏ hàng góc trên bên phải để mở lại `CartDrawer`.

---

### ACT 4 — Sản phẩm Hết hàng: Khung Sản phẩm Thay thế Còn hàng

- **Tài khoản:** `customer_601`
- **URL:** `http://localhost:5174/product/2221`
- **Thao tác:**
  1. Mở trang sản phẩm hết hàng `/product/2221`.
  2. Quan sát khung thông báo hết hàng và danh sách gợi ý bên trong khung **"Sản phẩm thay thế còn hàng"**.
- **Kết quả mong đợi:**
  - Hiển thị rõ cảnh báo hết hàng và khung **"Sản phẩm thay thế còn hàng"** (`surface=substitute`), chỉ gợi ý sản phẩm đang có `quantityOnShelf > 0` thuộc nhóm tương đồng.
  - Kết quả thực nghiệm trên VAL ở các mức tồn kho thiếu hàng (ACT 7 / báo cáo `constrained_eval`) cho thấy ở `85%` tồn kho, mức cải thiện `ΔHR@5` của Hybrid so với Rule-only tăng từ `+0,0052` (khi `100%`) lên `+0,0092`.
- **Câu nói trình bày:**
  > *"Đây là tình huống thực tế của siêu thị khi một SKU bị hết hàng (`OOS`). Thay vì để trang chết, hệ thống kích hoạt `surface=substitute`, dùng nhánh tương đồng của Two-Tower nhưng lọc cứng qua tồn kho khả dụng. Như chúng em đã kiểm chứng lại trên tập VAL có ràng buộc tồn kho, khi tỷ lệ thiếu hàng tăng từ `0%` lên `15%`, khoảng cách HR@5 giữa Hybrid và Rule-only nới rộng dần từ `+0,0052` lên `+0,0092`."*
- **Phương án dự phòng:**
  - Nếu `2221` đã được nhập hàng trong lần thử khác: chọn bất kỳ SKU nào có trạng thái `Hết hàng` từ Tab 1 Insights (OOS list).

---

### ACT 5 — Chat Khách hàng & Khách Vãng lai (Cá nhân hóa, Fallback & Chặn RBAC)

- **Tài khoản:** Lần 1 dùng `customer_601`; Lần 2 đăng xuất (khách vãng lai)
- **URL:** `http://localhost:5174/`
- **Thao tác:**
  1. Đang đăng nhập `customer_601`: mở bong bóng chat, hỏi `"Gợi ý cho tôi vài món phù hợp"`.
  2. Đang đăng nhập `customer_601`: thử hỏi câu dành cho quản lý `"Tuần này nên nhập thêm gì?"`.
  3. Đăng xuất tài khoản trên Storefront (`customer_601` -> Khách vãng lai), tải lại `/` và quan sát kệ trang chủ; nếu thử chat hoặc gọi `/recommendations` ẩn danh.
- **Kết quả mong đợi:**
  - Với `customer_601`: chatbot gợi ý đúng theo hồ sơ, không trả lời sai ngữ cảnh; nhưng khi hỏi câu quản trị `"Tuần này nên nhập thêm gì?"`, hệ thống từ chối ngay ở tầng RBAC (`INSIGHT_UNAUTHORIZED`, không rò dữ liệu tồn kho/nhập hàng).
  - Với khách vãng lai trên trang chủ: không có hàng "Mua lại", mọi thẻ gợi ý trên kệ đều ghi nhãn lý do `"Đang được mua nhiều"` (không bịa lý do `"Thường mua cùng"` do chưa có lịch sử).
- **Câu nói trình bày:**
  > *"Về an toàn và minh bạch lý do: ở chế độ khách vãng lai chưa có lịch sử mua, mọi gợi ý mặc định về nhãn **Đang được mua nhiều**. Đồng thời, lớp phân giải ý định tách biệt chặt RBAC theo vai trò trong JWT: khách hàng hỏi câu quản trị tồn kho sẽ bị chặn ngay bằng `INSIGHT_UNAUTHORIZED`."*
- **Phương án dự phòng:**
  - Nếu LLM ngoài lỗi, chat trả danh sách dự phòng có giá và tồn kho; đây là cơ chế chịu lỗi.
  - Lưu ý giới hạn tốc độ Nginx trên `/api/chat` (`strict`: `10 req/phút, burst=3`): nếu thao tác nhanh liên tiếp 4 câu bị `429`, chờ ~6 giây rồi gửi lại.

---

### ACT 6 — Kịch bản Dự phòng Khi Tắt AI (`ai-service` ngắt -> Fallback sạch -> Phục hồi)

- **Tài khoản:** Khách vãng lai hoặc `customer_601` + Terminal Docker
- **URL:** `http://localhost:5174/product/2081` (và kiểm lại `http://localhost:5174/`)
- **Thông số Circuit Breaker (`backend/services/chatbot/src/services/ai.client.js`):**
  - `failureThreshold = 3` lỗi liên tiếp -> chuyển mạch `OPEN` trong `resetTimeoutMs = 30.000 ms` (`30 giây`).
  - Hết `30 giây`, chuyển sang `HALF_OPEN`; `1` request thành công đóng lại mạch `CLOSED`.
  - **3 mạch độc lập:** `recommend` (`timeout 300ms` chat / `800ms` surface), `related` (`timeout 800ms`), `insights` (`timeout 5000ms`) — lỗi ở `/related` không làm sập `/recommend` hay chat.
- **Thao tác:**
  1. Từ terminal: chạy `docker stop backend-ai-service-1`.
  2. Mở/tải lại `http://localhost:5174/product/2081` (chờ ~800ms timeout hoặc sau `3` request mở mạch -> `0ms` chuyển thẳng fallback).
  3. Quan sát kệ **"Thường mua cùng"** của `#2081`: phải hiển thị **`#2086`** (`Tã dán Huggies Dry size M...`) lấy từ bảng `co_purchase_stats` đã dựng lại thuần organic (không còn các cặp bẫy `#1001–#1022` ở tần suất `75`).
  4. Từ terminal: chạy `docker start backend-ai-service-1`, chờ `http://127.0.0.1:8000/health/ready` trả `200`, chờ tối đa `30 giây` (nếu mạch đã `OPEN`) và kiểm tra trang chủ / `POST /api/chatbot/recommendations` quay về **`source: "hybrid_ai"`** trước khi sang ACT 7.
- **Kết quả mong đợi:**
  - Người dùng cuối **không** thấy màn hình lỗi khi container `ai-service` ngưng chạy; trang `#2081` vẫn gợi ý đúng cặp thật `#2086` (`source = "fallback"`).
  - Sau khi bật lại `ai-service`, mạch tự phục hồi về `CLOSED` và trả lại `hybrid_ai`.
- **Câu nói trình bày:**
  > *"Khi chúng em chủ động dừng container `ai-service`, hệ thống vẫn phục vụ 200 OK nhờ đường dự phòng `co_purchase_stats` và `product_order_frequency` đã làm sạch hoàn toàn dữ liệu bẫy, dùng chính 14.250 đơn organic như tầng phân tích. Khi AI chạy lại, circuit breaker độc lập từng endpoint tự dò sau 30 giây và khôi phục ngay nguồn `hybrid_ai`."*
- **Phương án dự phòng:**
  - Nếu trang `#2081` trước đó đã lưu cache trình duyệt, bấm `Shift+F5` để gọi API mới và xác nhận trong Network / terminal `GET /api/chatbot/related/2081`.

---

### ACT 7 — Admin AI Dashboard: Model Card, Phễu Gợi ý & Phân tách Mô phỏng

- **Tài khoản:** `demo.manager`
- **URL:** `http://localhost:5173/dashboard` -> chuyển sang Tab **"AI Recommendations"** (hoặc Tab AI trên Dashboard)
- **Thao tác:**
  1. Đăng nhập `demo.manager` tại `http://localhost:5173/login`.
  2. Vào `/dashboard`, mở Tab AI Dashboard.
  3. Kiểm tra thẻ **Model Card**, bộ lọc nguồn dữ liệu (`Dữ liệu thật` mặc định `simulated=exclude`, chuyển thử sang `Mô phỏng` `simulated=only`), bảng phễu theo `surface` (`home`, `pdp`, `cart`, `substitute`) và thẻ doanh thu 7 ngày (`revenue7d`).
- **Kết quả mong đợi:**
  - **Model Card (theo P5 / Q2 Giai đoạn 2):** hiển thị đúng `model_version`, `bundle_id`, `num_items = 4950`, `rule_weight_lambda = 0.5`; **`offline_metrics = null` — Model Card không hiển thị số offline** nếu chưa nạp file `AI_MODEL_CARD_PATH` từ nguồn `@5dd7be6` (số liệu đánh giá offline trình bày trong bảng luận văn và bảng mục 1 của kịch bản này).
  - **Phễu & Doanh thu quy công:** mặc định chỉ tính tương tác thật (`simulated=exclude`); doanh thu chỉ cộng cho sản phẩm có tương tác `clicked` / `added_to_cart` trước khi mua (không cộng lượt chỉ `recommended`) và tự động trừ khi nhận sự kiện hủy đơn (`ORDER_CANCELLED`).
  - Khi chuyển bộ lọc sang **Mô phỏng**, giao diện gắn nhãn rõ đây là dữ liệu mô phỏng A/B trên `surface=home`.
- **Câu nói trình bày:**
  > *"Dashboard quản trị tách bạch tuyệt đối giữa **dữ liệu tương tác thật** (thu từ `requestId` trên 4 vị trí storefront trong phiên demo, mặc định lọc `simulated=exclude`) và **dữ liệu A/B mô phỏng**. Doanh thu quy công chỉ ghi nhận khi khách thật sự bấm hoặc thêm vào giỏ, có cơ chế trừ doanh thu khi đơn bị hủy. Thẻ **Model Card** hiện giữ `offline_metrics = null` để tránh nhập tay con số; toàn bộ chỉ số offline chuẩn lấy từ file kết quả VAL của pipeline."*
- **Phương án dự phòng:**
  - Nếu cần trình chiếu số VAL trên Model Card: gán biến môi trường `AI_MODEL_CARD_PATH` trỏ tới tệp JSON sinh từ nguồn `@5dd7be6` (ngoài git) trước khi khởi động `ai-service`.

---

### ACT 8 — Store Insights: Đề xuất Nhập hàng, Xu hướng, Lô Cận hạn & Combo Organic

- **Tài khoản:** `demo.manager`
- **URL:** `http://localhost:5173/reports/insights`
- **Thao tác:**
  1. Ở **Tab 1 — Đề xuất nhập hàng (`?tab=reorder`)**: chỉ ra banner tách riêng 2 mốc ngày (**Bán hàng organic đến `03/12/2026`** | **Tồn kho ngày hiện tại**) và dòng thông báo **`"283 SP hết hàng nhưng danh mục không có bán trong tuần gần nhất. Không đề xuất nhập tự động."`**.
  2. Chuyển sang **Tab 2 — Xu hướng & Rủi ro (`?tab=trends`)**:
     - Chỉ bảng **Xu hướng danh mục**: hiển thị cả `p-value` và `p-value (Holm)` trên đủ `54` danh mục, các danh mục chuyển từ `0 -> N` hiển thị `"Mới xuất hiện (0 → N)"` (không hiện `+100,0%`), cùng dòng ghi chú dưới bảng `"Ghi chú: Dữ liệu benchmark luân phiên danh mục theo tuần nên nhiều danh mục chuyển 0 ↔ N."`.
     - Kéo xuống bảng **Lô hàng sắp hết hạn (0–21 ngày)**: **không mở bằng dòng đầu `#2087` (`2,16 tỷ ₫`)**, mà chọn xuống lô bán lẻ hợp lý như **`Lô #4970`** (`#5566 Táo Fuji Mỹ...`, `98` sp, còn `3` ngày, giá trị rủi ro `9.518.544 ₫`) hoặc **`Lô #2182`** (`Mì Hảo Hảo...`, `2.395.008 ₫`), bấm **"Áp dụng giảm giá lô"** (ví dụ `20%`) để chứng minh thao tác `PUT /api/batches/:id` cô lập đúng 1 lô qua quyền `manage_inventory`.
     - Kéo xuống bảng **Hàng chậm luân chuyển** (`<= 2 sp / 8 tuần` & ngày tồn `> 90`): giữ nguyên thứ tự mặc định và nói minh bạch: *"giá seed của mặt hàng thùng là dữ liệu sinh tự động"*.
  3. Chuyển sang **Tab 3 — Gợi ý Combo (`?tab=combos`)**: chỉ top cặp organic **`#2081 + #2086`** (`30` đơn, `Lift 395,83`, còn hàng cả 2 vế, không còn cặp bẫy `75` lần `#1001–#1022`).
- **Kết quả mong đợi:**
  - Đủ 3 tab tải mượt (`< 300ms` khi warm cache), giảm giá thành công trên đúng `Lô #4970` và phản ánh tức thì khi tải lại bảng; mọi con số khớp báo cáo `forecast_eval.md` (WAPE Naive `116%`, Selected `131%`, thắng `10/15` danh mục có bán, độ phủ tuần có bán `11%`).
- **Câu nói trình bày Bắt buộc (để trung thực trước Hội đồng):**
  > 1. *"Dữ liệu benchmark luân phiên danh mục theo tuần, nên dự báo theo tuần không chính xác (`WAPE > 100%`, độ phủ tuần có bán ~`11%`)."*
  > 2. *"Module này được trình bày như một pipeline có kiểm định nhân quả, hiệu chỉnh đa bội Holm trên 54 danh mục và tách tập VAL. Phần Store Insights là ứng dụng mở rộng thực tế cho quản lý siêu thị, không phải đóng góp thuật toán chính của khóa luận."*
- **Phương án dự phòng:**
  - Nếu cần đưa lô vừa giảm giá về `0%` ngay tại chỗ: bấm lại **"Áp dụng giảm giá lô"** và nhập `0%`, hoặc chạy `node backend/scripts/local-test-batch-discount.js --cleanup --reset-batch 4970`.

---

### ACT 9 — Chatbot Cho Quản lý (`Mini-Mart AI`): 3 Câu mẫu & Điều hướng SPA

- **Tài khoản:** `demo.manager`
- **URL:** `http://localhost:5173/dashboard` (hoặc `/reports/insights`)
- **Lưu ý tốc độ gửi tin (quan trọng):**
  - Đường dẫn `/api/chat` qua Gateway dùng vùng `strict` (`burst=3`). Nếu hỏi liên tục 3 câu không nghỉ có thể gặp `429`. **Trong trình diễn thực tế, hãy nghỉ khoảng `6 giây` giữa mỗi câu hỏi chat** (trình bày nhanh kết quả của câu vừa rồi trong lúc chờ).
- **Thao tác:**
  1. Mở widget **`Mini-Mart AI`** góc dưới phải trên cổng `5173`, bấm **`Cuộc trò chuyện mới`**.
  2. Gửi lần lượt **3 câu hỏi nguyên văn Master Plan** (cách nhau **~6 giây** mỗi câu):
     - Câu 1: **`Tuần này nên nhập thêm gì?`**
     - Câu 2: **`Mặt hàng nào đang bán chạy lên?`**
     - Câu 3: **`Gợi ý combo khuyến mãi`**
  3. Bấm trực tiếp vào một đường link dạng `/reports/insights?tab=...` trong câu trả lời chatbot.
- **Kết quả mong đợi:**
  - Câu 1 -> `INSIGHT_REORDER`, liệt kê tối đa 5 SP ưu tiên + dòng `283 SP hết hàng nhưng danh mục không có bán trong tuần gần nhất. Không đề xuất nhập tự động.` + link `/reports/insights?tab=reorder`.
  - Câu 2 -> `INSIGHT_TRENDS` (không rơi vào top sản phẩm bán chạy), hiển thị `"Mới xuất hiện (0 → N)"` kèm `p_holm` + link `/reports/insights?tab=trends`.
  - Câu 3 -> `INSIGHT_COMBO`, hiển thị top 5 combo organic + giá combo `-5%` + link `/reports/insights?tab=combos`.
  - Bấm link điều hướng mượt qua `navigate()` (chỉ chấp nhận đường dẫn nội bộ `/...`, chặn `//...`), không tải lại toàn trang.
- **Câu nói trình bày:**
  > *"Cuối cùng ở ACT 9, quản lý cửa hàng không cần mở menu báo cáo mà có thể hỏi trực tiếp qua chatbot WebSocket bằng 3 câu hỏi tự nhiên: nên nhập thêm gì, nhóm hàng đang lên xu hướng, và gợi ý combo khuyến mãi. Mỗi câu trả lời giới hạn tối đa 5 mục tóm tắt kèm link điều hướng SPA an toàn thẳng tới đúng tab trên trang Store Insights."*
- **Phương án dự phòng:**
  - Nếu câu 2 vừa bấm sát câu 1 gặp cảnh báo rate-limit từ WebSocket/REST (`429`), đợi 6 giây và gửi lại nguyên văn câu hỏi.

---

## 3. Dọn dẹp Sau Khi Kết thúc Demo (Theo Checklist An toàn)

Sau buổi trình diễn hoặc diễn tập, chạy lại bộ lệnh khôi phục trạng thái sạch (giữ nguyên dữ liệu A/B mô phỏng):

```powershell
Push-Location E:\UIT\cv\backend\.claude\worktrees\recsys-defense-upgrade
node backend/docs/script/pre-demo-cleanup.js --reset-weights
node backend/scripts/local-test-batch-discount.js --cleanup --reset-batch 4970
node backend/scripts/local-test-batch-discount.js --cleanup --reset-batch 2182
node backend/scripts/local-test-batch-discount.js --cleanup --reset-batch 1465
Pop-Location
```

Nếu trong quá trình demo ACT 3/ACT 5 có bấm tạo đơn thật mới (trạng thái `delivered + paid`, `benchmark_kind IS NULL`), có thể kiểm tra và hoàn tác `order_db` / chạy lại `node backend/scripts/local-rebuild-copurchase.js` để `co_purchase_stats` quay về chính xác `7.043` cặp organic chuẩn.
