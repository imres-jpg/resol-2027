/**
 * RESOL 2027 — Google Apps Script Backend cho Mua Merch & QR Check-in Booth
 *
 * Quan trọng:
 * - Tách hoàn toàn khỏi Google Sheet / Apps Script đăng ký ban nhạc của repo resol-2027.
 * - Khởi tạo spreadsheet mới với 0 đơn, doanh thu = 0, đã nhận = 0.
 * - Không lưu bí mật trong mã nguồn: cấu hình qua Project Settings -> Script Properties:
 *     SPREADSHEET_ID   : ID của Google Sheet riêng cho Merch (tùy chọn nếu script gắn trực tiếp vào Sheet)
 *     QR_SECRET        : Chuỗi bí mật >= 32 ký tự để ký HMAC-SHA256 mã QR nhận hàng
 *     SESSION_SECRET   : Chuỗi bí mật >= 32 ký tự để ký token phiên đăng nhập BTC
 *     BTC_USERS_JSON   : JSON mảng tài khoản BTC đã băm SHA-256 kèm salt, ví dụ:
 *                        [{"username":"btc_admin","role":"admin","salt":"...","pinHash":"..."}]
 *                        (dùng hàm setupResolMerch() một lần trong Apps Script Editor để sinh)
 *     BANK_INFO_JSON   : (Tùy chọn) {"bankName":"...","accountNumber":"...","accountOwner":"..."}
 *     AUTO_SEND_EMAIL  : Đặt "true" để tự động gửi email chứa ảnh QR PNG từ địa chỉ CLB khi admin xác nhận thanh toán.
 *
 * Giao thức tương thích 100% với frontend `44-checkin/index.html` và `44-checkin/btc-checkin.html`
 * thông qua tham số `action` trong POST JSON (hoặc GET ?action=health|catalog).
 */

const MERCH_SENDER = "imres@vnuis.edu.vn";
const RESOL_PREORDER_END_MS = Date.parse("2027-01-08T23:59:59+07:00");
const RESOL_SESSION_TTL_SEC = 12 * 3600;
const RESOL_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const RESOL_ORDER_CODE_RE = /^RSL27-M-[2-9A-HJ-NP-Z]{6}$/;
const RESOL_PHONE_RE = /^0\d{8,10}$/;
const RESOL_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const RESOL_MERCH_CATALOG = {
  "RS-01": { id: "RS-01", code: "RS-01", name: "Áo Raglan Tay Dài", regularPrice: 299000, preorderPrice: 269000, sizes: ["S", "M", "L", "XL"] },
  "RS-02": { id: "RS-02", code: "RS-02", name: "Mũ Washed Distressed", regularPrice: 199000, preorderPrice: 179000, sizes: [] },
  "RS-03": { id: "RS-03", code: "RS-03", name: "Khăn Bandana Flame & Vinyl", regularPrice: 89000, preorderPrice: 80000, sizes: [] },
  "RS-04": { id: "RS-04", code: "RS-04", name: "Móc Khóa Acrylic Trái Tim", regularPrice: 29000, preorderPrice: 26000, sizes: [] },
  "FULL-SET": { id: "FULL-SET", code: "FULL-SET", name: "Full Set 04 Món Merch RESOL 2027", regularPrice: 589000, preorderPrice: 530100, sizes: ["S", "M", "L", "XL"] },
  "CB-01": { id: "CB-01", code: "CB-01", name: "Áo Raglan + Mũ Washed", regularPrice: 479000, preorderPrice: 431100, sizes: ["S", "M", "L", "XL"] },
  "CB-02": { id: "CB-02", code: "CB-02", name: "Áo Raglan + Bandana", regularPrice: 369000, preorderPrice: 332100, sizes: ["S", "M", "L", "XL"] },
  "CB-03": { id: "CB-03", code: "CB-03", name: "Mũ Washed + Bandana + Móc khóa", regularPrice: 299000, preorderPrice: 269100, sizes: [] },
  "CB-04": { id: "CB-04", code: "CB-04", name: "Bandana + Móc khóa", regularPrice: 110000, preorderPrice: 99000, sizes: [] }
};

const ORDERS_HEADERS = [
  "orderCode", "createdAt", "updatedAt", "pricingTier",
  "buyerName", "buyerPhone", "buyerEmail", "fulfillment",
  "shippingAddress", "note", "itemsJson", "totalQty",
  "regularSubtotal", "discountAmount", "shippingFee", "grandTotal",
  "transferSyntax", "orderStatus", "paymentStatus", "paidAt",
  "paidBy", "paymentRef", "qrNonce", "checkinStatus",
  "checkedInAt", "checkedInBy", "checkinMethod", "checkinNote",
  "emailStatus", "emailSentAt", "emailError"
];

const LOGS_HEADERS = [
  "createdAt", "eventType", "orderCode", "actor", "role", "outcome", "detailJson"
];

