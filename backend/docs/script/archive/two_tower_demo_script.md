# Kịch Bản Demo: AI Gợi Ý Hybrid (Two-Tower + Luật Kết Hợp)

> **Mục tiêu**: Trình diễn Tầng 1 (AI Fast Path) đang trực tiếp xếp hạng gợi ý của Chatbot, và khả năng tự lùi về Tầng 2 (Fallback Ensemble) khi AI gặp sự cố.
>
> **Tài liệu kỹ thuật liên quan:**
> - [`docs/ai-service.md`](../../../docs/ai-service.md): hợp đồng API, cách tính điểm, cách chạy
> - [`ai-service/tools/train_bundle.md`](../../../ai-service/tools/train_bundle.md): huấn luyện và xuất bundle
> - [01-content-based.md](../neural/01-content-based.md), [02-collaborative-filtering.md](../neural/02-collaborative-filtering.md), [03-apriori.md](../neural/03-apriori.md): các thuật toán Tầng 2

---

## Mô hình đang chạy (nói ngắn gọn với Hội đồng)

| Thành phần | Nội dung |
|---|---|
| **Nhánh Deep (Two-Tower)** | Item tower: ID sản phẩm + embedding văn bản MiniLM (384 chiều) + danh mục → vector 128 chiều. User tower: `[user embedding ; trung bình vector các sản phẩm đã mua]` → vector 128 chiều. Điểm = tích vô hướng. |
| **Nhánh Rule (luật kết hợp)** | Luật cặp sản phẩm A → B (confidence) khai phá từ giỏ hàng TRAIN. Điểm = tổng confidence từ lịch sử mua + sản phẩm khách vừa nhắc tới. |
| **Hợp nhất** | `score = z(deep) + λ · z(rule)`, z-score trên chính tập ứng viên của request, **λ = 0,5** (chọn trên tập validation). |
| **Phục vụ** | Bundle numpy (không cần PyTorch/GPU), kiểm tra SHA-256 khi nạp. Lịch sử mua đọc từ order DB (đơn `delivered` + `paid`), cache 5 phút. |
| **Badge** | 🟣 `[hybrid_ai]` |

> Điểm `ai_score` là z-score nên **có thể âm**; chỉ thứ tự là quan trọng.

---

## Kịch bản (5 phút)

### Chuẩn bị
- `docker compose ps` → `ai-service` ở trạng thái **healthy**.
- Admin → Dashboard → tab **AI Insights** → nút trạng thái hiển thị **🟢 AI Fast Path Active**.
- Bấm **Reset demo** để Live Feed sạch.

### ACT 1: Gợi ý theo lịch sử mua (khách quen)
- **Thao tác**: Đăng nhập Customer UI bằng một khách seed (ví dụ `customer_51`), mở chatbot, gõ:
  > *"Gợi ý cho tôi vài món"*
- **Quan sát**: Product cards hiển thị; Live Feed trên Dashboard hiện badge tím `[hybrid_ai]`.
- **Thuyết minh**: *"Ứng viên do RAG/Apriori đưa ra, nhưng thứ tự cuối cùng do AI xếp: user tower đọc lịch sử mua thật của khách này từ order DB, nên hai khách khác nhau hỏi cùng câu sẽ nhận thứ tự khác nhau."*

### ACT 2: Mua kèm theo ngữ cảnh
- **Thao tác**: Phiên mới, gõ *"Tôi muốn mua bia Heineken"*, sau đó *"Gợi ý thêm món ăn kèm"*.
- **Quan sát**: Các sản phẩm mua kèm được đẩy lên, ứng viên do Apriori bổ sung mang badge `[apriori]` (nguồn gồm `hybrid_ai` + `apriori`).
- **Thuyết minh**: *"Sản phẩm vừa nhắc tới được gửi sang AI làm ngữ cảnh (`context_product_id`). Nhánh luật cộng confidence của các cặp mua kèm, nhánh Deep giữ cá nhân hóa; hai nhánh được chuẩn hóa rồi cộng với trọng số λ."*

