/**
 * RESOL 2027 - BEYOND THE SOUND (IMRES - VNU-IS)
 * FILE TỔNG HỢP DUY NHẤT (API nhận hồ sơ từ Website + Menu gửi Email Kết quả Vòng 1 trên Sheet)
 * Phiên bản 24: Miễn phí 100% lệ phí dự thi, giới hạn 4-9 thành viên, chuẩn hóa tên Đêm Trao Giải Cuộc Thi Ban Nhạc Độc Lập – RESOL 2027.
 * Hướng dẫn: Mở Sheet "[IMRES] RESOL 2027..." bằng mail CLB -> Tiện ích mở rộng -> Apps Script -> Dán toàn bộ code này -> Lưu -> Triển khai -> Quản lý các lần triển khai -> Chỉnh sửa -> Phiên bản mới -> Triển khai.
 */

const SHEET_BANDS = "HoSoBanNhac";
const SHEET_MEMBERS = "ThanhVien";
const PHOTO_FOLDER_NAME = "RESOL 2027 - Anh Ban Nhac";
const SEND_CONFIRMATION_EMAIL = true;
const REGISTRATION_OPEN = false; // Đã đóng cổng đăng ký ban nhạc, sẵn sàng cho bán Tour Merch

const SENDER_NAME = "BTC RESOL 2027 - IMRES";
const REPLY_TO_EMAIL = "resol.imres@vnuis.edu.vn";
const COL_MAIL_LOG = 27; // Cột AA: Lịch Sử Gửi Mail

// ============================================================================
// PHẦN 1: API NHẬN DỮ LIỆU TỪ WEBSITE (index.html)
// ============================================================================

