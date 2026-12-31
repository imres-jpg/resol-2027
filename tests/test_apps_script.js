// Local Apps Script contract test. No real Sheets, users, or outbound mail.
const vm = require("node:vm"), fs = require("node:fs"), crypto = require("node:crypto");
const assert = require("node:assert/strict");
require("../assets/js/merch-payment.js");
const props = {}, sheets = {}, mail = [];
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
  PropertiesService:{getScriptProperties:()=>({getProperty:k=>props[k], setProperties:obj=>Object.assign(props,obj)})},
  SpreadsheetApp:{getActiveSpreadsheet:()=>ss, openById:()=>ss, flush(){}, getUi:()=>({alert:s=>{loginInfo=s;}})},
  MailApp:{sendEmail:msg=>mail.push(msg)},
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
const paid=post("btc_confirm_payment",{orderCode},admin);
assert(paid.ok,JSON.stringify(paid));
assert.equal(mail.length,1,paid.order.emailError);
assert(!ResolPayment.payload(paid.order));
const qrPayload=paid.order.pickupQrPayload;
assert(qrPayload.startsWith("RSLQ1."));
assert.equal(mail[0].attachments[0].getBytes().subarray(1,4).toString(),"PNG");
assert(post("btc_checkin_confirm",{qrPayload},staff).ok);
assert(!post("btc_checkin_confirm",{qrPayload},staff).ok);
assert.equal(sheets.Orders.rows.length,2);
console.log("OK: simulated Apps Script setup, purchase, approval, email and duplicate check-in");