### ACT 3: Khách mới (cold-start)
- **Thao tác**: Đăng ký một tài khoản khách mới và hỏi *"Gợi ý cho tôi vài món"*.
- **Thuyết minh**: *"Khách chưa có lịch sử dùng embedding trung bình của mọi khách, nên kết quả nghiêng về sản phẩm phổ biến; chỉ cần một đơn hàng giao thành công, lịch sử sẽ được dùng ở lần gợi ý tiếp theo (sau tối đa 5 phút cache)."*

### ACT 4: Graceful Fallback (Circuit Breaker)
- **Cách 1, nút trên Dashboard**: bấm nút trạng thái → **🟡 Fallback Ensemble Mode Active** → hỏi lại chatbot → badge chuyển sang `[content]`, `[apriori]`, `[cf]`, `[session]`. Bấm lại để bật AI.
- **Cách 2, tắt hẳn service**: `docker compose stop ai-service` → hỏi chatbot → vẫn có gợi ý, không báo lỗi (fallback sau tối đa 300 ms; sau 3 lỗi circuit breaker mở, bỏ qua AI 30 giây). `docker compose start ai-service` → hệ thống tự quay lại AI.

---

## So sánh hai tầng

| Tiêu chí | Tầng 1: AI Fast Path (Hybrid) | Tầng 2: Fallback Ensemble |
|---|---|---|
| **Mô hình** | Two-Tower (học từ dữ liệu) + luật kết hợp, hợp nhất z-score | Trọng số α, β, γ, δ (tự học hằng đêm) |
| **Dữ liệu cá nhân** | Lịch sử mua thật từ order DB | Tương tác trong `chatbot_db` |
| **Độ trễ** | Chấm điểm khoảng 1–3 ms; request HTTP p95 khoảng 7 ms (đo local) | RAG + truy vấn DB |
| **Badge** | 🟣 `[hybrid_ai]` | 🔵 `[content]`, 🟧 `[apriori]`, 🟩 `[cf]`, 🟨 `[session]` |

---

## Câu hỏi phản biện

### Q1: "Mô hình tốt đến đâu?"
> Trên tập validation (4.984 khách, 17.352 lượt mua mới, 4.950 sản phẩm), Hybrid đạt NDCG@10 = 0,0654, HR@10 = 0,2064, GAUC = 0,8337, cao hơn Deep-only (NDCG 0,0193) và Rule-only (0,0629) và mọi baseline chuẩn (BPR-MF, LightGCN, Wide&Deep, MostPop), chỉ thấp hơn ItemKNN về NDCG (0,0837). Số liệu nhỏ là bình thường với bài toán xếp hạng trên toàn catalog gần 5.000 sản phẩm.

### Q2: "Tại sao không đưa luật kết hợp vào trong mạng nơ-ron?"
> Hai nhánh được tách riêng (decoupled) để luật kết hợp vẫn giải thích được và λ được chọn minh bạch trên validation. Khi cần giải thích một gợi ý, có thể xem riêng điểm luật (cặp sản phẩm nào, confidence bao nhiêu).

### Q3: "Sản phẩm mới hoặc ngoài catalog của mô hình thì sao?"
> Không bao giờ bị loại khỏi danh sách: AI xếp chúng cuối và trả về trong `fallback_items`. Vector item dùng cả embedding văn bản và danh mục nên sản phẩm ít lịch sử vẫn có vị trí hợp lý trong không gian.

### Q4: "Dữ liệu huấn luyện lấy từ đâu?"
> Dữ liệu benchmark sinh từ catalog Mini-Mart thật (ID sản phẩm khớp DB), chia TRAIN/VAL/TEST theo thời gian, TEST được niêm phong cho tới khi chốt cấu hình. Khi có đủ đơn thật, quy trình trong `train_bundle.md` huấn luyện lại và xuất bundle mới.

### Q5: "Tại sao không dùng GPU/ONNX?"
> Item vector được tính sẵn khi xuất bundle; lúc phục vụ chỉ còn một lần chạy user tower nhỏ và một phép nhân ma trận trên vài chục ứng viên. Numpy trên CPU là đủ, image không cần PyTorch.
