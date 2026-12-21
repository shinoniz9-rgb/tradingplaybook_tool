# TRADING PLAYBOOK v2 - MÔ HÌNH GIÁ & RSI ĐA KHUNG THỜI GIAN

Hệ thống web **Offline-First** lưu trữ và ôn tập các thiết lập giao dịch (Trading Setups), mô hình Giá và phân kỳ RSI theo tiến trình phân tích đa khung thời gian (Top-Down Analysis).

---

## 1. CẤU TRÚC PHÂN TÍCH 4 TẦNG

1. **1. Xu Hướng** (`1D`, `H4`...): Nhận diện xu hướng vĩ mô, Key Level lớn, cản tuần/ngày.
2. **2. Mô Hình** (`H4`, `H2`, `H1`...): Mô hình Giá (Vai đầu vai, 2 đáy, Nêm...) và phân kỳ RSI chính.
3. **3. Liền Kề** (`H1`, `M30`, `M15`...): Cầu nối xác nhận, phản ứng quanh mốc RSI 50, kiểm tra lại cản (Retest).
4. **4. Cấu Trúc** (`M15`, `M10`, `M5`...): Vi cấu trúc (BOS, CHoCH), nến kích hoạt vào lệnh (Trigger Entry), tối ưu dừng lỗ (SL).

---

## 2. CÁCH KHỞI ĐỘNG VÀ SỬ DỤNG

> **Quan trọng:** Dữ liệu **IndexedDB** được tách biệt theo địa chỉ truy cập (`http://localhost:3000` khác với `file://` và khác với GitHub Pages). Hãy luôn mở ứng dụng qua cùng một đường dẫn (hoặc dùng `start.bat` / GitHub Pages). Phiên bản v2 dùng **ES Modules** nên cần chạy qua máy chủ HTTP (`start.bat` hoặc `npm start`).

### A. Trên Máy Tính (PC / Laptop)
- **Cách 1 (Khuyên dùng):** Nhấp đúp file **`start.bat`**. Máy chủ sẽ khởi chạy và tự động mở trình duyệt tại `http://localhost:3000` sau khi sẵn sàng.
- **Cách 2 (Terminal):**
  ```bash
  npm start
  ```
  hoặc `npm run dev` (tự động mở trình duyệt).

### B. Trên iPad và iPhone (Mobile)
1. Kết nối máy tính và iPad/iPhone **chung một mạng Wi-Fi**.
2. Chạy `start.bat` / `npm start` và xem địa chỉ IP LAN được in trong cửa sổ terminal (ví dụ `http://192.168.1.4:3000`).
3. Mở bằng Safari/Chrome trên iPad/iPhone → chọn **Chia sẻ (Share)** → **Thêm vào Màn hình chính** để chạy toàn màn hình như ứng dụng PWA (có Service Worker cache vỏ app).

---

## 3. ĐIỂM MỚI & TỐI ƯU HIỆU SUẤT TRONG v2

- **Khởi động tức thì (Offline-First thật sự):** Đọc siêu dữ liệu từ **IndexedDB v2** (`meta` tách khỏi `images`) và hiển thị danh sách ngay lập tức, không còn chờ mạng. Tự động nâng cấp an toàn dữ liệu v1 cũ (vẫn giữ bản sao dự phòng v1 cho đến khi bạn tự dọn).
- **Nén ảnh WebP & tạo Thumbnail tự động:** Mọi ảnh dán `Ctrl+V` hoặc chọn từ thư viện được nén tối đa `1600px` (WebP q=0.82, fallback JPEG) kèm thumbnail nhẹ `440px` giúp giảm 75–90% dung lượng và tránh giật/tràn RAM trên Safari iPhone.
- **Đồng bộ đám mây thông minh (Delta Sync v2.1 + Offline Outbox):**
  - Tách riêng `tradingplaybook/meta` (text thuần siêu nhẹ ~300B/mẫu) và `tradingplaybook/thumbs` (thumbnail tải lazy khi xem thẻ), tương thích ngược hoàn toàn với `tradingplaybook/playbooks`.
  - SSE được khóa tuần tự qua `_serialQueue`, ghi `resetAt` trước khi xóa sạch Cloud, `outbox` có giới hạn retry + backoff, tự dọn `tombstones` > 180 ngày.
  - Hỗ trợ chế độ **Chỉ xem (`?view=1`)** để chia sẻ link không hiện nút sửa/xóa (kèm hướng dẫn khóa Firebase Security Rules).
  - Xin quyền **`navigator.storage.persist()`**, đồng bộ đa tab qua **`BroadcastChannel`**, nhắc sao lưu JSON mỗi 30 ngày.
  - **Cặp khung Xu Hướng**: Khung 1 (Xu Hướng) hỗ trợ chọn **cặp khung thời gian** (ví dụ `1D - H4`, `H4 - H1`, `H1 - M30`) hoặc chọn 1 khung đơn (`—`).