/** Chạy hàm này 1 lần trong Apps Script Editor để khởi tạo 2 tab trống (0 đơn) và kiểm tra Script Properties. */
// Run once in the standalone editor. Only the source tabs are used by the order API.
function setupVietnameseSheets() {
  const ss = getMerchSpreadsheet_();
  const orders = ensureSheetWithHeaders_(ss,"Orders",ORDERS_HEADERS);
  const logs = ensureSheetWithHeaders_(ss,"Audit_Logs",LOGS_HEADERS);
  const props = PropertiesService.getScriptProperties();
  const sheetFor = (name,index,key) => {
    let sheet = ss.getSheetByName(name);
    if (!sheet) {
      if (props.getProperty(key)) throw Error("Kiểm tra lại tên trang "+name);
      sheet = ss.insertSheet(name,index);
      props.setProperty(key,String(sheet.getSheetId()));
    }
    if (props.getProperty(key) !== String(sheet.getSheetId())) throw Error("Trùng tên trang "+name);
    return sheet;
  };
  const view = sheetFor("Đơn hàng",0,"VIEW_ORDERS_ID");
  const journal = sheetFor("Nhật ký",1,"VIEW_LOGS_ID");
  const roster = sheetFor(ROSTER,2,"VIEW_BTC_ID");
  const protect = sh => {
    const guard = sh.getProtections(SpreadsheetApp.ProtectionType.SHEET)[0] || sh.protect();
    guard.setDescription("RESOL · Chỉ chủ sở hữu chỉnh sửa");
    guard.setWarningOnly(false);
    const editors = guard.getEditors();
    if (editors.length) guard.removeEditors(editors);
    if (guard.canDomainEdit()) guard.setDomainEdit(false);
  };
  protect(roster);
  const header = (sh,title,subtitle,labels,widths,rows) => {
    if (sh.getMaxRows() < rows) sh.insertRowsAfter(sh.getMaxRows(),rows-sh.getMaxRows());
    sh.setHiddenGridlines(true);
    sh.setFrozenRows(4);
    sh.setTabColor("#711f45");
    widths.forEach((w,i)=>sh.setColumnWidth(i+1,w));
    const block = sh.getRange(1,1,rows,widths.length);
    block.setFontFamily("Arial").setVerticalAlignment("middle").setFontSize(11).setFontColor("#33182a");
    sh.setRowHeights(1,rows,36);
    sh.setRowHeight(1,46);
    sh.getRange(1,1,1,widths.length).setBackground("#420923");
    sh.getRange(2,1,1,widths.length).setBackground("#f9e7ed");
    sh.getRange(3,1,1,widths.length).setBackground("#fff6ed");
    sh.getRange(1,1,1,4).merge().setValue("  RESOL   /   "+title).setFontSize(16).setFontWeight("bold").setFontColor("#fff4de");
    sh.getRange(2,1,1,Math.min(widths.length,5)).merge().setValue("  "+subtitle).setFontSize(10).setWrap(true);
    sh.getRange(4,1,1,widths.length).setValues([labels]).setBackground("#782849").setFontColor("#ffffff").setFontWeight("bold").setWrap(true);
    sh.getRange(5,1,rows-4,widths.length).setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
    sh.getRange(5,1,rows-4,1).setFontWeight("bold").setFontColor("#702044");
    sh.setConditionalFormatRules([SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied("=ISEVEN(ROW())").setBackground("#faf3f6").setRanges([sh.getRange(5,1,rows-4,widths.length)]).build()]);
  };
  const tint = (sh,col,values) => {
    const range=sh.getRange(col+"5:"+col);
    const rules=Object.keys(values).map(label=>SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(label)
      .setBackground(values[label][0]).setFontColor(values[label][1]).setBold(true).setRanges([range]).build());
    sh.setConditionalFormatRules(rules.concat(sh.getConditionalFormatRules()));
  };
  const green=["#d6f4e6","#0d593d"], amber=["#fff0cc","#784300"],red=["#ffe1e1","#902230"];
  header(roster,"TÀI KHOẢN BTC","Đối chiếu tên và mã với người yêu cầu, rồi chọn quyền ở cột C. Không nhập mật khẩu vào bảng.",
    ["Tên đăng nhập","Mã đối chiếu","Quyền truy cập","Thời gian tạo","Người tạo"],[165,190,184,170,165],504);
  const existingRoles = roster.getRange("C5:C504").getValues();
  let migratedRoles = 0;
  for (let i = 0; i < existingRoles.length; i++) {
    if (existingRoles[i][0] === "Nhân viên quầy") { existingRoles[i][0] = "Thành viên"; migratedRoles++; }
  }
  if (migratedRoles) roster.getRange("C5:C504").setValues(existingRoles);
  roster.getRange("A3:E3").merge().setValue("  Quản trị: duyệt tiền & tạo tài khoản   •   BTC: xem doanh thu, kiểm vé & giao hàng   •   Thành viên: kiểm vé & giao hàng   •   Khóa: ngừng truy cập").setFontSize(10).setWrap(true);
  roster.getRange("C5:C504").setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(["Chờ duyệt","Quản trị","BTC","Thành viên","Khóa"],true).setAllowInvalid(false).build());
  roster.getRange("A5:B504").setNumberFormat("@");
  tint(roster,"C",{"Chờ duyệt":amber,"Quản trị":green,"BTC":["#e4edff","#203d74"],"Thành viên":["#ede9fe","#4c1d95"],"Khóa":red});
  props.setProperty("MERCH_ROSTER_ID",String(roster.getSheetId()));
  const orderRows=Math.max(2005,orders.getMaxRows()+4);
  const logRows=Math.max(4005,logs.getMaxRows()+4);
  header(view,"ĐƠN HÀNG MERCH","Đối soát theo mã đơn và nội dung chuyển khoản. Xác nhận tiền và giao hàng trên trang BTC.",
    ["Mã đơn","Người mua","Điện thoại","Số tiền","Thanh toán","Nhận hàng","Vé qua email","Nội dung chuyển khoản","Sản phẩm • Cỡ • SL","Email","Đặt lúc","Thu tiền lúc","Người thu","Giao lúc","Người giao","Ghi chú"],
    [163,200,135,132,147,137,129,188,385,255,176,176,146,176,150,270],orderRows);
  header(journal,"NHẬT KÝ XỬ LÝ","Lịch sử cập nhật tự động theo giờ Việt Nam. Đối chiếu bằng mã đơn ở cột B.",
    ["Thời gian","Mã đơn","Thao tác","Kết quả","Người thực hiện","Vai trò"],[175,162,215,195,177,160],logRows);
  journal.getRange("A3:D3").merge().setValue("  Tìm nhanh mã đơn bằng Ctrl + F hoặc ⌘ + F.").setFontSize(10);
  const set = (sh,formulas) => sh.getRange(5,1,1,formulas.length).setFormulas([formulas.map(x=>"=ARRAYFORMULA("+x+")")]);
  const date = ref => 'IF('+ref+'="";"";MID('+ref+';9;2)&"/"&MID('+ref+';6;2)&"/"&LEFT('+ref+';4)&"  "&MID('+ref+';12;5))';
  const translate=(ref,dict)=>Object.keys(dict).reverse().reduce((expr,k)=>'IF('+ref+'="'+k+'";"'+dict[k]+'";'+expr+')',ref);
  const o = 'Orders!', a='Audit_Logs!';
  const items = 'REGEXREPLACE(REGEXREPLACE(Orders!K2:K;"[^{}]*\\{[^{}]*?""name"":""([^""]+)"",""size"":""([^""]+)"",""qty"":([0-9]+)[^{}]*\\}";"$1 · $2 × $3"&CHAR(10));"\\]$";"")';
  set(view,[o+"A2:A",o+"E2:E",o+"F2:F",o+"P2:P",'IF(Orders!R2:R="CANCELLED";"Đã hủy";'+translate(o+"S2:S",{PENDING_PAYMENT:"Chờ thanh toán",PAID:"Đã thu"})+')',
    'IF(Orders!R2:R="CANCELLED";"Đã hủy";'+translate(o+"X2:X",{CHECKED_IN:"Đã giao",NOT_CHECKED_IN:"Chưa giao"})+')',
    translate(o+"AC2:AC",{NOT_SENT:"Chưa gửi",SENT:"Đã gửi",FAILED:"Lỗi gửi",DISABLED:"Tắt gửi"}),o+"Q2:Q",items,o+"G2:G",date(o+"B2:B"),date(o+"T2:T"),o+"U2:U",date(o+"Y2:Y"),o+"Z2:Z",o+"J2:J"]);
  view.getRange("I5:I").setWrap(true);
  view.getRange("D5:D").setNumberFormat('#,##0" ₫"');
  view.getRange("A3:D3").setFormulas([['="  Tổng đơn  ·  "&COUNTA(Orders!A2:A)','="  Chờ thu  ·  "&COUNTIF(E5:E;"Chờ thanh toán")','="  Đã giao  ·  "&COUNTIF(F5:F;"Đã giao")','=SUMIF(E5:E;"Đã thu";D5:D)']]).setFontWeight("bold").setFontSize(10);
  view.getRange("D3").setNumberFormat('#,##0" ₫"').setNote("Doanh thu đã xác nhận, không gồm đơn hủy");
  view.getRange("E3:F3").merge().setValue("  ← Doanh thu đã thu");
  tint(view,"E",{"Đã thu":green,"Đã hủy":red,"Chờ thanh toán":amber});
  tint(view,"F",{"Đã giao":green,"Chưa giao":amber});
  tint(view,"G",{"Đã gửi":green,"Lỗi gửi":red});
  set(journal,[date(a+"A2:A"),a+"C2:C",translate(a+"B2:B",{ORDER_CREATED:"Đặt hàng",PAYMENT_CONFIRMED:"Xác nhận thu tiền",QR_EMAIL_SENT:"Gửi vé",QR_EMAIL_RESENT:"Gửi lại vé",QR_EMAIL_FAILED:"Lỗi gửi vé",ORDER_CANCELLED:"Hủy đơn",CHECKIN_VERIFY:"Kiểm tra vé",CHECKIN_BLOCKED:"Chặn giao hàng",CHECKIN_CONFIRMED:"Vào cửa và nhận hàng"}),
    translate(a+"F2:F",{OK:"Thành công",ELIGIBLE:"Đủ điều kiện",FAILED:"Thất bại",SENT:"Đã gửi",CHECKED_IN:"Đã giao",ALREADY_CHECKED_IN:"Đã giao trước đó",INVALID_CODE:"Sai mã",INVALID_QR:"QR không hợp lệ",UNPAID_ORDER:"Chưa thanh toán",ORDER_NOT_FOUND:"Không tìm thấy đơn",TAMPERED_QR:"Sai mã vé",ORDER_CANCELLED:"Đơn đã hủy"}),translate(a+"D2:D",{customer:"Khách hàng"}),translate(a+"E2:E",{admin:"Quản trị",btc:"BTC",checkin_staff:"Thành viên",customer:"Khách hàng"})]);
  tint(journal,"D",{"Thành công":green,"Đã giao":green,"Đã gửi":green,"Thất bại":red,"Đã giao trước đó":red});
  SpreadsheetApp.flush();
  for(const sh of [view,journal]){
    const cells=sh.getRange(3,1,3,sh.getLastColumn()).getDisplayValues().flat();
    if(cells.some(v=>/^#(REF!|VALUE!|ERROR!|NAME\?|N\/A|NUM!)/.test(v))) throw Error("Kiểm tra công thức "+sh.getName());
    protect(sh);
  }
  ss.setActiveSheet(view);
  orders.hideSheet();
  logs.hideSheet();
  const empty=ss.getSheetByName("Trang tính1");
  if(empty && !empty.getLastRow()) empty.hideSheet();
  Logger.log("Đã kiểm tra giao diện. Đơn: "+(orders.getLastRow()-1)+", nhật ký: "+(logs.getLastRow()-1));
}

// Non-destructive helper to update the 3-tier role list on the existing sheet.
function syncBtcRolesSheet() {
  const ss = getMerchSpreadsheet_();
  const props = PropertiesService.getScriptProperties();
  const roster = ss.getSheetByName(ROSTER);
  if (!roster || String(roster.getSheetId()) !== props.getProperty("MERCH_ROSTER_ID")) {
    throw new Error("Không tìm thấy đúng tab Tài khoản BTC.");
  }
  const roleRange = roster.getRange("C5:C504");
  const values = roleRange.getValues();
  let migrated = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i][0] === "Nhân viên quầy") {
      values[i][0] = "Thành viên";
      migrated++;
    }
  }
  if (migrated) roleRange.setValues(values);
  roster.getRange("A3:E3").setValue("  Quản trị: duyệt tiền & tạo tài khoản   •   BTC: xem doanh thu, kiểm vé & giao hàng   •   Thành viên: kiểm vé & giao hàng   •   Khóa: ngừng truy cập");
  roleRange.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(["Chờ duyệt","Quản trị","BTC","Thành viên","Khóa"],true).setAllowInvalid(false).build());
  const palette = {"Chờ duyệt":["#fff0cc","#784300"],"Quản trị":["#d6f4e6","#0d593d"],"BTC":["#e4edff","#203d74"],"Thành viên":["#ede9fe","#4c1d95"],"Khóa":["#ffe1e1","#902230"]};
  const roleRules = Object.keys(palette).map(label => SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(label)
    .setBackground(palette[label][0]).setFontColor(palette[label][1]).setBold(true).setRanges([roster.getRange("C5:C")]).build());
  const zebraRule = SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied("=ISEVEN(ROW())").setBackground("#faf3f6").setRanges([roster.getRange(5,1,roster.getMaxRows()-4,5)]).build();
  roster.setConditionalFormatRules(roleRules.concat([zebraRule]));
  const journal = ss.getSheetByName("Nhật ký");
  if (journal && String(journal.getSheetId()) === props.getProperty("VIEW_LOGS_ID")) {
    journal.getRange("F5").setFormula('=ARRAYFORMULA(IF(Audit_Logs!E2:E="admin";"Quản trị";IF(Audit_Logs!E2:E="btc";"BTC";IF(Audit_Logs!E2:E="checkin_staff";"Thành viên";IF(Audit_Logs!E2:E="customer";"Khách hàng";Audit_Logs!E2:E)))))');
  }
  SpreadsheetApp.flush();
  Logger.log("Đã cập nhật 3 cấp quyền (Quản trị, BTC, Thành viên). Đã chuyển nhãn cũ: " + migrated);
}

function initResolMerchSpreadsheet() {
  const ss = getMerchSpreadsheet_();
  ensureSheetWithHeaders_(ss, "Orders", ORDERS_HEADERS);
  ensureSheetWithHeaders_(ss, "Audit_Logs", LOGS_HEADERS);
  Logger.log("Đã kiểm tra Orders và Audit_Logs.");
}

/** Tiện ích nội bộ chạy 1 lần trong Apps Script Editor để băm PIN BTC trước khi lưu vào BTC_USERS_JSON. */
function createHashedBtcUserRecord(username, plainPin, role) {
  if (role !== "admin" && role !== "btc" && role !== "checkin_staff") {
    throw new Error("role phải là 'admin', 'btc' hoặc 'checkin_staff'");
  }
  const salt = randomHex_(16);
  const pinHash = sha256Hex_(salt + ":" + plainPin);
  const rec = { username: String(username).trim(), role: role, salt: salt, pinHash: pinHash };
  return rec;
}