function doGet(e) {
  return ContentService.createTextOutput(
    JSON.stringify({ status: "ok", message: "RESOL 2027 Registration API is live!", registrationOpen: REGISTRATION_OPEN })
  ).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  if (!REGISTRATION_OPEN) {
    return ContentService.createTextOutput(
      JSON.stringify({ status: "error", message: "Cổng đăng ký ban nhạc RESOL 2027 đã chính thức đóng. Hẹn gặp bạn tại Đêm Trao Giải & đợt mở bán Tour Merch!" })
    ).setMimeType(ContentService.MimeType.JSON);
  }
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);

    const data = JSON.parse(e.postData.contents);
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const bandSheet = ss.getSheetByName(SHEET_BANDS);
    const memberSheet = ss.getSheetByName(SHEET_MEMBERS);

    if (!bandSheet || !memberSheet) {
      throw new Error("Không tìm thấy tab HoSoBanNhac hoặc ThanhVien trong Google Sheet.");
    }

    const members = Array.isArray(data.members) ? data.members : [];
    if (members.length < 4 || members.length > 9) {
      throw new Error("Số lượng thành viên phải từ 4 đến 9 người.");
    }

    // 1. Kiểm tra trùng lặp: 1 thí sinh chỉ được đăng ký 1 ban nhạc duy nhất
    const duplicateMsg = checkDuplicateMembers(memberSheet, members);
    if (duplicateMsg) {
      throw new Error(duplicateMsg);
    }

    // 2. Tạo Mã Hồ Sơ tự động (RESOL-001, RESOL-002...)
    const nextNum = Math.max(1, bandSheet.getLastRow());
    const regCode = "RESOL-" + String(nextNum).padStart(3, "0");

    // 3. Thời gian đăng ký theo giờ Việt Nam
    const timestamp = Utilities.formatDate(new Date(), "Asia/Ho_Chi_Minh", "dd/MM/yyyy HH:mm:ss");

    // 4. Lưu Ảnh Ban Nhạc lên Google Drive của CLB (Miễn phí 100% - không cần upload ảnh chuyển khoản)
    let photoUrl = "";
    if (data.photo && data.photo.base64) {
      photoUrl = saveImageToDrive(data.photo, PHOTO_FOLDER_NAME, regCode, data.bandName, "PHOTO");
    }

    const feeAmount = 0;
    const billUrl = "";
    const paymentStatus = "Miễn phí";

    // 5. Ghi vào tab HoSoBanNhac (giữ nguyên cấu trúc 26 cột A -> Z)
    bandSheet.appendRow([
      regCode,                        // A: Mã Hồ Sơ
      timestamp,                      // B: Thời Gian Đăng Ký
      data.bandName || "",            // C: Tên Ban Nhạc
      data.foundedYear || "",         // D: Năm Thành Lập
      data.baseCity || "",            // E: Tỉnh / TP
      data.socialLink || "",          // F: Mạng Xã Hội
      data.bandBio || "",             // G: Slogan / Giới Thiệu Ban Nhạc
      data.bandExperience || "",      // H: Kinh Nghiệm / Giải Thưởng
      data.leaderName || "",          // I: Họ Tên Trưởng Nhóm
      data.leaderRole || "",          // J: Vai Trò Trưởng Nhóm
      "'" + (data.leaderPhone || ""), // K: SĐT Trưởng Nhóm
      data.leaderEmail || "",         // L: Email Trưởng Nhóm
      data.leaderAddress || "",       // M: Địa Chỉ Liên Hệ
      members.length,                 // N: Số Thành Viên
      data.demoTitle || "",           // O: Tên Tác Phẩm Dự Thi
      data.demoComposer || "",        // P: Tác Giả / Bản Quyền
      data.demoDrive || "",           // Q: Link Video Live Performance (Drive)
      data.demoYoutube || "",         // R: Link YouTube
      data.demoStream || "",          // S: Link Spotify / SoundCloud
      data.techNotes || "",           // T: Ghi Chú Nhạc Cụ & Lời Bài Hát
      photoUrl,                       // U: Link Ảnh Ban Nhạc
      feeAmount,                      // V: Số Tiền Cần Đóng (0 - Miễn phí)
      billUrl,                        // W: Link Minh Chứng (Trống)
      paymentStatus,                  // X: Trạng Thái Thanh Toán ("Miễn phí")
      "Chờ duyệt",                    // Y: Trạng Thái Duyệt
      ""                              // Z: Ghi Chú BTC
    ]);

    // 6. Ghi danh sách thành viên vào tab ThanhVien (9 cột A -> I)
    const memberRows = members.map((m, idx) => [
      regCode,
      data.bandName || "",
      idx + 1,
      m.name || "",
      m.yob || "",
      m.role || "",
      m.phone ? "'" + m.phone : "",
      m.email || "",
      m.address || ""
    ]);
    memberSheet
      .getRange(memberSheet.getLastRow() + 1, 1, memberRows.length, 9)
      .setValues(memberRows);

    // 7. Gửi Email xác nhận tiếp nhận hồ sơ ngay lập tức
    if (SEND_CONFIRMATION_EMAIL && data.leaderEmail) {
      sendConfirmationEmail(data, regCode, members.length);
    }

    return ContentService.createTextOutput(
      JSON.stringify({ status: "success", regCode: regCode, photoUrl: photoUrl, billUrl: billUrl })
    ).setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ status: "error", message: err.message || err.toString() })
    ).setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}

function normalizePhone(phone) {
  return String(phone || "").replace(/[^0-9]/g, "");
}

function checkDuplicateMembers(memberSheet, newMembers) {
  const lastRow = memberSheet.getLastRow();
  if (lastRow < 2) return null;

  const existing = memberSheet.getRange(2, 1, lastRow - 1, 8).getValues();
  const phoneMap = {};
  const emailMap = {};

  existing.forEach((row) => {
    const bandName = row[1];
    const p = normalizePhone(row[6]);
    const e = String(row[7] || "").trim().toLowerCase();
    if (p.length >= 9) phoneMap[p] = bandName;
    if (e) emailMap[e] = bandName;
  });

  for (let i = 0; i < newMembers.length; i++) {
    const m = newMembers[i];
    const p = normalizePhone(m.phone);
    const e = String(m.email || "").trim().toLowerCase();
    if (p && phoneMap[p]) {
      return `Thành viên "${m.name}" (SĐT ${m.phone}) đã đăng ký trong ban nhạc "${phoneMap[p]}". Mỗi thí sinh chỉ được đăng ký 1 ban nhạc duy nhất.`;
    }
    if (e && emailMap[e]) {
      return `Thành viên "${m.name}" (Email ${m.email}) đã đăng ký trong ban nhạc "${emailMap[e]}". Mỗi thí sinh chỉ được đăng ký 1 ban nhạc duy nhất.`;
    }
  }
  return null;
}

