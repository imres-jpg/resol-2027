// The merchant account field is copied from the supplied Vietcombank VietQR.
// Build the payment QR on this device. No buyer contact data goes into the QR.
(function (root) {
  "use strict";
  const account = "1064113503";
  const merchant = "38540010A000000727012400069704360110" + account + "0208QRIBFTTA";
  const field = (tag, value) => tag + String(value.length).padStart(2, "0") + value;

  function checksum(text) {
    let crc = 0xffff;
    for (const c of text) {
      crc ^= c.charCodeAt(0) << 8;
      for (let i = 0; i < 8; i++) {
        crc = ((crc & 0x8000) ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
      }
    }
    return crc.toString(16).toUpperCase().padStart(4, "0");
  }

  function payload(order) {
    if (!order || order.orderStatus !== "ACTIVE" || order.paymentStatus !== "PENDING_PAYMENT" ||
        order.fulfillment !== "booth" || !/^RSL27-M-[2-9A-HJ-NP-Z]{6}$/.test(order.orderCode) ||
        !Number.isSafeInteger(order.grandTotal) || order.grandTotal < 1 || order.grandTotal > 999999999999 ||
        order.transferSyntax !== order.orderCode.replaceAll("-", "") ||
        order.bankInfo?.accountNumber !== account || order.bankInfo?.bankName !== "Vietcombank" ||
        order.bankInfo?.accountOwner !== "NGUYEN VAN ANH") return null;
    const data = "000201010212" + merchant + "5303704" + field("54", String(order.grandTotal)) +
      "5802VN" + field("62", field("08", order.transferSyntax)) + "6304";
    return data + checksum(data);
  }

  function render(order) {
    const data = payload(order);
    if (!data || !root.ResolQR) return '<p role="alert">Chưa thể hiển thị mã thanh toán. Vui lòng liên hệ BTC trước khi chuyển khoản.</p>';
    const svg = root.ResolQR.renderSvg(data, 240, "#101010", "#fff")
      .replace(/aria-label="[^"]*"/, 'aria-label="VietQR chuyển khoản Vietcombank" style="max-width:100%;height:auto;display:block;margin:auto"');
    return `<section class="p-4 rounded-xl bg-[#FAF6EE] text-[#340417] text-center space-y-2">
      <h4 class="font-bold uppercase tracking-wide text-xs">VietQR · Thanh toán đơn Merch</h4>
      <p class="text-2xl font-bold">${order.grandTotal.toLocaleString("vi-VN")} ₫</p>
      ${svg}
      <p class="text-sm leading-relaxed"><strong>NGUYEN VAN ANH</strong><br>Vietcombank · ${account}<br>Nội dung: <strong>${order.transferSyntax}</strong></p>
      <button type="button" data-save-transfer class="merch-btn-dark text-xs w-full">Lưu ảnh QR thanh toán</button>
      <p class="text-xs leading-relaxed">Kiểm tra tên, số tài khoản, số tiền và nội dung trong ứng dụng ngân hàng. Nếu đã chuyển, đừng chuyển lại. BTC sẽ đối soát và cấp vé QR riêng để vào cửa và nhận Merch.</p>
    </section>`;
  }

  root.ResolPayment = Object.freeze({payload, render});
  root.document?.addEventListener("click", async event => {
    const button = event.target.closest("[data-save-transfer]");
    if (!button) return;
    const svg = button.closest("section").querySelector("svg");
    const url = URL.createObjectURL(new Blob([svg.outerHTML], {type:"image/svg+xml"}));
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = svg.viewBox.baseVal.width * 14;
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      const link = document.createElement("a");
      link.href = canvas.toDataURL("image/png");
      link.download = "RESOL-Thanh-toan-" + button.closest("section").querySelector("p strong:last-child").textContent + ".png";
      link.click();
    } catch {
      button.textContent = "Vui lòng chụp màn hình mã QR";
    } finally { URL.revokeObjectURL(url); }
  });
})(typeof window === "undefined" ? globalThis : window);