// Bound projects can display generated credentials in the spreadsheet UI.
// Standalone projects must provide pre-hashed accounts before the first run.
function setupResolMerch() {
  const bound = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty("SPREADSHEET_ID");
  if (!bound && !id) throw new Error("Cần SPREADSHEET_ID cho dự án độc lập.");
  const ss = bound || SpreadsheetApp.openById(id);
  const ui = bound ? SpreadsheetApp.getUi() : null;
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  let credentials = "";
  try {
    if (props.getProperty("SPREADSHEET_ID") && props.getProperty("SPREADSHEET_ID") !== ss.getId()) {
      throw new Error("Dự án đang kết nối bảng khác. Dừng để bảo vệ đơn đã lưu.");
    }
    const changes = { SPREADSHEET_ID: ss.getId() };
    ["QR_SECRET", "SESSION_SECRET"].forEach(function (key) {
      if (!props.getProperty(key)) changes[key] = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, "");
    });
    if (!props.getProperty("BTC_USERS_JSON")) {
      if (!ui) throw new Error("Cần BTC_USERS_JSON đã băm cho dự án độc lập.");
      const users = [["btc_admin", "admin"], ["btc_booth", "checkin_staff"]].map(function (pair) {
        const password = Utilities.getUuid().replace(/-/g, "");
        credentials += pair[0] + " — " + password + "\n";
        return createHashedBtcUserRecord(pair[0], password, pair[1]);
      });
      changes.BTC_USERS_JSON = JSON.stringify(users);
    }
    if (!props.getProperty("AUTO_SEND_EMAIL")) changes.AUTO_SEND_EMAIL = "true";
    const orders = ensureSheetWithHeaders_(ss, "Orders", ORDERS_HEADERS);
    ensureSheetWithHeaders_(ss, "Audit_Logs", LOGS_HEADERS);
    orders.getRange("F:F").setNumberFormat("@");
    props.setProperties(changes, false);
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
  const summary = credentials ? "Lưu mật khẩu BTC ngay. Chỉ hiển thị lần này.\n" + credentials : "Đã kiểm tra cấu hình. Giữ nguyên tài khoản và khóa hiện có.";
  if (ui) ui.alert(summary);
  else Logger.log("Đã kiểm tra bảng Merch và giữ nguyên tài khoản BTC.");
}

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action) : "health";
  if (action === "health") {
    return jsonResponse_({
      ok: true,
      service: "resol-2027-merch-checkin-gas",
      serverTime: nowIso_(),
      preorderActive: Date.now() <= RESOL_PREORDER_END_MS,
      preorderEnd: "2027-01-08T23:59:59+07:00"
    });
  }
  if (action === "catalog") {
    return jsonResponse_({
      ok: true,
      preorderActive: Date.now() <= RESOL_PREORDER_END_MS,
      products: Object.keys(RESOL_MERCH_CATALOG).map(function (k) { return RESOL_MERCH_CATALOG[k]; })
    });
  }
  return jsonResponse_({ ok: false, code: "NOT_FOUND", message: "Action GET không hỗ trợ." });
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    const body = JSON.parse(raw);
    const action = String(body.action || "");

    if (action === "create_order") return jsonResponse_(handleCreateOrder_(body));
    if (action === "lookup_order") return jsonResponse_(handleLookupBuyer_(body));
    if (action === "btc_register") return jsonResponse_(registerBtc_(body, null));
    if (action === "btc_login") return jsonResponse_(handleBtcLogin_(body));

    // Các action dưới đây yêu cầu token BTC hợp lệ
    const actor = verifyBtcSession_(body.authToken || "");
    if (!actor) {
      return jsonResponse_({ ok: false, code: "UNAUTHORIZED", message: "Phiên đăng nhập BTC hết hạn hoặc không hợp lệ." });
    }

    if (action === "btc_add_user") return jsonResponse_(registerBtc_(body, actor));
    if (action === "btc_me") {
      const rev = canViewRevenue_(actor);
      return jsonResponse_({ ok: true, user: actor, stats: getDashboardStats_(rev) });
    }
    if (action === "btc_orders") {
      const rev = canViewRevenue_(actor);
      return jsonResponse_({ ok: true, stats: getDashboardStats_(rev), orders: listOrdersBtc_(body.status || "all", body.q || "", rev) });
    }
    if (action === "btc_logs") return jsonResponse_({ ok: true, logs: listAuditLogs_(Number(body.limit || 80), canViewRevenue_(actor)) });
    if (action === "btc_confirm_payment") return jsonResponse_(handleConfirmPayment_(body, actor));
    if (action === "btc_resend_email") return jsonResponse_(handleResendEmail_(body, actor));
    if (action === "btc_cancel_order") return jsonResponse_(handleCancelOrder_(body, actor));
    if (action === "btc_checkin_verify") return jsonResponse_(handleVerifyCheckin_(body, actor));
    if (action === "btc_checkin_confirm") return jsonResponse_(handleConfirmCheckin_(body, actor));

    return jsonResponse_({ ok: false, code: "UNKNOWN_ACTION", message: "Action không hỗ trợ." });
  } catch (err) {
    return jsonResponse_({ ok: false, code: "SERVER_ERROR", message: "Không thể xử lý yêu cầu. Vui lòng liên hệ BTC." });
  }
}

/* ==================== CORE BUSINESS HANDLERS ==================== */

function handleCreateOrder_(body) {
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").replace(/\s+/g, "");
  const email = String(body.email || "").trim();
  const fulfillment = String(body.fulfillment || "booth").trim().toLowerCase();
  const address = "";
  const note = String(body.note || "").trim().slice(0, 300);
  const rawItems = body.items;

  if (name.length < 2 || name.length > 100) return { ok: false, code: "INVALID_NAME", message: "Vui lòng nhập họ và tên hợp lệ." };
  if (!RESOL_PHONE_RE.test(phone)) return { ok: false, code: "INVALID_PHONE", message: "Số điện thoại Việt Nam phải bắt đầu bằng 0 (9–11 chữ số)." };
  if (!RESOL_EMAIL_RE.test(email) || email.length > 120) return { ok: false, code: "INVALID_EMAIL", message: "Email không hợp lệ." };
  if (fulfillment !== "booth") {
    return {
      ok: false,
      code: "SHIPPING_NOT_SUPPORTED",
      message: "RESOL 2027 không nhận ship. Toàn bộ đơn Merch được nhận trực tiếp tại Booth và dùng làm QR check-in tham dự Đêm nhạc 16/01/2027."
    };
  }
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 20) return { ok: false, code: "INVALID_ITEMS", message: "Giỏ hàng không hợp lệ." };

  const merged = {};
  for (var i = 0; i < rawItems.length; i++) {
    const it = rawItems[i] || {};
    const sku = String(it.id || it.sku || "").trim().toUpperCase();
    const prod = RESOL_MERCH_CATALOG[sku];
    if (!prod) return { ok: false, code: "UNKNOWN_SKU", message: "Mã sản phẩm không tồn tại: " + sku };
    var size = String(it.size || "").trim().toUpperCase();
    if (prod.sizes.length) {
      if (prod.sizes.indexOf(size) === -1) return { ok: false, code: "INVALID_SIZE", message: "Size không hợp lệ cho " + sku };
    } else {
      if (size !== "" && size !== "FREESIZE") return { ok: false, code: "INVALID_SIZE", message: sku + " là freesize." };
      size = "";
    }
    const qty = Number(it.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) return { ok: false, code: "INVALID_QTY", message: "Số lượng phải là số nguyên 1–20." };
    const key = sku + "__" + size;
    merged[key] = (merged[key] || 0) + qty;
    if (merged[key] > 20) return { ok: false, code: "QTY_LIMIT_EXCEEDED", message: "Tối đa 20 sản phẩm mỗi dòng." };
  }

  const pre = Date.now() <= RESOL_PREORDER_END_MS;
  const pricingTier = pre ? "PREORDER_10" : "REGULAR";
  const normalizedItems = [];
  var regularSubtotal = 0, finalSubtotal = 0, totalQty = 0;

  Object.keys(merged).forEach(function (key) {
    const parts = key.split("__");
    const prod = RESOL_MERCH_CATALOG[parts[0]];
    const size = parts[1];
    const qty = merged[key];
    const unit = pre ? prod.preorderPrice : prod.regularPrice;
    regularSubtotal += prod.regularPrice * qty;
    finalSubtotal += unit * qty;
    totalQty += qty;
    normalizedItems.push({
      id: prod.id, code: prod.code, name: prod.name,
      size: size || "Freesize", qty: qty,
      regularUnitPrice: prod.regularPrice, unitPrice: unit, lineTotal: unit * qty
    });
  });

  const discountAmount = Math.max(0, regularSubtotal - finalSubtotal);
  const grandTotal = finalSubtotal;
  const checkinStatus = "NOT_CHECKED_IN";

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const ss = getMerchSpreadsheet_();
    const sheet = ensureSheetWithHeaders_(ss, "Orders", ORDERS_HEADERS);
    const existingCodes = readOrderCodeSet_(sheet);
    var orderCode = "";
    for (var attempt = 0; attempt < 30; attempt++) {
      const candidate = "RSL27-M-" + randomFromAlphabet_(RESOL_CODE_ALPHABET, 6);
      if (!existingCodes[candidate]) { orderCode = candidate; break; }
    }
    if (!orderCode) throw new Error("Không tạo được mã đơn duy nhất.");

    const ts = nowIso_();
    const syntax = orderCode.replace(/-/g, "");
    const rowObj = {
      orderCode: orderCode, createdAt: ts, updatedAt: ts, pricingTier: pricingTier,
      buyerName: name, buyerPhone: phone, buyerEmail: email, fulfillment: fulfillment,
      shippingAddress: address, note: note, itemsJson: JSON.stringify(normalizedItems), totalQty: totalQty,
      regularSubtotal: regularSubtotal, discountAmount: discountAmount, shippingFee: 0, grandTotal: grandTotal,
      transferSyntax: syntax, orderStatus: "ACTIVE", paymentStatus: "PENDING_PAYMENT", paidAt: "",
      paidBy: "", paymentRef: "", qrNonce: "", checkinStatus: checkinStatus,
      checkedInAt: "", checkedInBy: "", checkinMethod: "", checkinNote: "",
      emailStatus: "NOT_SENT", emailSentAt: "", emailError: ""
    };

    sheet.appendRow(ORDERS_HEADERS.map(function (h) { return orderCell_(rowObj[h]); }));
    appendAuditLog_(ss, "ORDER_CREATED", orderCode, "customer", "customer", "OK", { fulfillment: fulfillment, grandTotal: grandTotal });
    return { ok: true, order: serializeOrder_(rowObj, "buyer") };
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

