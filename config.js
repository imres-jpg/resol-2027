/**
 * Cấu hình frontend RESOL 2027 Merch & Booth Check-in (KHÔNG chứa bí mật!).
 *
 * - Khi mở qua local server (`http://127.0.0.1:8787/`): tự dùng cùng origin `/api`.
 * - Khi mở file HTML cục bộ: mặc định trỏ tới `http://127.0.0.1:8787/api`.
 * - Khi chuyển sang Google Apps Script Web App: đặt `appsScriptUrl` sang URL `/exec` đã deploy.
 */
const resolMerchLocal = ["localhost","127.0.0.1","[::1]"].includes(location.hostname) || location.protocol === "file:";
window.RESOL_MERCH_CONFIG = Object.freeze({
  mode: resolMerchLocal ? "local" : "apps_script",
  localApiBase: (window.location.protocol === "http:" || window.location.protocol === "https:")
    ? window.location.origin + "/api"
    : "http://127.0.0.1:8787/api",
  appsScriptUrl: "https://script.google.com/macros/s/AKfycbwBiyE0RH-M1SsAsmv7RMI9-s-dfalsrzgO0VH0UCbFuIxpjAmciPiMPgX9L7ouxasecw/exec",
  get ready() { return this.mode === "local" || /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(this.appsScriptUrl); },
  eventName: "RESOL 2027 · Đêm Trao Giải 16/01/2027",
  boothLocation: "Quầy Merch BTC · Đêm Trao Giải RESOL 2027 (16/01/2027)",
  fanpageUrl: "https://www.facebook.com/RESOL2027"
});
