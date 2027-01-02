#!/usr/bin/env python3
"""
End-to-End Automated Test Suite for RESOL 2027 Merch, Auto Email QR & Booth Check-in (44-checkin).
Runs strictly on an isolated temporary SQLite DB and temporary outbox — NEVER modifies live/default data!
"""

from __future__ import annotations

import concurrent.futures
import email
import email.policy
import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import urllib.error
import urllib.request
from datetime import datetime
from http.server import ThreadingHTTPServer
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

import server as merch_server  # noqa: E402


def http_json(url: str, method: str = "GET", body: dict | None = None, token: str | None = None) -> tuple[int, dict]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw}


def http_raw(url: str, token: str | None = None) -> tuple[int, bytes, str]:
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, resp.read(), resp.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers.get("Content-Type", "")


def run_all_tests() -> None:
    os.environ["RESOL_QUIET_LOG"] = "1"
    with tempfile.TemporaryDirectory(prefix="resol27_e2e_") as tmpdir:
        tmp_path = Path(tmpdir)
        tmp_db = tmp_path / "test_merch.db"
        tmp_outbox = tmp_path / "outbox"
        admin_pin = "TEST-ADMIN-" + secrets.token_hex(4)
        btc_pin = "TEST-BTC-" + secrets.token_hex(4)
        staff_pin = "TEST-STAFF-" + secrets.token_hex(4)
        salt_a = secrets.token_hex(16)
        salt_b = secrets.token_hex(16)
        salt_s = secrets.token_hex(16)
        btc_users = {
            "btc_admin": {"salt": salt_a, "pin_hash": merch_server.hash_pin(admin_pin, salt_a), "role": "admin"},
            "btc_01": {"salt": salt_b, "pin_hash": merch_server.hash_pin(btc_pin, salt_b), "role": "btc"},
            "booth_01": {"salt": salt_s, "pin_hash": merch_server.hash_pin(staff_pin, salt_s), "role": "checkin_staff"},
        }

        # Clock pinned inside Pre-order window (2027-01-03 10:00 +07:00)
        sim_now = [datetime.fromisoformat("2027-01-03T10:00:00+07:00").timestamp()]
        dispatcher = merch_server.EmailDispatcher(mode="outbox", outbox_dir=tmp_outbox)
        backend = merch_server.MerchBackend(
            db_path=tmp_db,
            qr_secret=secrets.token_hex(32),
            session_secret=secrets.token_hex(32),
            btc_users=btc_users,
            email_dispatcher=dispatcher,
            clock_fn=lambda: sim_now[0],
        )

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), merch_server.make_handler(backend, ROOT))
        port = httpd.server_address[1]
        base = f"http://127.0.0.1:{port}"
        srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        srv_thread.start()

        try:
            # 1. Health & Static Access Security
            st, health = http_json(f"{base}/api/health")
            assert st == 200 and health["ok"] and health["preorderActive"] is True
            assert http_raw(f"{base}/index.html")[0] == 200
            assert http_raw(f"{base}/thiep.html")[0] == 200
            assert http_raw(f"{base}/btc-checkin.html")[0] == 200
            assert http_raw(f"{base}/server/server.py")[0] == 403
            assert http_raw(f"{base}/server/qr_png.py")[0] == 403
            assert http_raw(f"{base}/apps-script/Code.gs")[0] == 403
            assert http_raw(f"{base}/tests/test_e2e.py")[0] == 403
            print("[PASS] 1. Health & static security boundaries (403 on server/apps-script/tests)")

            # 2. Auth enforcement & Clean 0-order initialization
            assert http_json(f"{base}/api/btc/orders")[0] == 401
            assert http_json(f"{base}/api/btc/checkin/verify", "POST", {"orderCode": "RSL27-M-AAAAAA"})[0] == 401
            assert http_json(f"{base}/api/btc/login", "POST", {"username": "btc_admin", "pin": "wrong"})[0] == 401

            st, admin_auth = http_json(f"{base}/api/btc/login", "POST", {"username": "btc_admin", "pin": admin_pin})
            assert st == 200 and admin_auth["role"] == "admin"
            admin_tok = admin_auth["token"]

            st, btc_auth = http_json(f"{base}/api/btc/login", "POST", {"username": "btc_01", "pin": btc_pin})
            assert st == 200 and btc_auth["role"] == "btc"
            btc_tok = btc_auth["token"]

            st, staff_auth = http_json(f"{base}/api/btc/login", "POST", {"username": "booth_01", "pin": staff_pin})
            assert st == 200 and staff_auth["role"] == "checkin_staff"
            staff_tok = staff_auth["token"]

            st, init_orders = http_json(f"{base}/api/btc/orders", token=admin_tok)
            assert st == 200 and init_orders["orders"] == []
            assert init_orders["stats"]["total_orders"] == 0
            assert init_orders["stats"]["paid_revenue"] == 0
            assert init_orders["stats"]["booth_checked_in"] == 0
            print("[PASS] 2. Clean 0-order init (0 orders, 0 VND, 0 checked-in) & BTC auth")


            # Validate all five bundles against the storefront's dates and prices.
            st, catalog = http_json(f"{base}/api/catalog")
            assert st == 200 and len(catalog["products"]) == 9
            products = {p["id"]: p for p in catalog["products"]}
            for sku, price, has_shirt in [
                ("FULL-SET", 589000, True), ("CB-01", 479000, True),
                ("CB-02", 369000, True), ("CB-03", 299000, False), ("CB-04", 110000, False)
            ]:
                product = products[sku]
                assert product["regularPrice"] == price
                assert product["preorderPrice"] == price * 9 // 10
                assert product["sizes"] == (["S", "M", "L", "XL"] if has_shirt else [])

            # 3. Shipping REJECTED + Input validation + Server-side price recalculation
            st_ship, ship_rej = http_json(
                f"{base}/api/orders",
                "POST",
                {
                    "name": "Nguyen No Ship",
                    "phone": "0912345678",
                    "email": "noship@example.com",
                    "fulfillment": "ship",
                    "address": "123 Pho Hue, Hai Ba Trung, Ha Noi",
                    "items": [{"id": "RS-04", "qty": 1}],
                },
            )
            assert st_ship == 400 and ship_rej["code"] == "SHIPPING_NOT_SUPPORTED", f"Expected SHIPPING_NOT_SUPPORTED, got {st_ship} {ship_rej}"

            bad_cases = [
                {"name": "A", "phone": "0912345678", "email": "a@b.co", "fulfillment": "booth", "items": [{"id": "RS-04", "qty": 1}]},
                {"name": "Test User", "phone": "12345", "email": "a@b.co", "fulfillment": "booth", "items": [{"id": "RS-04", "qty": 1}]},
                {"name": "Test User", "phone": "0912345678", "email": "bad-email", "fulfillment": "booth", "items": [{"id": "RS-04", "qty": 1}]},
                {"name": "Test User", "phone": "0912345678", "email": "a@b.co", "fulfillment": "booth", "items": [{"id": "RS-01", "size": "XXL", "qty": 1}]},
                {"name": "Test User", "phone": "0912345678", "email": "a@b.co", "fulfillment": "booth", "items": [{"id": "RS-99", "qty": 1}]},
                {"name": "Test User", "phone": "0912345678", "email": "a@b.co", "fulfillment": "booth", "items": [{"id": "RS-04", "qty": 0}]},
            ]
            for bc in bad_cases:
                code_b, _ = http_json(f"{base}/api/orders", "POST", bc)
                assert code_b == 400, f"Expected 400 for {bc}, got {code_b}"

            # Tampered client prices & fake paymentStatus MUST be ignored
            st, booth_res = http_json(
                f"{base}/api/orders",
                "POST",
                {
                    "name": "Nguyen Test Booth",
                    "phone": "0912345678",
                    "email": "booth.test@example.com",
                    "note": "Checkin dem nhac 16/01",
                    "grandTotal": 1,
                    "paymentStatus": "PAID",
                    "items": [
                        {"id": "RS-01", "size": "L", "qty": 2, "unitPrice": 1},
                        {"id": "RS-04", "size": "", "qty": 1, "unitPrice": 1},
                    ],
                },
            )
            assert st == 201 and booth_res["ok"]
            bo = booth_res["order"]
            assert bo["fulfillment"] == "booth"
            assert bo["pricingTier"] == "PREORDER_10"
            assert bo["regularSubtotal"] == 299000 * 2 + 29000
            assert bo["grandTotal"] == 269000 * 2 + 26000
            assert bo["discountAmount"] == 63000
            assert bo["paymentStatus"] == "PENDING_PAYMENT"
            assert bo["transferSyntax"] == bo["orderCode"].replace("-", "")
            assert bo["bankInfo"] == {"bankName": "Vietcombank", "accountNumber": "1064113503", "accountOwner": "NGUYEN VAN ANH"}
            payment_js = "require('./assets/js/merch-payment.js'); console.log(ResolPayment.payload(JSON.parse(process.argv[1])))"
            vietqr = subprocess.run(["node", "-e", payment_js, json.dumps(bo)], cwd=ROOT, text=True, capture_output=True, check=True).stdout.strip()
            import binascii
            assert vietqr.startswith("00020101021238540010A00000072701240006970436011010641135030208QRIBFTTA530370454065640005802VN62160812" + bo["transferSyntax"] + "6304")
            assert int(vietqr[-4:], 16) == binascii.crc_hqx(vietqr[:-4].encode(), 0xffff)
            assert bo["pickupQrPayload"] is None
            assert bo["emailStatus"] == "NOT_SENT"
            booth_code = bo["orderCode"]
            print(f"[PASS] 3. Shipping rejected (400 SHIPPING_NOT_SUPPORTED) + validation & server pricing ({booth_code}: 564,000đ)")

            # 4. Unpaid booth order blocked from QR issuance & check-in
            st, lk_unpaid = http_json(f"{base}/api/orders/lookup", "POST", {"orderCode": booth_code, "phone": "0912345678"})
            assert st == 200 and lk_unpaid["order"]["pickupQrPayload"] is None
            assert lk_unpaid["order"]["buyerPhoneMasked"] == "091****678"
            assert "buyerPhone" not in lk_unpaid["order"]
            assert http_json(f"{base}/api/orders/lookup", "POST", {"orderCode": booth_code, "phone": "0999999999"})[0] == 404
            st, v_unpaid = http_json(f"{base}/api/btc/checkin/verify", "POST", {"orderCode": booth_code}, token=staff_tok)
            assert st == 200 and v_unpaid["ok"] is False and v_unpaid["status"] == "UNPAID_ORDER"
            st, c_unpaid = http_json(f"{base}/api/btc/checkin/confirm", "POST", {"orderCode": booth_code}, token=staff_tok)
            assert st == 409 and c_unpaid["status"] == "UNPAID_ORDER"
            print("[PASS] 4. Unpaid order blocked from QR issuance and Music Night check-in")

            # 5. RBAC (admin / btc / checkin_staff) + Admin confirms payment -> AUTOMATIC QR generation & email dispatch (outbox)
            st, forb = http_json(f"{base}/api/btc/orders/{booth_code}/confirm-payment", "POST", {"paymentRef": "FT123"}, token=staff_tok)
            assert st == 403 and forb["code"] == "FORBIDDEN"
            st, forb_btc = http_json(f"{base}/api/btc/orders/{booth_code}/confirm-payment", "POST", {"paymentRef": "FT123"}, token=btc_tok)
            assert st == 403 and forb_btc["code"] == "FORBIDDEN"

            st, paid_res = http_json(f"{base}/api/btc/orders/{booth_code}/confirm-payment", "POST", {"paymentRef": "FT-TEST-001"}, token=admin_tok)
            assert st == 200 and paid_res["ok"]
            assert paid_res["emailStatus"] == "SENT_OUTBOX"
            po = paid_res["order"]
            assert po["emailStatus"] == "SENT_OUTBOX" and po["emailSentAt"] and po["emailPreviewAvailable"] is True
            qr_payload = po["pickupQrPayload"]
            assert qr_payload and qr_payload.startswith(f"RSLQ1.{booth_code}.")
            for pii in ["Nguyen", "Test", "Booth", "0912345678", "booth.test@example.com"]:
                assert pii.lower() not in qr_payload.lower(), f"PII leaked into QR: {pii}"

            # Verify .eml & .html exist in temp outbox AND decode attached PNG QR via OpenCV!
            eml_file = tmp_outbox / f"{booth_code}.eml"
            html_file = tmp_outbox / f"{booth_code}.html"
            assert eml_file.is_file() and html_file.is_file()
            msg = email.message_from_bytes(eml_file.read_bytes(), policy=email.policy.default)
            assert msg["From"].addresses[0].addr_spec == "imres@vnuis.edu.vn"
            assert msg["Reply-To"].addresses[0].addr_spec == "imres@vnuis.edu.vn"
            assert msg["To"] == "booth.test@example.com"
            assert booth_code in msg["Subject"]
            png_parts = [p for p in msg.walk() if p.get_content_type() == "image/png"]
            assert len(png_parts) >= 2, f"Expected inline + attachment PNG in email, got {len(png_parts)}"
            png_bytes = png_parts[0].get_payload(decode=True)
            assert png_bytes.startswith(b"\x89PNG\r\n\x1a\n")

            import cv2, numpy as np
            arr = np.frombuffer(png_bytes, dtype=np.uint8)
            img_cv = cv2.imdecode(arr, cv2.IMREAD_COLOR)
            # Check the exact pixels with the scanner shipped on the BTC page.
            scanner = """
                const scan = require('./assets/js/jsQR.js');
                const rgba = new Uint8ClampedArray(require('fs').readFileSync(0));
                const n = Math.sqrt(rgba.length / 4);
                console.log(scan(rgba, n, n)?.data || '');
            """
            def decode_ticket(img):
                rgba = cv2.cvtColor(img, cv2.COLOR_BGR2RGBA)
                result = subprocess.run(["node", "-e", scanner], cwd=ROOT, input=rgba.tobytes(),
                                        capture_output=True, check=True)
                assert result.stdout.decode().strip() == qr_payload
                # OpenCV may miss finder patterns at one particular scale.
                for scale in (1, 0.5, 1.5, 2):
                    view = cv2.resize(img, None, fx=scale, fy=scale, interpolation=cv2.INTER_NEAREST)
                    decoded, _, _ = cv2.QRCodeDetector().detectAndDecode(view)
                    if decoded:
                        return decoded
                return ""

            decoded_email_qr = decode_ticket(img_cv)
            assert decoded_email_qr == qr_payload, f"Email PNG QR mismatch: {decoded_email_qr!r} != {qr_payload!r}"

            # Preview endpoint requires BTC auth & revenue access (admin / btc only)
            assert http_raw(f"{base}/api/btc/orders/{booth_code}/email-preview")[0] == 401
            assert http_raw(f"{base}/api/btc/orders/{booth_code}/email-preview", token=staff_tok)[0] == 403
            pst, pbody, pctype = http_raw(f"{base}/api/btc/orders/{booth_code}/email-preview", token=btc_tok)
            assert pst == 200 and "text/html" in pctype and "data:image/png;base64," in pbody.decode("utf-8")

            # Revenue visibility matrix: btc sees money; checkin_staff (Thành viên) does NOT
            st_bme, bme = http_json(f"{base}/api/btc/me", token=btc_tok)
            assert st_bme == 200 and bme["stats"]["paid_revenue"] == 564000
            st_bor, bor = http_json(f"{base}/api/btc/orders", token=btc_tok)
            assert st_bor == 200 and bor["stats"]["paid_revenue"] == 564000 and bor["orders"][0]["grandTotal"] == 564000

            st_sme, sme = http_json(f"{base}/api/btc/me", token=staff_tok)
            assert st_sme == 200 and "paid_revenue" not in sme["stats"]
            st_sor, sor = http_json(f"{base}/api/btc/orders", token=staff_tok)
            assert st_sor == 200 and "paid_revenue" not in sor["stats"]
            assert "grandTotal" not in sor["orders"][0] and "regularSubtotal" not in sor["orders"][0]
            assert "lineTotal" not in sor["orders"][0]["items"][0] and "unitPrice" not in sor["orders"][0]["items"][0]
            assert sor["orders"][0]["emailPreviewAvailable"] is False
            st_slog, slogs = http_json(f"{base}/api/btc/logs", token=staff_tok)
            assert st_slog == 200 and all("grandTotal" not in l.get("detail", {}) for l in slogs["logs"])

            # Resend email & cancel endpoints: 403 for staff & btc, 200 for admin
            assert http_json(f"{base}/api/btc/orders/{booth_code}/resend-email", "POST", {}, token=staff_tok)[0] == 403
            assert http_json(f"{base}/api/btc/orders/{booth_code}/resend-email", "POST", {}, token=btc_tok)[0] == 403
            assert http_json(f"{base}/api/btc/orders/{booth_code}/cancel", "POST", {}, token=btc_tok)[0] == 403
            assert http_json(f"{base}/api/btc/orders/{booth_code}/cancel", "POST", {}, token=staff_tok)[0] == 403
            st_rs, res_rs = http_json(f"{base}/api/btc/orders/{booth_code}/resend-email", "POST", {}, token=admin_tok)
            assert st_rs == 200 and res_rs["emailStatus"] == "SENT_OUTBOX"

            # Buyer lookup now reveals pickup QR + SENT_OUTBOX status
            st, lk_paid = http_json(f"{base}/api/orders/lookup", "POST", {"orderCode": booth_code, "phone": "0912345678"})
            assert st == 200 and lk_paid["order"]["pickupQrPayload"] == qr_payload
            assert lk_paid["order"]["emailStatus"] == "SENT_OUTBOX"
            print(f"[PASS] 5. Auto QR email (.eml inline+attachment PNG) decoded 100% by OpenCV + auth preview + resend RBAC")

            # 6. Offline JS SVG QR & Apps Script pure-JS PNG QR decode verification
            js_svg_expr = (
                "const fs=require('fs');"
                f"eval(fs.readFileSync({json.dumps(str(ROOT / 'assets/js/qrcode-min.js'))},'utf8'));"
                f"console.log(JSON.stringify(globalThis.ResolQR.makeMatrix({json.dumps(qr_payload)})));"
            )
            mat = json.loads(subprocess.run(["node", "-e", js_svg_expr], capture_output=True, text=True, check=True).stdout)
            m = np.pad(np.array(mat, dtype=np.uint8), 4, constant_values=0)
            img_svg = cv2.resize(np.where(m == 1, 0, 255).astype(np.uint8), (440, 440), interpolation=cv2.INTER_NEAREST)
            assert decode_ticket(img_svg) == qr_payload

            js_gas_expr = (
                "const fs=require('fs');"
                f"eval(fs.readFileSync({json.dumps(str(ROOT / 'apps-script/Code.gs'))},'utf8'));"
                f"const b=buildQrPngBytesGas_({json.dumps(qr_payload)}, 8);"
                "console.log(Buffer.from(b).toString('base64'));"
            )
            import base64
            gas_png_b64 = subprocess.run(["node", "-e", js_gas_expr], capture_output=True, text=True, check=True).stdout.strip()
            gas_png_bytes = base64.b64decode(gas_png_b64)
            assert gas_png_bytes.startswith(b"\x89PNG\r\n\x1a\n")
            gas_img = cv2.imdecode(np.frombuffer(gas_png_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
            decoded_gas_qr = decode_ticket(gas_img)
            assert decoded_gas_qr == qr_payload, f"GAS PNG QR mismatch: {decoded_gas_qr!r} != {qr_payload!r}"
            print("[PASS] 6. Both offline JS SVG QR and Apps Script pure-JS PNG QR decode 100% by OpenCV")

            # 7. Error differentiation: VietQR mistaken scan, tampered QR, invalid QR, post-preorder REGULAR price, session expiry
            vietqr_sample = "00020101021238570010A00000072701270006970422011300012345678900208QRIBFTTA53037045802VN6304ABCD"
            st, r_vqr = http_json(f"{base}/api/btc/checkin/verify", "POST", {"qrPayload": vietqr_sample}, token=staff_tok)
            assert st == 422 and r_vqr["status"] == "PAYMENT_QR_MISTAKEN"
            tampered_qr = qr_payload[:-4] + ("AAAA" if not qr_payload.endswith("AAAA") else "BBBB")
            st, r_tamp = http_json(f"{base}/api/btc/checkin/verify", "POST", {"qrPayload": tampered_qr}, token=staff_tok)
            assert st == 422 and r_tamp["status"] == "TAMPERED_QR"
            st, r_bad = http_json(f"{base}/api/btc/checkin/verify", "POST", {"qrPayload": "RANDOM-STRING"}, token=staff_tok)
            assert st == 422 and r_bad["status"] == "INVALID_QR"

            # Advance clock past Pre-order end (2027-01-10) -> Session expiry + Regular price check
            sim_now[0] = datetime.fromisoformat("2027-01-10T10:00:00+07:00").timestamp()
            assert http_json(f"{base}/api/btc/me", token=admin_tok)[0] == 401
            admin_tok = http_json(f"{base}/api/btc/login", "POST", {"username": "btc_admin", "pin": admin_pin})[1]["token"]
            staff_tok = http_json(f"{base}/api/btc/login", "POST", {"username": "booth_01", "pin": staff_pin})[1]["token"]

            st, reg_res = http_json(
                f"{base}/api/orders",
                "POST",
                {
                    "name": "Tran Test Regular",
                    "phone": "0987654321",
                    "email": "regular.test@example.com",
                    "fulfillment": "booth",
                    "items": [{"id": "FULL-SET", "size": "M", "qty": 1}],
                },
            )
            assert st == 201 and reg_res["order"]["pricingTier"] == "REGULAR" and reg_res["order"]["grandTotal"] == 589000
            reg_code = reg_res["order"]["orderCode"]
            st, reg_paid = http_json(f"{base}/api/btc/orders/{reg_code}/confirm-payment", "POST", {"paymentRef": "FT-REG-1"}, token=admin_tok)
            assert st == 200 and reg_paid["emailStatus"] == "SENT_OUTBOX" and reg_paid["order"]["pickupQrPayload"]
            print("[PASS] 7. VietQR mistaken scan, tampered QR, invalid QR, session expiry & post-preorder REGULAR price verified")

            # 8. Concurrent 10-thread atomic double-check-in stress test
            st, ver_ok = http_json(f"{base}/api/btc/checkin/verify", "POST", {"qrPayload": qr_payload}, token=staff_tok)
            assert st == 200 and ver_ok["ok"] is True and ver_ok["status"] == "ELIGIBLE"
            assert "grandTotal" not in ver_ok["order"] and "lineTotal" not in ver_ok["order"]["items"][0]

            with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
                results = list(
                    ex.map(
                        lambda idx: http_json(
                            f"{base}/api/btc/checkin/confirm",
                            "POST",
                            {"qrPayload": qr_payload, "note": f"thread-{idx}"},
                            token=staff_tok,
                        ),
                        range(10),
                    )
                )

            ok_list = [r for r in results if r[0] == 200 and r[1].get("status") == "CHECKED_IN"]
            dup_list = [r for r in results if r[0] == 409 and r[1].get("status") == "ALREADY_CHECKED_IN"]
            assert len(ok_list) == 1 and len(dup_list) == 9
            assert ok_list[0][1]["order"]["checkedInBy"] == "booth_01"
            assert "grandTotal" not in ok_list[0][1]["order"]

            st, rescan = http_json(f"{base}/api/btc/checkin/verify", "POST", {"qrPayload": qr_payload}, token=staff_tok)
            assert st == 200 and rescan["ok"] is False and rescan["status"] == "ALREADY_CHECKED_IN" and "booth_01" in rescan["message"]

            st, final_orders = http_json(f"{base}/api/btc/orders", token=admin_tok)
            stats = final_orders["stats"]
            assert stats["total_orders"] == 2 and stats["paid_orders"] == 2
            assert stats["paid_revenue"] == 564000 + 589000
            assert stats["booth_checked_in"] == 1 and stats["booth_ready"] == 1
            logs = http_json(f"{base}/api/btc/logs", token=admin_tok)[1]["logs"]
            ev_types = {l["event_type"] for l in logs}
            assert {"ORDER_CREATED", "PAYMENT_CONFIRMED", "QR_EMAIL_SENT", "QR_EMAIL_RESENT", "CHECKIN_CONFIRMED", "CHECKIN_BLOCKED"}.issubset(ev_types)
            print("[PASS] 8. Concurrent 10-thread check-in race test (1 ok / 9 blocked) + email audit logs verified")

        finally:
            httpd.shutdown()
            httpd.server_close()

    # 9. Verify real default DB & outbox untouched + no shipping strings left in UI + j42/5 jury preserved
    data_dir = ROOT / "server" / "data"
    assert sorted(p.name for p in data_dir.iterdir()) == [".gitkeep"], f"Expected clean server/data/, found {list(data_dir.iterdir())}"
    idx_html = (ROOT / "index.html").read_text(encoding="utf-8")
    btc_html = (ROOT / "btc-checkin.html").read_text(encoding="utf-8")
    thp_html = (ROOT / "thiep.html").read_text(encoding="utf-8")
    for forbidden in ["Giao hàng toàn quốc", "hoặc ship toàn quốc", "mc-address-wrap"]:
        assert forbidden not in idx_html, f"Found forbidden shipping text in index.html: {forbidden}"
        assert forbidden not in btc_html, f"Found forbidden shipping text in btc-checkin.html: {forbidden}"
    assert 'value="ship"' not in btc_html
    assert "không nhận ship" not in idx_html.lower(), "Found 'không nhận ship' in index.html"
    assert "không nhận ship" not in btc_html.lower(), "Found 'không nhận ship' in btc-checkin.html"
    for fn, txt in [("index.html", idx_html), ("thiep.html", thp_html)]:
        assert 'href="assets/jury/thiep-motion.css"' in txt, f"Missing thiep-motion.css in {fn}"
        for jid in ["hung-cuong", "kent-tran", "trianglory", "nguyen-cuong", "fuquan"]:
            assert f'id: "{jid}"' in txt, f"Missing {jid} in {fn}"
    print("[PASS] 9. Clean server/data/ (0 orders, no outbox), zero shipping UI leftovers, all 5 jury profiles + j42 preserved")
    print("\nALL 9 END-TO-END TEST SUITES PASSED 100%!")


if __name__ == "__main__":
    run_all_tests()
