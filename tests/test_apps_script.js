// Local Apps Script contract test. No real Sheets, users, or outbound mail.
const vm = require("node:vm"), fs = require("node:fs"), crypto = require("node:crypto");
const assert = require("node:assert/strict");
require("../assets/js/merch-payment.js");
const props = {}, sheets = {}, mail = [];
const expectedSender = "imres@vnuis.edu.vn";
let effectiveEmail = "operator@example.invalid", aliases = [expectedSender];
let loginInfo;
const ss = {
  getId: () => "test-sheet",
  getSheetByName: name => sheets[name],
  insertSheet(name) {
    const rows = [];
    return sheets[name] = {
      rows, getLastRow:()=>rows.length, getMaxColumns:()=>26, insertColumnsAfter(){}, setFrozenRows(){},
      appendRow: row => rows.push(row),
      getRange(r,c,n,m) {
        return {
          setNumberFormat(){},
          getValues:()=>rows.slice(r-1,r-1+n).map(row=>row.slice(c-1,c-1+m)),
          setValues: data => { rows[r-1]=data[0]; }
        };
      }
    };
  }
};
const api = {
  PropertiesService:{getScriptProperties:()=>({getProperty:k=>props[k], setProperty:(k,v)=>{props[k]=v;}, setProperties:obj=>Object.assign(props,obj)})},
  SpreadsheetApp:{getActiveSpreadsheet:()=>ss, openById:()=>ss, flush(){}, getUi:()=>({alert:s=>{loginInfo=s;}})},
  Session:{getEffectiveUser:()=>({getEmail:()=>effectiveEmail})},
  GmailApp:{
    getAliases:()=>aliases,
    sendEmail:(to,subject,body,options)=>mail.push({to,subject,body,...options,method:"alias"})
  },
  MailApp:{sendEmail:(to,subject,body,options)=>mail.push({to,subject,body,from:effectiveEmail,...options,method:"primary"})},
  LockService:{getScriptLock:()=>({waitLock(){},releaseLock(){}})},
  ContentService:{MimeType:{JSON:"json"},createTextOutput:raw=>({setMimeType:()=>JSON.parse(raw)})},
  Utilities:{
    getUuid:crypto.randomUUID, DigestAlgorithm:{SHA_256:"sha256"}, Charset:{UTF_8:"utf8"},
    computeDigest:(alg,s)=>Array.from(crypto.createHash(alg).update(s).digest()),
    computeHmacSha256Signature:(s,k)=>crypto.createHmac("sha256",k).update(s).digest(),
    base64EncodeWebSafe:b=>Buffer.from(b).toString("base64url"),
    base64DecodeWebSafe:b=>Buffer.from(b,"base64url"),
    newBlob:b=>({getBytes:()=>Buffer.from(b),getDataAsString:()=>Buffer.from(b).toString(),setName(){return this;}}),
    formatDate:d=>d.toISOString()
  }
};
vm.runInNewContext(fs.readFileSync(require.resolve("../apps-script/Code.gs"),"utf8"),api);
const post = (action,body={},authToken="") => api.doPost({postData:{contents:JSON.stringify({action,...body,authToken})}});
api.setupResolMerch();
const [admin,staff]=loginInfo.trim().split("\n").slice(1).map(line=>{
  const [username,pin]=line.split(" — ");
  return post("btc_login",{username,pin}).token;
});
assert(admin && staff);
const before = JSON.stringify(props);
api.setupResolMerch();
assert.equal(JSON.stringify(props),before);
api.SpreadsheetApp.getActiveSpreadsheet=()=>null;
api.SpreadsheetApp.getUi=()=>{ throw new Error("Standalone project has no UI"); };
const logs=[];
api.Logger={log:msg=>logs.push(msg)};
const accounts=props.BTC_USERS_JSON;
delete props.BTC_USERS_JSON;
assert.throws(()=>api.setupResolMerch(),/BTC_USERS_JSON/);
props.BTC_USERS_JSON=accounts;
api.setupResolMerch();
assert.equal(logs.length,1);
assert(!logs[0].includes("btc_admin") && !logs[0].includes("btc_booth"));
assert.equal(props.BTC_USERS_JSON,accounts);
assert.equal(sheets.Orders.rows.length,1);
// Registration is never a grant. Approval is read from the protected owner roster.
const roster=ss.insertSheet("Tài khoản BTC");
roster.getSheetId=()=>88;
roster.rows.push([],[],[],["Tên","Mã","Quyền","Ngày","Người tạo"]);
props.MERCH_ROSTER_ID="88";
const user={username:"test.btc",key:crypto.randomBytes(32).toString("hex"),role:"admin"};
assert(!post("btc_add_user",user).ok);
assert.equal(post("btc_add_user",user,staff).code,"FORBIDDEN");
assert(!post("btc_register",{...user, username:"=1+2"}).ok);
assert(!post("btc_register",{...user,key:"1234"}).ok);
const pendingAccount=post("btc_register",user);
assert(pendingAccount.ok);
assert.equal(roster.rows[4][2],"Chờ duyệt");
assert(!JSON.stringify(roster.rows).includes(user.key));
assert(!JSON.stringify(props).includes(user.key));
assert(!post("btc_register",user).ok);
assert.equal(post("btc_login",user).code,"INACTIVE");
roster.rows[4][2]="Quản trị";
assert(!post("btc_login",{...user,key:"0".repeat(64)}).ok);
const active=post("btc_login",user);
assert.equal(active.role,"admin");
assert(post("btc_me",{},active.token).ok);
const newBtc={...user, username:"btc_view",role:"btc"};
assert(post("btc_add_user",newBtc,active.token).ok);
const btcLogin=post("btc_login",newBtc);
assert.equal(btcLogin.role,"btc");
const newStaff={...user, username:"thanh_vien",role:"checkin_staff"};
assert(post("btc_add_user",newStaff,active.token).ok);
assert.equal(roster.rows[6][2],"Thành viên");
assert.equal(post("btc_login",newStaff).role,"checkin_staff");
roster.rows[4][2]="Nhân viên quầy";
assert(!post("btc_me",{},active.token).ok);
const limited=post("btc_login",user);
assert.equal(limited.role,"checkin_staff");
roster.rows[4][2]="Khóa";
assert(!post("btc_me",{},limited.token).ok);
assert(!post("btc_login",user).ok);
assert(post("btc_me",{},admin).ok);
const btcTok=btcLogin.token;
console.log("OK: account requests, 3-tier role checks (admin/btc/checkin_staff + legacy label), approval, lock and session revocation");
const buyer={name:"Test",phone:"0900000000",email:"test@example.invalid",fulfillment:"booth",items:[{id:"RS-02",qty:1}],note:"=1+2"};
assert.equal(post("create_order",{...buyer,fulfillment:"ship"}).code,"SHIPPING_NOT_SUPPORTED");
const created=post("create_order",buyer);
assert(created.ok,JSON.stringify(created));
const {orderCode}=created.order;
assert.equal(sheets.Orders.rows[1][9],"'=1+2");
const pending=post("lookup_order",{orderCode,phone:buyer.phone}).order;
assert(ResolPayment.payload(pending));
assert(!pending.pickupQrPayload);
assert.equal(post("btc_confirm_payment",{orderCode},staff).code,"FORBIDDEN");
assert.equal(post("btc_confirm_payment",{orderCode},btcTok).code,"FORBIDDEN");
assert.equal(post("btc_add_user",{...user,username:"blocked_btc",role:"checkin_staff"},btcTok).code,"FORBIDDEN");
assert.equal(post("btc_cancel_order",{orderCode},btcTok).code,"FORBIDDEN");
assert.equal(post("btc_cancel_order",{orderCode},staff).code,"FORBIDDEN");
const paid=post("btc_confirm_payment",{orderCode},admin);
assert(paid.ok,JSON.stringify(paid));
assert.equal(post("btc_resend_email",{orderCode},btcTok).code,"FORBIDDEN");
assert.equal(post("btc_resend_email",{orderCode},staff).code,"FORBIDDEN");
// BTC sees revenue & order prices; Thành viên (checkin_staff) must NOT receive money fields.
const btcMe=post("btc_me",{},btcTok);
assert.equal(btcMe.stats.paid_revenue,paid.order.grandTotal);
const btcOrders=post("btc_orders",{},btcTok);
assert.equal(btcOrders.stats.paid_revenue,paid.order.grandTotal);
assert.equal(btcOrders.orders[0].grandTotal,paid.order.grandTotal);
assert(btcOrders.orders[0].items[0].lineTotal > 0);
const memberMe=post("btc_me",{},staff);
assert(!("paid_revenue" in memberMe.stats));
const memberOrders=post("btc_orders",{},staff);
assert(!("paid_revenue" in memberOrders.stats));
assert(!("grandTotal" in memberOrders.orders[0]));
assert(!("regularSubtotal" in memberOrders.orders[0]));
assert(!("discountAmount" in memberOrders.orders[0]));
assert(!("lineTotal" in memberOrders.orders[0].items[0]));
assert(!("unitPrice" in memberOrders.orders[0].items[0]));
const memberLogs=post("btc_logs",{},staff);
assert(memberLogs.logs.every(l => !l.detail || !("grandTotal" in l.detail)));
assert(paid.ok,JSON.stringify(paid));
assert.equal(mail.length,1,paid.order.emailError);
assert.equal(mail[0].from,expectedSender);
assert.equal(mail[0].replyTo,expectedSender);
assert.equal(mail[0].method,"alias");
assert.equal(mail[0].to,buyer.email);
assert.equal(mail[0].inlineImages.resolQr,mail[0].attachments[0]);
assert(mail[0].subject.includes(orderCode));
assert.equal(api.checkMerchSender(),expectedSender);
assert(!ResolPayment.payload(paid.order));
const qrPayload=paid.order.pickupQrPayload;
assert(qrPayload.startsWith("RSLQ1."));
assert.equal(mail[0].attachments[0].getBytes().subarray(1,4).toString(),"PNG");
const verMember=post("btc_checkin_verify",{qrPayload},staff);
assert(verMember.ok && !("grandTotal" in verMember.order));
const cfmMember=post("btc_checkin_confirm",{qrPayload},staff);
assert(cfmMember.ok && !("grandTotal" in cfmMember.order));
assert(!post("btc_checkin_confirm",{qrPayload},staff).ok);
assert.equal(sheets.Orders.rows.length,2);
// Test non-destructive migration helper syncBtcRolesSheet()
roster.getMaxRows=()=>504;
roster.rows[7]=["legacy_nv","BTC-LEGACY","Nhân viên quầy","2027-01-01","owner"];
roster.getRange=(r,c,n,m)=>({
  getValues:()=>roster.rows.slice(r-1,r-1+(n||1)).map(row=>Array.isArray(row)?row.slice(c-1,c-1+(m||1)):[""]),
  setValues:data=>{data.forEach((d,i)=>{roster.rows[r-1+i]=roster.rows[r-1+i]||[]; roster.rows[r-1+i][c-1]=d[0];});},
  setValue(){},setDataValidation(){},setFormula(){}
});
const rosterRangeOrig=roster.getRange;
roster.getRange=arg=>{
  if(arg==="C5:C504"){
    return {
      getValues:()=>roster.rows.slice(4,504).map(row=>[row&&row[2]||""]),
      setValues:data=>{data.forEach((d,i)=>{if(roster.rows[4+i]) roster.rows[4+i][2]=d[0];});},
      setDataValidation(){return this;}
    };
  }
  return {setValue(){return this;},setDataValidation(){return this;},setFormula(){return this;}};
};
roster.setConditionalFormatRules=()=>{};
const prevDV=api.SpreadsheetApp.newDataValidation;
const prevCF=api.SpreadsheetApp.newConditionalFormatRule;
api.SpreadsheetApp.newDataValidation=()=>({requireValueInList(){return this;},setAllowInvalid(){return this;},build(){return {};}});
api.SpreadsheetApp.newConditionalFormatRule=()=>({whenTextEqualTo(){return this;},whenFormulaSatisfied(){return this;},setBackground(){return this;},setFontColor(){return this;},setBold(){return this;},setRanges(){return this;},build(){return {};}});
api.syncBtcRolesSheet();
assert.equal(roster.rows[7][2],"Thành viên");
assert.equal(sheets.Orders.rows.length,2);
roster.getRange=rosterRangeOrig;
api.SpreadsheetApp.newDataValidation=prevDV;
api.SpreadsheetApp.newConditionalFormatRule=prevCF;
console.log("OK: simulated Apps Script setup, 3-tier RBAC, purchase, approval, email, duplicate check-in and syncBtcRolesSheet");