function handleLookupBuyer_(body) {
  const code = String(body.orderCode || "").trim().toUpperCase();
  const phone = String(body.phone || "").replace(/\s+/g, "");
  if (!RESOL_ORDER_CODE_RE.test(code) || !RESOL_PHONE_RE.test(phone)) {
    return { ok: false, code: "INVALID_LOOKUP", message: "Vui lòng nhập đúng mã đơn và số điện thoại đặt hàng." };
  }
  const found = findOrderRow_(code);
  if (!found || found.record.buyerPhone !== phone) {
    return { ok: false, code: "ORDER_NOT_FOUND", message: "Không tìm thấy đơn khớp với mã đơn và số điện thoại này." };
  }
  return { ok: true, order: serializeOrder_(found.record, "buyer") };
}

function handleConfirmPayment_(body, actor) {
  if (actor.role !== "admin") {
    return { ok: false, code: "FORBIDDEN", message: "Chỉ Admin BTC mới có quyền xác nhận đã thu tiền." };
  }
  const code = String(body.orderCode || "").trim().toUpperCase();
  const ref = String(body.paymentRef || "").trim().slice(0, 120);

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const ss = getMerchSpreadsheet_();
    const found = findOrderRow_(code);
    if (!found) return { ok: false, code: "ORDER_NOT_FOUND", message: "Không tìm thấy đơn " + code };
    const r = found.record;
    if (r.orderStatus === "CANCELLED") return { ok: false, code: "ORDER_CANCELLED", message: "Đơn đã bị hủy." };
    if (r.paymentStatus === "PAID") return { ok: true, alreadyPaid: true, order: serializeOrder_(r, "btc") };

    const ts = nowIso_();
    r.paymentStatus = "PAID";
    r.paidAt = ts;
    r.paidBy = actor.username;
    r.paymentRef = ref;
    r.qrNonce = r.fulfillment === "booth" ? randomHex_(6) : "";
    r.updatedAt = ts;
    writeOrderRow_(found.sheet, found.rowIndex, r);
    SpreadsheetApp.flush();
    appendAuditLog_(ss, "PAYMENT_CONFIRMED", code, actor.username, actor.role, "OK", { paymentRef: ref, qrIssued: Boolean(r.qrNonce) });
    const emailRes = r.qrNonce ? sendQrEmailGas_(ss, found.sheet, found.rowIndex, r, actor, false) : { status: "NOT_SENT" };
    return { ok: true, emailStatus: emailRes.status, order: serializeOrder_(r, "btc") };
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

function handleResendEmail_(body, actor) {
  if (actor.role !== "admin") {
    return { ok: false, code: "FORBIDDEN", message: "Chỉ Admin BTC mới có quyền gửi lại email QR." };
  }
  const code = String(body.orderCode || "").trim().toUpperCase();
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const ss = getMerchSpreadsheet_();
    const found = findOrderRow_(code);
    if (!found) return { ok: false, code: "ORDER_NOT_FOUND", message: "Không tìm thấy đơn " + code };
    const r = found.record;
    if (r.orderStatus === "CANCELLED") return { ok: false, code: "ORDER_CANCELLED", message: "Đơn đã bị hủy." };
    if (r.paymentStatus !== "PAID" || !r.qrNonce) return { ok: false, code: "UNPAID_ORDER", message: "Chỉ gửi email QR cho đơn đã xác nhận thanh toán." };
    if (r.fulfillment !== "booth") return { ok: false, code: "SHIPPING_ORDER", message: "Đơn này không áp dụng check-in booth." };
    const emailRes = sendQrEmailGas_(ss, found.sheet, found.rowIndex, r, actor, true);
    return { ok: true, emailStatus: emailRes.status, order: serializeOrder_(r, "btc") };
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

// Check the effective deployment identity, never a client-provided sender.
function merchSender_() {
  const primary = Session.getEffectiveUser().getEmail().trim().toLowerCase();
  if (primary === MERCH_SENDER) return {primary:true, address:MERCH_SENDER};
  const alias = GmailApp.getAliases().find(a => a.toLowerCase() === MERCH_SENDER);
  if (!alias) throw new Error("Chưa có quyền gửi từ " + MERCH_SENDER + ". Kiểm tra địa chỉ gửi trong Gmail rồi gửi lại QR.");
  return {primary:false, address:alias};
}

// Run manually as the deployment owner. No order changes or outgoing mail.
function checkMerchSender() {
  const sender = merchSender_();
  console.log("Địa chỉ gửi Merch: " + sender.address);
  return sender.address;
}

function sendQrEmailGas_(ss, sheet, rowIndex, r, actor, isResend) {
  const enabled = String(PropertiesService.getScriptProperties().getProperty("AUTO_SEND_EMAIL") || "").toLowerCase() === "true";
  if (!enabled) {
    r.emailStatus = "READY_NOT_ENABLED";
    r.emailError = "Chưa bật AUTO_SEND_EMAIL=true trong Script Properties.";
    r.updatedAt = nowIso_();
    writeOrderRow_(sheet, rowIndex, r);
    return { status: r.emailStatus };
  }
  try {
    const sender = merchSender_();
    const serialized = serializeOrder_(r, "btc");
    const pngBlob = buildQrPngBlob_(serialized.pickupQrPayload, 8).setName("RESOL2027-QR-" + r.orderCode + ".png");
    const subject = "[RESOL 2027] Xác nhận thanh toán & Mã QR Check-in Đêm nhạc + Nhận Merch (#" + r.orderCode + ")";
    const rowsHtml = serialized.items.map(function (it) {
      return "<tr><td style='padding:8px 10px;border-bottom:1px solid #e4ddcb;'><strong>" + escHtmlGas_(it.name) + "</strong><br><span style='font-size:12px;color:#533a60;'>" + escHtmlGas_(it.code) + " · Size: " + escHtmlGas_(it.size) + "</span></td>" +
        "<td style='padding:8px 10px;border-bottom:1px solid #e4ddcb;text-align:center;'>×" + it.qty + "</td>" +
        "<td style='padding:8px 10px;border-bottom:1px solid #e4ddcb;text-align:right;'>" + fmtVndGas_(it.lineTotal) + "</td></tr>";
    }).join("");
    const itemsText = serialized.items.map(function (it) {
      return "- " + it.code + " " + it.name + " (Size " + it.size + ") x " + it.qty + " = " + fmtVndGas_(it.lineTotal);
    }).join("\n");
    const plainBody = "Chào " + r.buyerName + ",\n\nBan Tổ Chức RESOL 2027 xác nhận đã nhận thanh toán cho đơn Merch #" + r.orderCode + ".\n" +
      "Mã QR đính kèm đồng thời là VÉ CHECK-IN THAM DỰ ĐÊM NHẠC & NHẬN MERCH trực tiếp tại Booth (16/01/2027).\n\n" +
      itemsText + "\nTổng đã xác nhận: " + fmtVndGas_(serialized.grandTotal) + "\n\nVui lòng không chia sẻ mã QR này cho người khác.";
    const htmlBody = "<!DOCTYPE html><html lang='vi'><body style='margin:0;padding:24px;background:#130E12;font-family:Arial,sans-serif;color:#130E12;'>" +
      "<div style='max-width:580px;margin:0 auto;background:#FAF6EE;border:2px solid #130E12;border-radius:16px;overflow:hidden;'>" +
      "<div style='background:#340417;color:#FAF6EE;padding:22px 26px;text-align:center;'>" +
      "<div style='font-size:11px;letter-spacing:0.18em;color:#E19FC7;font-weight:700;text-transform:uppercase;'>RESOL 2027 · Beyond the Sound</div>" +
      "<h1 style='margin:6px 0 0;font-size:24px;font-family:Georgia,serif;'>Vé QR Đêm Nhạc &amp; Nhận Merch</h1></div>" +
      "<div style='padding:24px 26px;'><p style='font-size:14px;line-height:1.6;'>Chào <strong>" + escHtmlGas_(r.buyerName) + "</strong>,<br>" +
      "Ban Tổ Chức xác nhận đã nhận thanh toán cho đơn <strong style='color:#4C042D;'>" + escHtmlGas_(r.orderCode) + "</strong>. " +
      "Đến ngày <strong>16/01/2027</strong>, bạn chỉ cần xuất trình mã QR bên dưới tại quầy Booth để <strong>check-in Đêm nhạc và nhận trực tiếp bộ Merch</strong>.</p>" +
      "<div style='margin:20px 0;padding:18px;background:#fff;border:2px solid #E19FC7;border-radius:12px;text-align:center;'>" +
      "<img src='cid:resolQr' alt='Mã QR Check-in RESOL 2027' width='240' height='240' style='border:1px solid #e4ddcb;padding:6px;'>" +
      "<div style='margin-top:10px;font-size:12px;color:#4C042D;font-weight:700;'>Mã đơn: " + escHtmlGas_(r.orderCode) + "</div></div>" +
      "<table style='width:100%;border-collapse:collapse;font-size:13px;'>" + rowsHtml +
      "<tr><td colspan='2' style='padding:10px;font-weight:800;'>TỔNG ĐÃ XÁC NHẬN</td><td style='padding:10px;text-align:right;font-weight:800;color:#4C042D;'>" + fmtVndGas_(serialized.grandTotal) + "</td></tr></table></div></div></body></html>";

    const options = {
      name: "BTC RESOL 2027 - IMRES",
      replyTo: MERCH_SENDER,
      htmlBody: htmlBody,
      inlineImages: { resolQr: pngBlob },
      attachments: [pngBlob]
    };
    if (sender.primary) {
      MailApp.sendEmail(r.buyerEmail, subject, plainBody, options);
    } else {
      options.from = sender.address;
      GmailApp.sendEmail(r.buyerEmail, subject, plainBody, options);
    }
    const ts = nowIso_();
    r.emailStatus = "SENT";
    r.emailSentAt = ts;
    r.emailError = "";
    r.updatedAt = ts;
    writeOrderRow_(sheet, rowIndex, r);
    appendAuditLog_(ss, isResend ? "QR_EMAIL_RESENT" : "QR_EMAIL_SENT", r.orderCode, actor.username, actor.role, "SENT", { to: maskEmail_(r.buyerEmail), from: MERCH_SENDER });
    return { status: "SENT" };
  } catch (err) {
    r.emailStatus = "FAILED";
    r.emailError = String(err.message || err).slice(0, 300);
    r.updatedAt = nowIso_();
    writeOrderRow_(sheet, rowIndex, r);
    appendAuditLog_(ss, "QR_EMAIL_FAILED", r.orderCode, actor.username, actor.role, "FAILED", { error: r.emailError });
    return { status: "FAILED", error: r.emailError };
  }
}

function handleCancelOrder_(body, actor) {
  if (actor.role !== "admin") {
    return { ok: false, code: "FORBIDDEN", message: "Chỉ Admin BTC mới có quyền hủy đơn." };
  }
  const code = String(body.orderCode || "").trim().toUpperCase();
  const reason = String(body.reason || "").trim().slice(0, 200);
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const ss = getMerchSpreadsheet_();
    const found = findOrderRow_(code);
    if (!found) return { ok: false, code: "ORDER_NOT_FOUND", message: "Không tìm thấy đơn " + code };
    const r = found.record;
    if (r.checkinStatus === "CHECKED_IN") return { ok: false, code: "ALREADY_CHECKED_IN", message: "Đơn đã giao hàng, không thể hủy." };
    r.orderStatus = "CANCELLED";
    r.qrNonce = "";
    r.updatedAt = nowIso_();
    writeOrderRow_(found.sheet, found.rowIndex, r);
    appendAuditLog_(ss, "ORDER_CANCELLED", code, actor.username, actor.role, "OK", { reason: reason });
    return { ok: true, order: serializeOrder_(r, "btc") };
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

function handleVerifyCheckin_(body, actor) {
  const parsed = extractScanInput_(body);
  if (parsed.error) return parsed.error;
  const ss = getMerchSpreadsheet_();
  const found = findOrderRow_(parsed.orderCode);
  const evalRes = evaluateCheckin_(found ? found.record : null, parsed.qrNonce);
  appendAuditLog_(ss, "CHECKIN_VERIFY", parsed.orderCode, actor.username, actor.role, evalRes.status, { method: parsed.method });
  return {
    ok: evalRes.status === "ELIGIBLE",
    status: evalRes.status,
    message: evalRes.message,
    method: parsed.method,
    order: found ? serializeOrder_(found.record, "btc", canViewRevenue_(actor)) : null
  };
}

function handleConfirmCheckin_(body, actor) {
  const parsed = extractScanInput_(body);
  if (parsed.error) return parsed.error;
  const note = String(body.note || "").trim().slice(0, 200);

  // LockService đảm bảo 2 thiết bị quét đồng thời chỉ 1 thiết bị giao được thành công
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const ss = getMerchSpreadsheet_();
    const found = findOrderRow_(parsed.orderCode);
    const evalRes = evaluateCheckin_(found ? found.record : null, parsed.qrNonce);
    if (evalRes.status !== "ELIGIBLE") {
      appendAuditLog_(ss, "CHECKIN_BLOCKED", parsed.orderCode, actor.username, actor.role, evalRes.status, { method: parsed.method });
      return {
        ok: false,
        status: evalRes.status,
        message: evalRes.message,
        order: found ? serializeOrder_(found.record, "btc", canViewRevenue_(actor)) : null
      };
    }
    const r = found.record;
    const ts = nowIso_();
    r.checkinStatus = "CHECKED_IN";
    r.checkedInAt = ts;
    r.checkedInBy = actor.username;
    r.checkinMethod = parsed.method;
    r.checkinNote = note;
    r.updatedAt = ts;
    writeOrderRow_(found.sheet, found.rowIndex, r);
    SpreadsheetApp.flush();
    appendAuditLog_(ss, "CHECKIN_CONFIRMED", parsed.orderCode, actor.username, actor.role, "CHECKED_IN", { method: parsed.method, note: note });
    return {
      ok: true,
      status: "CHECKED_IN",
      message: "Đã xác nhận giao hàng cho đơn " + parsed.orderCode + " thành công!",
      order: serializeOrder_(r, "btc", canViewRevenue_(actor))
    };
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

/* ==================== CRYPTO, QR & AUTH HELPERS ==================== */

function extractScanInput_(body) {
  var qrRaw = String(body.qrPayload || "").trim();
  var manualCode = String(body.orderCode || "").trim().toUpperCase();
  if (!qrRaw && (manualCode.indexOf("RSLQ1.") === 0 || manualCode.indexOf("000201") === 0)) {
    qrRaw = manualCode;
    manualCode = "";
  }
  if (qrRaw) {
    if (qrRaw.indexOf("000201") === 0 || qrRaw.indexOf("A000000727") !== -1 || qrRaw.toLowerCase().indexOf("vietqr") !== -1) {
      return { error: { ok: false, status: "PAYMENT_QR_MISTAKEN", message: "Quét nhầm mã QR THANH TOÁN (VietQR)! Cần mã QR NHẬN HÀNG BOOTH." } };
    }
    const parts = qrRaw.split(".");
    if (parts.length !== 4 || parts[0] !== "RSLQ1" || !RESOL_ORDER_CODE_RE.test(parts[1]) || !/^[a-f0-9]{12}$/.test(parts[2])) {
      return { error: { ok: false, status: "INVALID_QR", message: "Mã QR không đúng định dạng QR nhận hàng RESOL 2027." } };
    }
    const expected = signPickupQr_(parts[1], parts[2]);
    if (!constTimeEqual_(parts[3], expected)) {
      return { error: { ok: false, status: "TAMPERED_QR", message: "Chữ ký mã QR không hợp lệ (giả mạo hoặc bị sửa)." } };
    }
    return { orderCode: parts[1], qrNonce: parts[2], method: "qr" };
  }
  if (manualCode) {
    if (!RESOL_ORDER_CODE_RE.test(manualCode)) {
      return { error: { ok: false, status: "INVALID_CODE", message: "Mã đơn không đúng định dạng RSL27-M-XXXXXX." } };
    }
    return { orderCode: manualCode, qrNonce: null, method: "manual" };
  }
  return { error: { ok: false, status: "EMPTY_INPUT", message: "Vui lòng quét QR hoặc nhập mã đơn." } };
}

function evaluateCheckin_(r, qrNonceSupplied) {
  if (!r) return { status: "ORDER_NOT_FOUND", message: "Không tìm thấy mã đơn trong hệ thống." };
  if (r.orderStatus === "CANCELLED") return { status: "ORDER_CANCELLED", message: "Đơn hàng này đã bị HỦY." };
  if (r.fulfillment !== "booth") return { status: "SHIPPING_ORDER", message: "Đơn này là GIAO HÀNG TOÀN QUỐC (ship), không nhận tại booth!" };
  if (r.paymentStatus !== "PAID") return { status: "UNPAID_ORDER", message: "Đơn CHƯA XÁC NHẬN THANH TOÁN, không đủ điều kiện nhận hàng!" };
  if (qrNonceSupplied !== null && (!r.qrNonce || !constTimeEqual_(String(r.qrNonce), String(qrNonceSupplied)))) {
    return { status: "TAMPERED_QR", message: "Mã QR không khớp với mã đang hiệu lực của đơn hàng." };
  }
  if (r.checkinStatus === "CHECKED_IN") {
    return { status: "ALREADY_CHECKED_IN", message: "Đơn ĐÃ GIAO HÀNG lúc " + r.checkedInAt + " bởi " + r.checkedInBy + ". Tuyệt đối không giao trùng!" };
  }
  return { status: "ELIGIBLE", message: "Đơn hợp lệ, đã thanh toán và đủ điều kiện giao hàng tại booth." };
}

function signPickupQr_(orderCode, nonce) {
  const secret = requireProperty_("QR_SECRET");
  const bytes = Utilities.computeHmacSha256Signature("RSLQ1|" + orderCode + "|" + nonce, secret, Utilities.Charset.UTF_8);
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, "").slice(0, 24);
}

// Only the protected roster can activate self-service requests. No passwords in Sheets.
const ROSTER = "Tài khoản BTC";
const ACCOUNT_PREFIX = "MERCH_USER:";
function newAccountHash_(username, key) {
  const sig = Utilities.computeHmacSha256Signature("account-v1|" + username + "|" + key, requireProperty_("SESSION_SECRET"), Utilities.Charset.UTF_8);
  return Utilities.base64EncodeWebSafe(sig);
}
function canViewRevenue_(actor) {
  return Boolean(actor && (actor.role === "admin" || actor.role === "btc"));
}
function findAccount_(username) {
  const legacy = getBtcUsers_().find(u => u.username === username);
  if (legacy) return legacy;
  if (!/^[a-z][a-z0-9_.-]{3,31}$/.test(username)) return null;
  const p = PropertiesService.getScriptProperties();
  const data = p.getProperty(ACCOUNT_PREFIX + username);
  if (!data) return null;
  const rec = JSON.parse(data);
  const sheet = getMerchSpreadsheet_().getSheetByName(ROSTER);
  if (!sheet || String(sheet.getSheetId()) !== p.getProperty("MERCH_ROSTER_ID") || sheet.getLastRow() < 5) return null;
  const rows = sheet.getRange(5,1,sheet.getLastRow()-4,3).getValues();
  const matches = rows.filter(row => row[0] === username && row[1] === rec.id);
  if (matches.length !== 1) return null;
  const label = matches[0][2];
  rec.role = label === "Quản trị" ? "admin"
    : label === "BTC" ? "btc"
    : (label === "Thành viên" || label === "Nhân viên quầy") ? "checkin_staff"
    : "";
  return rec;
}
function registerBtc_(body, actor) {
  const name = String(body.username || "").trim().toLowerCase();
  const key = String(body.key || "");
  const fail = message => ({ok:false,message:message});
  if (!/^[a-z][a-z0-9_.-]{3,31}$/.test(name) || !/^[a-f0-9]{64}$/.test(key)) return fail("Kiểm tra lại tên đăng nhập và mật khẩu.");
  if (actor && actor.role !== "admin") return {ok:false,code:"FORBIDDEN",message:"Chỉ quản trị viên được phép tạo tài khoản trực tiếp."};
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const props = PropertiesService.getScriptProperties();
    const sheet = getMerchSpreadsheet_().getSheetByName(ROSTER);
    if (!sheet || props.getProperty("MERCH_ROSTER_ID") !== String(sheet.getSheetId())) return fail("Chưa mở tạo tài khoản. Hãy liên hệ chủ bảng.");
    if (props.getProperty(ACCOUNT_PREFIX + name) || getBtcUsers_().some(u => u.username === name)) return fail("Tên đã được sử dụng. Hãy đăng nhập hoặc chọn tên khác.");
    const next = sheet.getLastRow() + 1;
    if (next > 504) return fail("Đã đạt giới hạn tài khoản. Hãy liên hệ chủ bảng.");
    if (!actor) {
      const recent = next > 5 ? sheet.getRange(5,3,next-5,1).getValues().filter(row=>row[0]==="Chờ duyệt").length : 0;
      if (recent >= 30) return fail("Đang có nhiều yêu cầu chờ duyệt. Hãy liên hệ quản trị viên.");
    }
    const id = "BTC-" + Utilities.getUuid().replace(/-/g,"").slice(0,12).toUpperCase();
    const role = !actor ? "Chờ duyệt"
      : body.role === "admin" ? "Quản trị"
      : body.role === "btc" ? "BTC"
      : "Thành viên";
    const record = {username:name,id:id,hash:newAccountHash_(name,key)};
    sheet.getRange(next,1,1,5).setValues([[name,id,role,nowIso_().slice(0,16).replace("T"," "), actor ? actor.username : "Tự đăng ký"]]);
    SpreadsheetApp.flush();
    props.setProperty(ACCOUNT_PREFIX + name, JSON.stringify(record));
    return {ok:true,username:name,id:id,role:role};
  } finally { lock.releaseLock(); }
}

function handleBtcLogin_(body) {
  const username = String(body.username || "").trim().toLowerCase();
  const pin = String(body.pin || "");
  const rec = findAccount_(username);
  const valid = rec && (rec.hash
    ? /^[0-9a-f]{64}$/.test(body.key || "") && constTimeEqual_(newAccountHash_(username,body.key),rec.hash)
    : constTimeEqual_(sha256Hex_(rec.salt + ":" + pin), rec.pinHash));
  if (!valid) return { ok:false, code:"INVALID_CREDENTIALS", message:"Sai tài khoản hoặc mật khẩu BTC." };
  if (!rec.role) return {ok:false,code:"INACTIVE",message:"Tài khoản chưa được cấp quyền hoặc đã khóa. Mã đối chiếu " + rec.id + "."};
  const exp = Math.floor(Date.now() / 1000) + RESOL_SESSION_TTL_SEC;
  const payloadStr = JSON.stringify({ u: rec.username, r: rec.role, exp: exp });
  const b64 = Utilities.base64EncodeWebSafe(Utilities.newBlob(payloadStr).getBytes()).replace(/=+$/, "");
  const sigBytes = Utilities.computeHmacSha256Signature(b64, requireProperty_("SESSION_SECRET"), Utilities.Charset.UTF_8);
  const sig = Utilities.base64EncodeWebSafe(sigBytes).replace(/=+$/, "");
  return { ok: true, token: "btc1." + b64 + "." + sig, username: rec.username, role: rec.role };
}

function verifyBtcSession_(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || parts[0] !== "btc1") return null;
  const sigBytes = Utilities.computeHmacSha256Signature(parts[1], requireProperty_("SESSION_SECRET"), Utilities.Charset.UTF_8);
  const expected = Utilities.base64EncodeWebSafe(sigBytes).replace(/=+$/, "");
  if (!constTimeEqual_(parts[2], expected)) return null;
  try {
    const payload = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[1])).getDataAsString());
    if (Number(payload.exp || 0) < Math.floor(Date.now() / 1000)) return null;
    const rec = findAccount_(payload.u);
    return rec && rec.role && rec.role === payload.r ? { username: rec.username, role: rec.role } : null;
  } catch (e) {
    return null;
  }
}