function saveImageToDrive(imgObj, folderName, regCode, bandName, prefix) {
  const folders = DriveApp.getFoldersByName(folderName);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);

  const safeBand = (bandName || "Band").replace(/[^a-zA-Z0-9À-ỹ _-]/g, "").trim();
  const ext = (imgObj.name && imgObj.name.includes("."))
    ? imgObj.name.split(".").pop()
    : "jpg";
  const fileName = `${regCode}_${prefix}_${safeBand}.${ext}`;

  const decoded = Utilities.base64Decode(imgObj.base64);
  const blob = Utilities.newBlob(decoded, imgObj.mimeType || "image/jpeg", fileName);
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return file.getUrl();
}

function sendConfirmationEmail(data, regCode, memberCount) {
  const subject = `[RESOL 2027 x IMRES] Xác nhận đăng ký thành công - ${data.bandName} (${regCode})`;
  const qrImgUrl = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(regCode)}`;

  const htmlBody = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #180e29; color: #ecdcff; padding: 28px; border-radius: 16px; border: 1px solid #d946ef;">
      <h2 style="color: #fbabff; margin-top: 0;">BEYOND THE SOUND • RESOL 2027</h2>
      <p>Chào <b>${data.leaderName}</b> và ban nhạc <b>${data.bandName}</b>,</p>
      <p>Ban Tổ Chức <b>IMRES - CLB Kỹ Năng &amp; Sự Kiện (VNU-IS)</b> xác nhận đã tiếp nhận thành công hồ sơ đăng ký Vòng Sơ Loại của ban nhạc. Hồ sơ của các bạn sẽ được chuyển trực tiếp tới Hội Đồng Chuyên Môn để thẩm định Vòng Sơ Loại.</p>
      <div style="background: #251a36; padding: 16px; border-radius: 12px; border: 1px solid #a855f7; margin: 20px 0;">
        <p style="margin: 4px 0;"><b>Mã Hồ Sơ:</b> <span style="color: #f5d76e; font-size: 18px;">${regCode}</span></p>
        <p style="margin: 4px 0;"><b>Tên Ban Nhạc:</b> ${data.bandName}</p>
        <p style="margin: 4px 0;"><b>Số thành viên:</b> ${memberCount} người</p>
        <p style="margin: 4px 0;"><b>Tác phẩm dự thi:</b> ${data.demoTitle}</p>
        <p style="margin: 4px 0;"><b>Link Video Live:</b> <a href="${data.demoDrive}" style="color: #fbabff;">${data.demoDrive}</a></p>
        <p style="margin: 4px 0;"><b>Lệ phí dự thi:</b> <span style="color: #4ade80; font-weight: bold;">Miễn phí 100%</span></p>
      </div>
      <div style="background: #251a36; padding: 16px; border-radius: 12px; border: 1px solid #a855f7; margin: 20px 0; text-align: center;">
        <p style="margin: 0 0 8px 0;"><b>MÃ QR CHECK-IN HỒ SƠ:</b> <span style="color: #f5d76e;">${regCode}</span></p>
        <img src="${qrImgUrl}" alt="QR ${regCode}" style="width: 150px; height: 150px; background: #fff; padding: 8px; border-radius: 10px;">
        <p style="font-size: 12px; color: #d6c0d3; margin: 8px 0 0 0;">Vui lòng lưu lại mã QR này để sử dụng khi check-in tại Đêm Trao Giải Cuộc Thi Ban Nhạc Độc Lập – RESOL 2027.</p>
      </div>
      <p style="font-size: 13px; color: #d6c0d3;">Lưu ý: Vui lòng đảm bảo link Google Drive Video Live Performance đã bật quyền <b>"Bất kỳ ai có liên kết đều có thể xem"</b> để Hội Đồng Chuyên Môn thẩm định thuận lợi.</p>
      <hr style="border: none; border-top: 1px solid #524251; margin: 20px 0;">
      <p style="font-size: 12px; color: #d6c0d3; margin-bottom: 0;">
        <b>IMRES - Câu lạc bộ Kỹ Năng &amp; Sự Kiện (VNU-IS)</b><br>
        Hotline: 0988 150 705 (Mr. Huy Hoàng) / 0353 292 007 (Ms. Khánh Ly)<br>
        Email: resol.imres@vnuis.edu.vn • Fanpage: fb.com/RESOL2027 | fb.com/IMRESClub
      </p>
    </div>
  `;
  MailApp.sendEmail({
    to: data.leaderEmail,
    subject: subject,
    htmlBody: htmlBody,
    name: SENDER_NAME,
    replyTo: REPLY_TO_EMAIL
  });
}