- **Trải nghiệm UI/UX mượt mà hơn:**
  - **Thư viện:** Mini-stats động (Tổng, Thắng/Thua/Hòa/Quan sát, **Winrate %**), tìm kiếm debounce, sắp xếp (Mới nhất / Cũ nhất / Tên / Kết quả), đặt lại lọc, nhớ vị trí cuộn, **Event Delegation**, `content-visibility: auto`.
  - **Xem chi tiết:** Nút **← Mẫu trước / Mẫu sau →** (kèm phím mũi tên `←`/`→`), **Nhân bản (Duplicate)**, hiển thị **R:R** & **Tag**. Trên iPhone dùng **CSS Scroll-Snap thuần + IntersectionObserver** (loại bỏ xung đột double-snap), 2 chế độ **Từng khung / Cuộn cả 4**, thanh tab sticky tính đúng tai thỏ (`safe-area-inset-top`).
  - **Biểu mẫu Editor:** Cặp giao dịch tùy chỉnh (`<datalist>`), tỷ lệ `R:R`, Tag gợi ý nhanh, nút preset hiện rõ khung giờ và highlight bộ khung đang dùng, **viền sáng 4 cạnh** khi focus dán `Ctrl+V`, **kéo-thả đổi chỗ 2 ảnh** (hoặc nút *Đổi chỗ* trên mobile), cảnh báo **chưa lưu thay đổi**, thanh tab nhảy nhanh & thanh Lưu sticky trên mobile.
  - **Lightbox soi nến:** Dùng **Pointer Events** hỗ trợ kéo 1 ngón, **chụm 2 ngón (pinch-to-zoom)**, cuộn chuột zoom đúng tâm con trỏ, giới hạn biên pan, hiển thị `%` zoom thực tế, chuyển trực tiếp khung 1–4 trong Lightbox (`←`/`→`).
  - **An toàn thao tác:** Modal xác nhận trong app thay `confirm()`, **Hoàn tác (Undo)** 6 giây sau khi xóa 1 mẫu, xác nhận 2 bước (kèm nút xuất JSON trước) khi *Xóa tất cả*, **Hash Routing** (`#/detail/:id`) hỗ trợ nút Back của trình duyệt/iPhone, phím tắt **`Ctrl + S`**, bảo vệ ảnh gốc trên Cloud khi sửa ngoại tuyến (`PATCH`), đồng bộ mốc `resetAt` chống hồi sinh dữ liệu sau khi *Xóa tất cả*, mutex hàng đợi chống race với Undo, thông báo cập nhật Service Worker khi có bản mới.
  - **PWA & Bảo mật:** Service Worker (`sw.js`) cache app shell offline, bộ icon mới đúng safe-zone maskable kèm chữ `PLAYBOOK`, icon SVG đồng nhất.

---

## 4. CẤU TRÚC MÃ NGUỒN

```text
tradingplaybook_tool/
├── index.html                 # Khung giao diện ngữ nghĩa + fallback cảnh báo file://
├── manifest.json              # Cấu hình PWA standalone & maskable icons
├── sw.js                      # Service Worker offline app shell
├── server.js                  # Static server bảo mật (chống path traversal, --open)
├── start.bat                  # Khởi chạy nhanh trên Windows
├── push_github.bat            # Đẩy mã nguồn lên GitHub
├── css/
│   └── style.css              # Design system dark terminal, 60fps mobile scroll-snap
├── icons/                     # Bộ icon SVG/PNG chuẩn safe-zone
└── js/
    ├── main.js                # Khởi chạy, Hash Router, Shortcuts, Undo/Backup/Sync
    ├── state.js               # State tập trung & parser hash route
    ├── db.js                  # IndexedDB v2 (meta/images/outbox/tombstones/settings)
    ├── sync.js                # Delta Cloud Sync (Firebase RTDB, LWW, SSE, optional Auth)
    ├── image.js               # Pipeline nén ảnh WebP & tạo thumbnail phía client
    ├── ui/
    │   ├── dom.js             # Escape HTML, debounce, formatters, normalizers
    │   ├── icons.js           # Bộ icon SVG inline đồng nhất
    │   ├── modal.js           # Confirm modal (2 bước) & Toast (có Undo)
    │   └── settingsModal.js   # Thống kê bộ nhớ, nén ảnh cũ & cấu hình Auth Cloud
    └── views/
        ├── listView.js        # Thư viện, bộ lọc, sắp xếp, mini-stats, event delegation
        ├── detailView.js      # Chi tiết 4 tầng, lazy images, swipe/stack, prev/next
        ├── editorView.js      # Tạo/Sửa/Nhân bản, drag-swap, dirty guard, paste Ctrl+V
        └── lightbox.js        # Zoom/Pan Pointer Events, pinch-zoom, wheel zoom
```