/* ==================== SPREADSHEET STORAGE HELPERS ==================== */

function getMerchSpreadsheet_() {
  const id = PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID");
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function ensureSheetWithHeaders_(ss, name, headers) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  if (sheet.getLastRow() === 0) {
    const missing = headers.length - sheet.getMaxColumns();
    if (missing > 0) sheet.insertColumnsAfter(sheet.getMaxColumns(), missing);
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  } else if (JSON.stringify(sheet.getRange(1, 1, 1, headers.length).getValues()[0]) !== JSON.stringify(headers)) {
    throw new Error('Sai cấu trúc bảng ' + name);
  }
  return sheet;
}

function readOrderCodeSet_(sheet) {
  const lastRow = sheet.getLastRow();
  const map = {};
  if (lastRow < 2) return map;
  const vals = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (var i = 0; i < vals.length; i++) map[String(vals[i][0])] = true;
  return map;
}

function findOrderRow_(orderCode) {
  const ss = getMerchSpreadsheet_();
  const sheet = ensureSheetWithHeaders_(ss, "Orders", ORDERS_HEADERS);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const values = sheet.getRange(2, 1, lastRow - 1, ORDERS_HEADERS.length).getValues();
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]) === orderCode) {
      return { sheet: sheet, rowIndex: i + 2, record: rowArrayToObj_(values[i], ORDERS_HEADERS) };
    }
  }
  return null;
}