// ============================================================================
// PHẦN 2: MENU GỬI MAIL KẾT QUẢ VÒNG 1 TRÊN SHEET
// ============================================================================

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("🎸 RESOL 2027")
    .addItem("1. Gửi mail Kết quả Vòng Sơ Loại (Theo cột Y)", "sendBatchRound1Results")
    .addSeparator()
    .addItem("Test / Gửi lại mail Kết quả Vòng 1 cho dòng đang chọn", "sendRound1ResultForActiveRow")
    .addToUi();
}

function ensureMailLogHeader(sheet) {
  if (!sheet.getRange(1, COL_MAIL_LOG).getValue()) {
    sheet.getRange(1, COL_MAIL_LOG).setValue("Lịch Sử Gửi Mail").setFontWeight("bold");
  }
}

function sendBatchRound1Results() {
  const ui = SpreadsheetApp.getUi();
  const confirm = ui.alert(
    "Xác nhận gửi kết quả Vòng 1",
    "Hệ thống sẽ gửi mail cho các ban nhạc có trạng thái ở cột Y (Hợp lệ - Qua sơ loại / Cần bổ sung / Không hợp lệ) và chưa từng gửi kết quả. Tiếp tục?",
    ui.ButtonSet.YES_NO
  );
  if (confirm !== ui.Button.YES) return;

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_BANDS);
  ensureMailLogHeader(sheet);

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return ui.alert("Chưa có hồ sơ nào trong bảng.");

  const data = sheet.getRange(2, 1, lastRow - 1, COL_MAIL_LOG).getValues();
  let sentCount = 0;

  data.forEach((row, idx) => {
    const reviewStatus = row[24]; // Cột Y
    const mailLog = String(row[COL_MAIL_LOG - 1] || "");
    const email = row[11];        // Cột L

    if (!email || reviewStatus === "Chờ duyệt" || !reviewStatus) return;

    const tagPrefix = reviewStatus === "Cần bổ sung" ? "[YEU_CAU_BO_SUNG" : "[KQ_VONG_1";
    if (mailLog.includes(tagPrefix)) return;

    sendRound1ResultEmail(row, reviewStatus);
    const timeStr = Utilities.formatDate(new Date(), "Asia/Ho_Chi_Minh", "dd/MM HH:mm");
    sheet.getRange(idx + 2, COL_MAIL_LOG).setValue((mailLog + ` ${tagPrefix} ${timeStr}]`).trim());
    sentCount++;
  });

  ui.alert(`Hoàn tất! Đã gửi ${sentCount} email thông báo theo trạng thái cột Y.`);
}

function sendRound1ResultForActiveRow() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  if (sheet.getName() !== SHEET_BANDS) {
    return ui.alert("Vui lòng chọn 1 dòng trong tab HoSoBanNhac.");
  }
  const rowIdx = sheet.getActiveRange().getRow();
  if (rowIdx < 2) return ui.alert("Vui lòng chọn từ dòng 2 trở xuống.");

  ensureMailLogHeader(sheet);
  const row = sheet.getRange(rowIdx, 1, 1, COL_MAIL_LOG).getValues()[0];
  const email = row[11];
  const reviewStatus = row[24];

  if (!email) return ui.alert("Dòng này không có Email Trưởng nhóm.");
  if (!reviewStatus || reviewStatus === "Chờ duyệt") {
    return ui.alert("Vui lòng cập nhật Trạng Thái Duyệt ở cột Y (Hợp lệ - Qua sơ loại / Cần bổ sung / Không hợp lệ) trước khi gửi mail.");
  }

  sendRound1ResultEmail(row, reviewStatus);
  const timeStr = Utilities.formatDate(new Date(), "Asia/Ho_Chi_Minh", "dd/MM HH:mm");
  const tagPrefix = reviewStatus === "Cần bổ sung" ? "[YEU_CAU_BO_SUNG" : "[KQ_VONG_1";
  const oldLog = String(row[COL_MAIL_LOG - 1] || "");
  sheet.getRange(rowIdx, COL_MAIL_LOG).setValue((oldLog + ` ${tagPrefix} ${timeStr}]`).trim());
  ui.alert(`Đã gửi email kết quả (${reviewStatus}) cho ban nhạc "${row[2]}" (${email}).`);
}

