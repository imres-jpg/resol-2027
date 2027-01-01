// Run with Node, no network requests or customer data.
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const read = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const jsQR = require("../assets/js/jsQR.js");
require("../assets/js/qrcode-min.js");
require("../assets/js/merch-payment.js");
const sample = {
  orderCode:"RSL27-M-ABC234", transferSyntax:"RSL27MABC234", grandTotal:554000,
  orderStatus:"ACTIVE", paymentStatus:"PENDING_PAYMENT", fulfillment:"booth",
  bankInfo:{bankName:"Vietcombank", accountNumber:"1064113503", accountOwner:"NGUYEN VAN ANH"}
};
// CRC verified independently using binascii.crc_hqx(data, 0xffff).
const expected = "00020101021238540010A00000072701240006970436011010641135030208QRIBFTTA530370454065540005802VN62160812RSL27MABC2346304C457";
assert.equal(ResolPayment.payload(sample),expected);
for(const invalid of [{bankInfo:null},{bankInfo:{...sample.bankInfo, accountNumber:"123"}},
  {grandTotal:0},{grandTotal:-1},{grandTotal:0.5},{paymentStatus:"PAID"},{fulfillment:"ship"},
  {transferSyntax:"XYZ"},{orderStatus:"CANCELLED"}]) {
  assert.equal(ResolPayment.payload({...sample,...invalid}),null);
}
function decode(text) {
  const m = ResolQR.makeMatrix(text);
  const n = (m.length + 8) * 6;
  const pixels = new Uint8ClampedArray(n*n*4).fill(255);
  m.forEach((row,y)=>row.forEach((v,x)=>{
    if(!v) return;
    for(let j=0;j<6;j++) for(let i=0;i<6;i++){
      const idx=4*((6*(y+4)+j)*n+6*(x+4)+i);
      pixels.fill(0,idx,idx+3);
    }
  }));
  assert.equal(jsQR(pixels,n,n)?.data,text);
}
decode(expected);
for (const grandTotal of [26000,269000,530100,589000,1060200,999999999999]) decode(ResolPayment.payload({...sample,grandTotal}));
assert.match(ResolPayment.render(sample), /<svg .*VietQR/);
for(const file of ["index.html","btc-checkin.html","thiep.html"]) {
  for(const m of read(file).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const src = m[1].match(/src="([^"]+)"/)?.[1];
    if(src && !src.includes("://")) read(src.split("?")[0]);
    if (m[2].trim() && !m[1].includes("application/ld+json")) new vm.Script(m[2],{filename:file});
  }
}
// The multi-screen shop must render even before the first observer callback.
const shop = read("index.html").match(/<section\b[^>]*\bid="merch-section"[^>]*>/)?.[0];
assert(shop, "Missing Merch section");
assert.doesNotMatch(shop, /\b(reveal|opacity-0|hidden)\b/, "Do not hide Merch behind a scroll threshold");

function config(hostname,url) {
  const location={hostname,protocol:"https:",origin:"https://"+hostname};
  const window={location};
  vm.runInNewContext(read("config.js").replace(/appsScriptUrl: "[^"]*"/,'appsScriptUrl: "' + url + '"'),{window,location});
  return window.RESOL_MERCH_CONFIG;
}
const location = {hostname:"resol.io.vn",protocol:"https:",origin:"https://resol.io.vn"};
const production = {location};
vm.runInNewContext(read("config.js"),{window:production,location});
assert.equal(production.RESOL_MERCH_CONFIG.mode,"apps_script");
assert(production.RESOL_MERCH_CONFIG.ready);
assert(!read("index.html").includes('const APPS_SCRIPT_URL = "' + production.RESOL_MERCH_CONFIG.appsScriptUrl + '"'));
assert(config("localhost","").ready);
assert(!config("resol.io.vn","").ready);
assert(config("resol.io.vn","https://script.google.com/macros/s/EXAMPLE/exec").ready);
assert(!config("resol.io.vn","https://script.google.com/macros/s/EXAMPLE/dev").ready);
console.log("OK: payment fields, CRC, offline QR round trips, page scripts and configuration");

// The pop-up, card, cart, and server must charge the same price for each SKU.
const html = read("index.html");
const catalogStart = html.indexOf("const MERCH_PRODUCTS =");
const catalogEnd = html.indexOf("const POSTER_MAP", catalogStart);
assert(catalogStart >= 0 && catalogEnd > catalogStart);
const storefront = vm.runInNewContext(html.slice(catalogStart, catalogEnd) + "\nMERCH_PRODUCTS");
const backend = vm.runInNewContext(read("apps-script/Code.gs") + "\nRESOL_MERCH_CATALOG");
assert.equal(storefront.length, 9);
assert.equal(new Set(storefront.map(p => p.id)).size, 9);
assert.equal(Object.keys(backend).length, storefront.length);
for (const p of storefront) {
  const q = backend[p.id];
  assert(q, p.id);
  for (const key of ["name","regularPrice","preorderPrice","sizes"]) {
    assert.equal(JSON.stringify(p[key]), JSON.stringify(q[key]), p.id + " " + key);
  }
  if (p.category === "full-set") {
    assert.equal(p.preorderPrice, p.regularPrice * 9 / 10);
    for (const img of p.gallery) assert(fs.existsSync(path.join(__dirname, "..", img.src.split("?")[0])));
    decode(ResolPayment.payload({...sample,grandTotal:p.preorderPrice}));
  }
}
console.log("OK: storefront, Apps Script and combo QR prices agree");