function orderCell_(value) {
  return typeof value === "string" && /^\s*=/.test(value) ? "'" + value : value;
}

function writeOrderRow_(sheet, rowIndex, rec) {
  sheet.getRange(rowIndex, 1, 1, ORDERS_HEADERS.length).setValues([ORDERS_HEADERS.map(function (h) { return orderCell_(rec[h]); })]);
}

function getDashboardStats_(includeRevenue) {
  const ss = getMerchSpreadsheet_();
  const sheet = ensureSheetWithHeaders_(ss, "Orders", ORDERS_HEADERS);
  const stats = {
    total_orders: 0, active_orders: 0, pending_payment: 0, paid_orders: 0,
    paid_revenue: 0, booth_ready: 0, booth_checked_in: 0, ship_orders: 0, cancelled_orders: 0
  };
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    if (includeRevenue === false) delete stats.paid_revenue;
    return stats;
  }
  const values = sheet.getRange(2, 1, lastRow - 1, ORDERS_HEADERS.length).getValues();
  for (var i = 0; i < values.length; i++) {
    const r = rowArrayToObj_(values[i], ORDERS_HEADERS);
    stats.total_orders++;
    if (r.orderStatus === "CANCELLED") { stats.cancelled_orders++; continue; }
    stats.active_orders++;
    if (r.paymentStatus === "PENDING_PAYMENT") stats.pending_payment++;
    if (r.paymentStatus === "PAID") {
      stats.paid_orders++;
      stats.paid_revenue += Number(r.grandTotal || 0);
      if (r.fulfillment === "booth" && r.checkinStatus === "NOT_CHECKED_IN") stats.booth_ready++;
    }
    if (r.fulfillment === "booth" && r.checkinStatus === "CHECKED_IN") stats.booth_checked_in++;
    if (r.fulfillment === "ship") stats.ship_orders++;
  }
  if (includeRevenue === false) delete stats.paid_revenue;
  return stats;
}

function listOrdersBtc_(statusFilter, query, includeRevenue) {
  const ss = getMerchSpreadsheet_();
  const sheet = ensureSheetWithHeaders_(ss, "Orders", ORDERS_HEADERS);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, ORDERS_HEADERS.length).getValues();
  const q = String(query || "").trim().toLowerCase();
  const sf = String(statusFilter || "all").toLowerCase();
  const out = [];
  for (var i = values.length - 1; i >= 0; i--) {
    const r = rowArrayToObj_(values[i], ORDERS_HEADERS);
    if (sf === "pending" && !(r.orderStatus === "ACTIVE" && r.paymentStatus === "PENDING_PAYMENT")) continue;
    if (sf === "booth_ready" && !(r.orderStatus === "ACTIVE" && r.paymentStatus === "PAID" && r.fulfillment === "booth" && r.checkinStatus === "NOT_CHECKED_IN")) continue;
    if (sf === "checked_in" && r.checkinStatus !== "CHECKED_IN") continue;
    if (sf === "ship" && !(r.orderStatus === "ACTIVE" && r.fulfillment === "ship")) continue;
    if (sf === "cancelled" && r.orderStatus !== "CANCELLED") continue;
    if (q) {
      const hay = (r.orderCode + " " + r.buyerName + " " + r.buyerPhone + " " + r.buyerEmail).toLowerCase();
      if (hay.indexOf(q) === -1) continue;
    }
    out.push(serializeOrder_(r, "btc", includeRevenue));
    if (out.length >= 200) break;
  }
  return out;
}