// Exercise all combinations on both sides of the preorder cutoff, including fulfillment.
const combos = [
  ["FULL-SET", "XL", 589000],
  ["CB-01", "S", 479000],
  ["CB-02", "L", 369000],
  ["CB-03", "", 299000],
  ["CB-04", "", 110000]
];
for (const [date, pre] of [["2027-01-08T23:59:59+07:00", true], ["2027-01-09T00:00:00+07:00", false]]) {
  api.Date = class extends Date { static now() { return Date.parse(date); } };
  const items = combos.map(([id, size]) => ({id, size, qty: 1, unitPrice: 1}));
  for (const item of items) {
    const bad = {...item, size: item.size ? "" : "S"};
    assert.equal(post("create_order", {...buyer, items: [bad]}).code, "INVALID_SIZE");
  }
  const result = post("create_order", {...buyer, items, grandTotal: 1});
  assert(result.ok, JSON.stringify(result));
  const {order} = result;
  const regular = combos.reduce((total, row) => total + row[2], 0);
  const total = pre ? regular * 9 / 10 : regular;
  assert.equal(order.regularSubtotal, regular);
  assert.equal(order.discountAmount, regular - total);
  assert.equal(order.grandTotal, total);
  assert(ResolPayment.payload(order).includes("5407" + total));
  for (const [id, size, price] of combos) {
    const line = order.items.find(p => p.id === id);
    assert.equal(line.unitPrice, pre ? price * 9 / 10 : price);
    assert.equal(line.size, size || "Freesize");
  }
}
delete api.Date;
const mock = post("create_order", {...buyer, items: [
  {id: "CB-01", size: "M", qty: 2}, {id: "CB-01", size: "L", qty: 1}, {id: "CB-04", qty: 1}
]});
assert.equal(mock.order.items.length, 3);
const bundle = post("btc_confirm_payment", {orderCode: mock.order.orderCode}, admin);
assert(bundle.ok);
assert.equal(mail.length, 2);
const pass = {qrPayload: bundle.order.pickupQrPayload};
assert(post("btc_checkin_confirm", pass, staff).ok);
assert(!post("btc_checkin_confirm", pass, staff).ok);
console.log("OK: 5 combos, sizes, both tiers, VietQR, email and single check-in");

