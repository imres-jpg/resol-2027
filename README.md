# RESOL 2027 — Merch và check-in Đêm nhạc

Trang khách và trang BTC dùng chung API đơn Merch. Phần đăng ký ban nhạc dùng dự án Apps Script riêng.

> **Quy định nghiệp vụ chính thức:**
> - **Không nhận ship:** Toàn bộ đơn Merch chỉ nhận trực tiếp tại Booth Đêm Trao Giải RESOL 2027 (`16/01/2027`).
> - **Mua Merch = Vé QR tham dự Đêm nhạc:** Sau khi khách thanh toán và **BTC xác nhận đã thu tiền**, hệ thống tự động cấp mã QR không chứa PII (`RSLQ1.<orderCode>.<nonce>.<sig>`) và **tự động gửi email đính kèm ảnh QR PNG** về email người mua. Đến ngày 16/01/2027, BTC chỉ cần quét QR để check-in Đêm nhạc và giao đúng bộ Merch (chống quét/giao trùng nguyên tử).
> - **Trạng thái khởi tạo sạch:** Bắt đầu với **0 đơn hàng, 0đ doanh thu, 0 đã check-in**. Dữ liệu kiểm thử tách biệt hoàn toàn trong `tests/test_e2e.py`.

## Cấu trúc tệp
- `index.html`: Trang chính RESOL 2027 + form đặt Merch (chỉ nhận tại Booth & tham dự Đêm nhạc, không nhận ship) + tab **Tra cứu & QR nhận đồ** dự phòng.
- `thiep.html`: Bản xem riêng thiệp giám khảo `j42` (giữ nguyên 100% từ bản `42/`).
- `btc-checkin.html`: Web nội bộ BTC (đăng nhập xác thực máy chủ, quét camera QR, nhập mã dự phòng, xác nhận thanh toán tự động gửi mail QR, nút **Gửi lại mail QR**, **Xem mail QR** cục bộ, xác nhận check-in chống trùng, xuất CSV và Audit Log).
- `config.js`: Cấu hình kết nối API frontend (chỉ chứa URL, **không chứa bí mật**).
- `assets/js/qrcode-min.js`: Bộ sinh mã QR SVG offline cho trình duyệt khách.
- `server/qr_png.py`: Bộ sinh ảnh QR PNG thuần Python stdlib (zero dependency, không gửi token QR ra dịch vụ ngoài).
- `server/server.py`: Máy chủ local Python 3 stdlib + SQLite WAL + `EmailDispatcher` (chế độ an toàn `outbox` cục bộ hoặc `smtp` khi cấu hình thật).
- `server/.env.example`: Mẫu biến môi trường cục bộ (gồm `RESOL_EMAIL_MODE`, `RESOL_SMTP_*`).
- `apps-script/Code.gs` & `apps-script/README.md`: Backend Google Sheets + Apps Script tương thích (từ chối ship, tự tạo PNG QR thuần JS và gửi mail qua `MailApp` khi bật `AUTO_SEND_EMAIL=true`).
- `tests/test_e2e.py`: Bộ kiểm thử tự động end-to-end (chạy trên DB & outbox tạm riêng biệt).

## Chạy thử cục bộ an toàn
```powershell
 # Mở terminal tại thư mục chứa index.html
python server\server.py
```
- Trang khách đặt Merch & Tra cứu QR: `http://127.0.0.1:8787/index.html#merch-section`
- Web BTC quét QR & Quản lý đơn: `http://127.0.0.1:8787/btc-checkin.html`
- Mặc định `RESOL_EMAIL_MODE=outbox`: khi `btc_admin` bấm **Xác nhận TT & Gửi QR**, email QR được tạo và lưu vào `server/data/outbox/<orderCode>.eml` & `.html` (KHÔNG gửi mail thật ra ngoài). Có thể bấm **Xem mail QR** ngay trong web BTC.

## Chạy kiểm thử tự động End-to-End (không chạm DB thật)
```powershell
node tests/test_payment.js
node tests/test_apps_script.js
python -B tests/test_e2e.py
```
Bộ kiểm thử dùng Node.js và Python có cài numpy, opencv-python. Mô phỏng Apps Script chạy với bảng và hộp thư trong bộ nhớ.

## Mở bán qua GitHub Pages
Xem [hướng dẫn kết nối Google](apps-script/README.md). Khi chưa có Web App Merch, trang công khai cho sao chép giỏ hàng và liên hệ BTC. Không thu tiền trước khi lưu đơn.

Sau khi lưu đơn, VietQR dùng tài khoản Vietcombank 1064113503 của NGUYEN VAN ANH, số tiền do máy chủ tính và mã đơn bỏ dấu gạch nối. Khách kiểm tra thông tin trên ứng dụng ngân hàng trước khi xác nhận. BTC đối chiếu giao dịch với sao kê, xác nhận đã nhận tiền rồi hệ thống mới gửi vé. Mỗi vé được xác nhận một lần tại cùng điểm vào cửa và giao Merch.