function listAuditLogs_(limit, includeRevenue) {
  const ss = getMerchSpreadsheet_();
  const sheet = ensureSheetWithHeaders_(ss, "Audit_Logs", LOGS_HEADERS);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const n = Math.min(Math.max(1, limit || 80), lastRow - 1);
  const values = sheet.getRange(lastRow - n + 1, 1, n, LOGS_HEADERS.length).getValues();
  const out = [];
  for (var i = values.length - 1; i >= 0; i--) {
    const obj = rowArrayToObj_(values[i], LOGS_HEADERS);
    try { obj.detail = JSON.parse(obj.detailJson || "{}"); } catch (e) { obj.detail = {}; }
    if (includeRevenue === false && obj.detail && typeof obj.detail === "object") {
      delete obj.detail.grandTotal;
      delete obj.detail.regularSubtotal;
      delete obj.detail.discountAmount;
      delete obj.detail.paid_revenue;
      delete obj.detail.lineTotal;
    }
    delete obj.detailJson;
    out.push(obj);
  }
  return out;
}

function appendAuditLog_(ss, eventType, orderCode, actor, role, outcome, detail) {
  const sheet = ensureSheetWithHeaders_(ss, "Audit_Logs", LOGS_HEADERS);
  sheet.appendRow([nowIso_(), eventType, orderCode || "", actor, role || "", outcome, JSON.stringify(detail || {})]);
}

function serializeOrder_(r, audience, includeRevenue) {
  const canQr = r.orderStatus === "ACTIVE" && r.paymentStatus === "PAID" && r.fulfillment === "booth" && Boolean(r.qrNonce);
  const showMoney = audience !== "btc" || includeRevenue !== false;
  const rawItems = JSON.parse(r.itemsJson || "[]");
  const items = showMoney ? rawItems : rawItems.map(function (it) {
    return { id: it.id, code: it.code, name: it.name, size: it.size, qty: it.qty };
  });
  const bankInfo = getBankInfo_();
  const base = {
    orderCode: r.orderCode,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    pricingTier: r.pricingTier,
    fulfillment: r.fulfillment,
    fulfillmentLabel: r.fulfillment === "booth" ? "Nhận trực tiếp tại Booth & Check-in Đêm nhạc 16/01/2027" : "Đơn ship cũ (không áp dụng check-in booth)",
    items: items,
    totalQty: Number(r.totalQty || 0),
    orderStatus: r.orderStatus,
    paymentStatus: r.paymentStatus,
    paidAt: r.paidAt || null,
    checkinStatus: r.checkinStatus,
    checkedInAt: r.checkedInAt || null,
    checkedInBy: r.checkedInBy || null,
    pickupQrPayload: canQr ? ("RSLQ1." + r.orderCode + "." + r.qrNonce + "." + signPickupQr_(r.orderCode, r.qrNonce)) : null,
    pickupQrEligible: canQr,
    emailStatus: r.emailStatus || "NOT_SENT",
    emailSentAt: r.emailSentAt || null,
    emailError: r.emailError || "",
    emailPreviewAvailable: false,
    buyerName: r.buyerName,
    shippingAddress: r.shippingAddress,
    note: r.note
  };
  if (showMoney) {
    base.regularSubtotal = Number(r.regularSubtotal || 0);
    base.discountAmount = Number(r.discountAmount || 0);
    base.shippingFee = Number(r.shippingFee || 0);
    base.grandTotal = Number(r.grandTotal || 0);
    base.transferSyntax = r.transferSyntax;
    base.bankInfo = bankInfo;
  }
  if (audience === "btc") {
    base.buyerPhone = r.buyerPhone;
    base.buyerEmail = r.buyerEmail;
    base.paidBy = r.paidBy || null;
    if (showMoney) base.paymentRef = r.paymentRef || "";
    base.checkinMethod = r.checkinMethod || null;
    base.checkinNote = r.checkinNote || "";
  } else {
    base.buyerPhoneMasked = maskPhone_(r.buyerPhone);
    base.buyerEmailMasked = maskEmail_(r.buyerEmail);
  }
  return base;
}

/* ==================== UTILITIES ==================== */