// A missing club identity must never send from the operator's personal address.
aliases = ["other@example.invalid"];
assert.throws(()=>api.checkMerchSender(),/imres@vnuis\.edu\.vn/);
const payment = post("create_order",buyer);
const code = payment.order.orderCode;
const blocked = post("btc_confirm_payment",{orderCode:code},admin);
assert(blocked.ok);
assert.equal(blocked.emailStatus,"FAILED");
assert.equal(blocked.order.paymentStatus,"PAID");
assert.match(blocked.order.emailError,/imres@vnuis\.edu\.vn/);
assert(blocked.order.pickupQrPayload);
const resend = () => post("btc_resend_email",{orderCode:code},admin);
assert.equal(resend().emailStatus,"FAILED");
assert.equal(mail.length,2);
effectiveEmail = expectedSender;
const retried = resend();
assert.equal(retried.emailStatus,"SENT");
assert.equal(retried.order.pickupQrPayload,blocked.order.pickupQrPayload);
assert.equal(mail[2].method,"primary");
assert.equal(mail[2].from,expectedSender);
assert.equal(mail[2].replyTo,expectedSender);
effectiveEmail = "operator@example.invalid";
aliases = [expectedSender];
assert.equal(resend().emailStatus,"SENT");
assert.equal(mail[3].from,expectedSender);
assert.equal(mail[3].method,"alias");
assert.equal(mail[3].replyTo,expectedSender);
assert.deepEqual(mail[3].attachments[0].getBytes(),mail[2].attachments[0].getBytes());
console.log("OK: IMRES confirmation and resend, primary, alias, wrong sender blocked, same QR on retry");