function sendRound1ResultEmail(row, status) {
  const regCode = row[0];
  const bandName = row[2];
  const leaderName = row[8];
  const leaderEmail = row[11];
  const btcNote = row[25] || "Vui lòng liên hệ BTC để biết thêm chi tiết.";

  let subject = "";
  let bodyContent = "";

  if (status === "Hợp lệ - Qua sơ loại") {
    subject = `[RESOL 2027] CHÚC MỪNG ${bandName} CHÍNH THỨC BƯỚC VÀO ĐÊM TRAO GIẢI RESOL 2027!`;
    bodyContent = `
      <p>Xin chúc mừng ban nhạc <b>${bandName}</b> (Mã hồ sơ: <b style="color:#f5d76e;">${regCode}</b>) đã xuất sắc vượt qua Vòng Sơ Loại và chính thức góp mặt tại <b>Đêm Trao Giải Cuộc Thi Ban Nhạc Độc Lập – RESOL 2027</b>!</p>
      <p>BTC sẽ gửi hướng dẫn chi tiết về <b>sơ đồ sân khấu chuẩn</b>, lịch nộp <b>Technical Rider</b> (trước đêm diễn 5 ngày) và lịch <b>Soundcheck</b> trong email tiếp theo.</p>
    `;
  } else if (status === "Cần bổ sung") {
    subject = `[RESOL 2027] Yêu cầu bổ sung hồ sơ dự thi - ${bandName} (${regCode})`;
    bodyContent = `
      <p>Hồ sơ của ban nhạc <b>${bandName}</b> (<b>${regCode}</b>) hiện cần bổ sung/chỉnh sửa thông tin trước khi thẩm định:</p>
      <div style="background: #251a36; padding: 14px; border-left: 4px solid #f5d76e; border-radius: 8px; margin: 16px 0;">
        <b>Ghi chú từ BTC:</b> ${btcNote}
      </div>
      <p>Vui lòng phản hồi trực tiếp email này sớm nhất để hoàn thiện hồ sơ.</p>
    `;
  } else {
    subject = `[RESOL 2027] Thông báo kết quả Vòng Sơ Loại - ${bandName} (${regCode})`;
    bodyContent = `
      <p>Cảm ơn ban nhạc <b>${bandName}</b> đã mang đến màu sắc âm nhạc đầy tâm huyết cho <b>RESOL 2027</b>. Rất tiếc lần này ban nhạc chưa thể đồng hành tiếp tại <b>Đêm Trao Giải Cuộc Thi Ban Nhạc Độc Lập – RESOL 2027</b>.</p>
      <p>BTC rất trân trọng sự tham gia của các bạn và hy vọng sẽ được chào đón ban nhạc tại các sự kiện sắp tới của IMRES.</p>
    `;
  }

  const htmlBody = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #180e29; color: #ecdcff; padding: 28px; border-radius: 16px; border: 1px solid #d946ef;">
      <h2 style="color: #fbabff; margin-top: 0;">BEYOND THE SOUND • RESOL 2027</h2>
      <p>Chào <b>${leaderName}</b> và ban nhạc <b>${bandName}</b>,</p>
      ${bodyContent}
      <hr style="border: none; border-top: 1px solid #524251; margin: 20px 0;">
      <p style="font-size: 12px; color: #d6c0d3; margin-bottom: 0;">
        <b>IMRES - CLB Kỹ Năng &amp; Sự Kiện (VNU-IS)</b><br>
        Hotline: 0988 150 705 (Mr. Huy Hoàng) / 0353 292 007 (Ms. Khánh Ly)<br>
        Email: resol.imres@vnuis.edu.vn • Fanpage: fb.com/RESOL2027 | fb.com/IMRESClub
      </p>
    </div>
  `;

  MailApp.sendEmail({
    to: leaderEmail,
    subject: subject,
    htmlBody: htmlBody,
    name: SENDER_NAME,
    replyTo: REPLY_TO_EMAIL
  });
}