function rowArrayToObj_(arr, headers) {
  const o = {};
  for (var i = 0; i < headers.length; i++) o[headers[i]] = arr[i];
  return o;
}
function nowIso_() {
  return Utilities.formatDate(new Date(), "Asia/Ho_Chi_Minh", "yyyy-MM-dd'T'HH:mm:ss'+07:00'");
}
function requireProperty_(key) {
  const v = PropertiesService.getScriptProperties().getProperty(key);
  if (!v) throw new Error("Thiếu Script Property: " + key);
  return v;
}
function getBtcUsers_() {
  const raw = PropertiesService.getScriptProperties().getProperty("BTC_USERS_JSON") || "[]";
  return JSON.parse(raw);
}
function getBankInfo_() {
  try {
    return JSON.parse(PropertiesService.getScriptProperties().getProperty("BANK_INFO_JSON") || '{"bankName":"Vietcombank","accountNumber":"1064113503","accountOwner":"NGUYEN VAN ANH"}');
  } catch (e) {
    return { bankName: "", accountNumber: "", accountOwner: "" };
  }
}
function sha256Hex_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ("0" + ((b + 256) % 256).toString(16)).slice(-2); }).join("");
}
function randomHex_(bytesLen) {
  var out = "";
  for (var i = 0; i < bytesLen; i++) out += ("0" + Math.floor(Math.random() * 256).toString(16)).slice(-2);
  return out;
}
function randomFromAlphabet_(alphabet, len) {
  var out = "";
  for (var i = 0; i < len; i++) out += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
  return out;
}
function constTimeEqual_(a, b) {
  a = String(a || ""); b = String(b || "");
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function maskPhone_(p) { p = String(p || ""); return p.length < 6 ? "***" : p.slice(0, 3) + "****" + p.slice(-3); }
function maskEmail_(e) {
  e = String(e || "");
  const parts = e.split("@");
  if (parts.length !== 2) return "***";
  return parts[0].slice(0, 2) + "***@" + parts[1];
}
function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function escHtmlGas_(s) {
  return String(s || "").replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function fmtVndGas_(n) {
  return String(Math.round(Number(n || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ".") + "đ";
}

/* ==================== PURE-JS OFFLINE QR -> PNG ENCODER ==================== */
/* ISO/IEC 18004 Byte mode ECC-M (Versions 1..10) + uncompressed deflate PNG. Zero external calls! */

function buildQrMatrixGas_(text) {
  var VER_M = {
    1: [26,10,1,16,0,0], 2: [44,16,1,28,0,0], 3: [70,26,1,44,0,0], 4: [100,18,2,32,0,0],
    5: [134,24,2,43,0,0], 6: [172,16,4,27,0,0], 7: [196,18,4,31,0,0], 8: [242,22,2,38,2,39],
    9: [292,22,3,36,2,37], 10: [346,26,4,43,1,44]
  };
  var ALIGN_POS = { 1:[], 2:[6,18], 3:[6,22], 4:[6,26], 5:[6,30], 6:[6,34], 7:[6,22,38], 8:[6,24,42], 9:[6,26,46], 10:[6,28,50] };
  var GF_EXP = new Array(512), GF_LOG = new Array(256);
  var x = 1;
  for (var i = 0; i < 255; i++) { GF_EXP[i] = x; GF_LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (var j = 255; j < 512; j++) GF_EXP[j] = GF_EXP[j - 255];
  function gfMul(a, b) { return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]; }
  function rsRem(data, ecLen) {
    var poly = [1];
    for (var d = 0; d < ecLen; d++) {
      var nxt = new Array(poly.length + 1).fill(0);
      for (var p = 0; p < poly.length; p++) { nxt[p] ^= poly[p]; nxt[p + 1] ^= gfMul(poly[p], GF_EXP[d]); }
      poly = nxt;
    }
    var res = new Array(ecLen).fill(0);
    for (var k = 0; k < data.length; k++) {
      var f = data[k] ^ res.shift(); res.push(0);
      if (f !== 0) for (var m = 0; m < ecLen; m++) res[m] ^= gfMul(poly[m + 1], f);
    }
    return res;
  }
  var s = String(text), bytes = [];
  for (var bi = 0; bi < s.length; bi++) {
    var cc = s.charCodeAt(bi);
    if (cc < 0x80) bytes.push(cc);
    else if (cc < 0x800) bytes.push(0xc0 | (cc >> 6), 0x80 | (cc & 0x3f));
    else bytes.push(0xe0 | (cc >> 12), 0x80 | ((cc >> 6) & 0x3f), 0x80 | (cc & 0x3f));
  }
  var ver = 1;
  for (; ver <= 10; ver++) {
    var pm = VER_M[ver];
    if (Math.ceil((4 + (ver <= 9 ? 8 : 16) + bytes.length * 8) / 8) <= pm[2] * pm[3] + pm[4] * pm[5]) break;
  }
  if (ver > 10) throw new Error("QR payload quá dài.");
  var P = VER_M[ver], ecLen = P[1], g1c = P[2], g1l = P[3], g2c = P[4], g2l = P[5], dataCap = g1c * g1l + g2c * g2l;
  var bits = [];
  function pushB(val, len) { for (var b = len - 1; b >= 0; b--) bits.push((val >>> b) & 1); }
  pushB(4, 4); pushB(bytes.length, ver <= 9 ? 8 : 16);
  for (var b2 = 0; b2 < bytes.length; b2++) pushB(bytes[b2], 8);
  pushB(0, Math.min(4, dataCap * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  var dataBytes = [];
  for (var idx = 0; idx < bits.length; idx += 8) {
    var v = 0; for (var k2 = 0; k2 < 8; k2++) v = (v << 1) | bits[idx + k2]; dataBytes.push(v);
  }
  var tog = 0; while (dataBytes.length < dataCap) { dataBytes.push(tog ? 0x11 : 0xec); tog ^= 1; }
  var blocks = [], ecs = [], off = 0;
  for (var a = 0; a < g1c; a++) { var bl = dataBytes.slice(off, off + g1l); off += g1l; blocks.push(bl); ecs.push(rsRem(bl, ecLen)); }
  for (var c = 0; c < g2c; c++) { var bl2 = dataBytes.slice(off, off + g2l); off += g2l; blocks.push(bl2); ecs.push(rsRem(bl2, ecLen)); }
  var cw = [], maxL = Math.max(g1l, g2l);
  for (var q = 0; q < maxL; q++) for (var u = 0; u < blocks.length; u++) if (q < blocks[u].length) cw.push(blocks[u][q]);
  for (var q2 = 0; q2 < ecLen; q2++) for (var u2 = 0; u2 < ecs.length; u2++) cw.push(ecs[u2][q2]);

  var size = ver * 4 + 17;
  var mod = [], fn = [];
  for (var r = 0; r < size; r++) { mod.push(new Array(size).fill(false)); fn.push(new Array(size).fill(false)); }
  function setF(rr, cc2, val) { if (rr >= 0 && rr < size && cc2 >= 0 && cc2 < size) { mod[rr][cc2] = val; fn[rr][cc2] = true; } }
  function finder(t, l) {
    for (var dy = -1; dy <= 7; dy++) for (var dx = -1; dx <= 7; dx++) {
      var dist = Math.max(Math.abs(dy - 3), Math.abs(dx - 3)); setF(t + dy, l + dx, dist !== 2 && dist !== 4);
    }
  }
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (var ti = 8; ti < size - 8; ti++) { setF(6, ti, ti % 2 === 0); setF(ti, 6, ti % 2 === 0); }
  var ap = ALIGN_POS[ver];
  for (var ai = 0; ai < ap.length; ai++) for (var aj = 0; aj < ap.length; aj++) {
    if ((ai === 0 && aj === 0) || (ai === 0 && aj === ap.length - 1) || (ai === ap.length - 1 && aj === 0)) continue;
    for (var ady = -2; ady <= 2; ady++) for (var adx = -2; adx <= 2; adx++) setF(ap[ai] + ady, ap[aj] + adx, Math.max(Math.abs(ady), Math.abs(adx)) !== 1);
  }
  for (var fi = 0; fi <= 8; fi++) if (fi !== 6) { setF(8, fi, false); setF(fi, 8, false); }
  for (var fi2 = 0; fi2 < 8; fi2++) { setF(8, size - 1 - fi2, false); setF(size - 1 - fi2, 8, false); }
  setF(size - 8, 8, true);
  if (ver >= 7) {
    var vrem = ver; for (var vb = 0; vb < 12; vb++) vrem = (vrem << 1) ^ ((vrem >>> 11) * 0x1f25);
    var vbits = (ver << 12) | vrem;
    for (var vi = 0; vi < 18; vi++) { var bval = ((vbits >>> vi) & 1) !== 0; setF(size - 11 + (vi % 3), Math.floor(vi / 3), bval); setF(Math.floor(vi / 3), size - 11 + (vi % 3), bval); }
  }
  var bIdx = 0, totalB = cw.length * 8;
  for (var right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (var vert = 0; vert < size; vert++) for (var j2 = 0; j2 < 2; j2++) {
      var xx = right - j2, yy = (((right + 1) & 2) === 0) ? (size - 1 - vert) : vert;
      if (!fn[yy][xx] && bIdx < totalB) { mod[yy][xx] = ((cw[bIdx >>> 3] >>> (7 - (bIdx & 7))) & 1) !== 0; bIdx++; }
    }
  }
  function maskAt(mk, rr, cc3) {
    switch (mk) {
      case 0: return (rr + cc3) % 2 === 0; case 1: return rr % 2 === 0; case 2: return cc3 % 3 === 0;
      case 3: return (rr + cc3) % 3 === 0; case 4: return (Math.floor(rr / 2) + Math.floor(cc3 / 3)) % 2 === 0;
      case 5: return ((rr * cc3) % 2) + ((rr * cc3) % 3) === 0; case 6: return (((rr * cc3) % 2) + ((rr * cc3) % 3)) % 2 === 0;
      default: return (((rr + cc3) % 2) + ((rr * cc3) % 3)) % 2 === 0;
    }
  }
  function fmtBits(M, mk) {
    var rem = mk; for (var fi3 = 0; fi3 < 10; fi3++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    var fb = ((mk << 10) | rem) ^ 0x5412;
    for (var fj = 0; fj <= 5; fj++) M[8][fj] = ((fb >>> (14 - fj)) & 1) !== 0;
    M[8][7] = ((fb >>> 8) & 1) !== 0; M[8][8] = ((fb >>> 7) & 1) !== 0; M[7][8] = ((fb >>> 6) & 1) !== 0;
    for (var fk = 9; fk < 15; fk++) M[14 - fk][8] = ((fb >>> (14 - fk)) & 1) !== 0;
    for (var fm = 0; fm < 8; fm++) M[8][size - 1 - fm] = ((fb >>> fm) & 1) !== 0;
    for (var fn2 = 8; fn2 < 15; fn2++) M[size - 15 + fn2][8] = ((fb >>> fn2) & 1) !== 0;
    M[size - 8][8] = true;
  }
  var best = null, bestSc = 1e12;
  for (var mk = 0; mk < 8; mk++) {
    var cand = mod.map(function (row) { return row.slice(); });
    for (var rr = 0; rr < size; rr++) for (var cc4 = 0; cc4 < size; cc4++) if (!fn[rr][cc4] && maskAt(mk, rr, cc4)) cand[rr][cc4] = !cand[rr][cc4];
    fmtBits(cand, mk);
    var sc = 0;
    for (var r1 = 0; r1 < size; r1++) { var rn = 1; for (var c1 = 1; c1 < size; c1++) { if (cand[r1][c1] === cand[r1][c1 - 1]) { rn++; sc += (rn === 5 ? 3 : (rn > 5 ? 1 : 0)); } else rn = 1; } }
    for (var c2 = 0; c2 < size; c2++) { var rn2 = 1; for (var r2 = 1; r2 < size; r2++) { if (cand[r2][c2] === cand[r2 - 1][c2]) { rn2++; sc += (rn2 === 5 ? 3 : (rn2 > 5 ? 1 : 0)); } else rn2 = 1; } }
    for (var y = 0; y < size - 1; y++) for (var x2 = 0; x2 < size - 1; x2++) if (cand[y][x2] === cand[y][x2 + 1] && cand[y][x2] === cand[y + 1][x2] && cand[y][x2] === cand[y + 1][x2 + 1]) sc += 3;
    if (sc < bestSc) { bestSc = sc; best = cand; }
  }
  return best;
}

function buildQrPngBytesGas_(text, scale) {
  var sc = scale || 8, quiet = 4;
  var mat = buildQrMatrixGas_(text);
  var n = mat.length, dim = (n + quiet * 2) * sc;
  // Build raw RGB scanlines (filter byte 0 + RGB triples; white=255, dark=19,14,18)
  var raw = [];
  function pushWhiteRow() {
    raw.push(0);
    for (var i = 0; i < dim; i++) { raw.push(255, 255, 255); }
  }
  for (var qt = 0; qt < quiet * sc; qt++) pushWhiteRow();
  for (var r = 0; r < n; r++) {
    var rowBytes = [0];
    for (var ql = 0; ql < quiet * sc; ql++) rowBytes.push(255, 255, 255);
    for (var c = 0; c < n; c++) {
      var dark = mat[r][c];
      for (var sx = 0; sx < sc; sx++) {
        if (dark) rowBytes.push(19, 14, 18); else rowBytes.push(255, 255, 255);
      }
    }
    for (var qr = 0; qr < quiet * sc; qr++) rowBytes.push(255, 255, 255);
    for (var sy = 0; sy < sc; sy++) for (var rb = 0; rb < rowBytes.length; rb++) raw.push(rowBytes[rb]);
  }
  for (var qb = 0; qb < quiet * sc; qb++) pushWhiteRow();

  // Zlib wrapper with stored (uncompressed) DEFLATE blocks (max 65535 bytes each)
  var zbuf = [0x78, 0x01];
  var off = 0, total = raw.length;
  while (off < total || total === 0) {
    var len = Math.min(65535, total - off);
    var isFinal = (off + len >= total) ? 1 : 0;
    zbuf.push(isFinal);
    zbuf.push(len & 0xff, (len >>> 8) & 0xff);
    var nlen = (~len) & 0xffff;
    zbuf.push(nlen & 0xff, (nlen >>> 8) & 0xff);
    for (var k = 0; k < len; k++) zbuf.push(raw[off + k]);
    off += len;
    if (total === 0) break;
  }
  // Adler-32 checksum
  var s1 = 1, s2 = 0;
  for (var a = 0; a < total; a++) {
    s1 = (s1 + raw[a]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  zbuf.push((s2 >>> 8) & 0xff, s2 & 0xff, (s1 >>> 8) & 0xff, s1 & 0xff);

  // IEEE 802.3 CRC-32 for PNG chunks
  function crc32(typeBytes, dataBytes) {
    var crc = 0xffffffff;
    function feed(b) {
      crc ^= b;
      for (var i = 0; i < 8; i++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
    }
    for (var i = 0; i < typeBytes.length; i++) feed(typeBytes[i]);
    for (var j = 0; j < dataBytes.length; j++) feed(dataBytes[j]);
    return (crc ^ 0xffffffff) >>> 0;
  }
  function u32be(v) { return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]; }
  function chunk(typeStr, dataBytes) {
    var t = [typeStr.charCodeAt(0), typeStr.charCodeAt(1), typeStr.charCodeAt(2), typeStr.charCodeAt(3)];
    return u32be(dataBytes.length).concat(t, dataBytes, u32be(crc32(t, dataBytes)));
  }

  var ihdr = u32be(dim).concat(u32be(dim), [8, 2, 0, 0, 0]);
  return [137, 80, 78, 71, 13, 10, 26, 10].concat(chunk("IHDR", ihdr), chunk("IDAT", zbuf), chunk("IEND", []));
}

function buildQrPngBlob_(text, scale) {
  var uBytes = buildQrPngBytesGas_(text, scale || 8);
  var signed = uBytes.map(function (b) { return b > 127 ? b - 256 : b; });
  return Utilities.newBlob(signed, "image/png", "resol-qr.png");
}
