# Kết nối Merch với Google Sheets

Giữ nguyên dự án đăng ký ban nhạc trong RESOL2027_AppsScript_Final.js. Dùng một dự án riêng cho Merch.

1. Từ bảng riêng RESOL_2027_MERCH_ORDERS, chọn **Tiện ích mở rộng → Apps Script**. Chỉ cấp quyền sửa bảng cho quản trị viên tin cậy.
2. Dán [Code.gs](Code.gs), lưu và chạy **setupResolMerch**. Duyệt quyền quản lý bảng và gửi email. Quay về bảng để lưu hai mật khẩu hiển thị một lần vào trình quản lý mật khẩu. Tài khoản btc_admin xác nhận thanh toán, btc_booth chỉ xử lý tại quầy.
3. Hàm thiết lập kiểm tra Orders và Audit_Logs, tạo khóa QR_SECRET, SESSION_SECRET, BTC_USERS_JSON, SPREADSHEET_ID và bật AUTO_SEND_EMAIL cho cấu hình mới. Chạy lại giữ nguyên khóa, tài khoản và đơn. Không ghi mật khẩu, khóa hay dữ liệu đơn vào Git.
4. Chọn **Deploy → New deployment → Web app**. Chọn **Execute as Me**, **Who has access Anyone** để khách có thể đặt hàng. Bảng tính vẫn riêng tư. Các thao tác BTC cần phiên đăng nhập.
5. Kiểm tra đường dẫn Web App kết thúc bằng /exec với ?action=health. Trường service phải là resol-2027-merch-checkin-gas. Gán URL /exec không kèm tham số cho appsScriptUrl trong [config.js](../config.js) và cập nhật GitHub Pages. Trang khách và trang BTC cùng dùng URL này.
6. Kiểm tra đăng nhập BTC, trạng thái đơn, hộp thư và camera trên HTTPS trước khi mở bán. Không đánh dấu đã thu tiền khi chưa đối chiếu sao kê. Nếu email lỗi, dùng nút gửi lại sau khi kiểm tra quyền MailApp và hạn mức.

Với dự án Apps Script độc lập, đặt SPREADSHEET_ID và BTC_USERS_JSON đã băm trong Script Properties trước khi chạy setupResolMerch. Chỉ lưu bản ghi gồm username, role, salt và pinHash theo định dạng createHashedBtcUserRecord. Không đưa thông tin đăng nhập vào nhật ký hoặc mã triển khai.

VietQR dùng thông tin người nhận đã chốt trong mã nguồn. Khi thay tài khoản phải đồng bộ cả backend và assets/js/merch-payment.js. Nếu thông tin không khớp, trang khách sẽ ẩn mã thanh toán.
