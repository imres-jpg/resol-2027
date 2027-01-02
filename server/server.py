#!/usr/bin/env python3
"""
RESOL 2027 — Local Merch Order & Booth QR Check-in Server
- Zero external dependencies (Python 3 stdlib + SQLite3 WAL).
- Initializes with 0 orders, 0 VND revenue, 0 checked-in.
- Server-side catalog validation, price recalculation, unique order codes.
- Manual BTC payment confirmation (never auto-marked paid).
- Opaque HMAC-SHA256 signed Pickup QR (zero PII, distinct from VietQR payment QR).
- Server-side authenticated BTC staff RBAC (admin / checkin_staff).
- Atomic concurrency-safe booth check-in via SQLite BEGIN IMMEDIATE + conditional UPDATE.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import html as html_lib
import json
import mimetypes
import os
import re
import secrets
import smtplib
import sqlite3
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

try:
    from qr_png import render_qr_png_bytes
except ImportError:  # pragma: no cover
    from server.qr_png import render_qr_png_bytes

ICT = timezone(timedelta(hours=7))

# Exact Pre-order window from 42/index.html
MERCH_SENDER = "imres@vnuis.edu.vn"
PREORDER_START_ISO = "2027-01-01T00:00:00+07:00"
PREORDER_END_ISO = "2027-01-08T23:59:59+07:00"
PREORDER_END_TS = datetime.fromisoformat(PREORDER_END_ISO).timestamp()

# Exact real catalog extracted from 42/index.html MERCH_PRODUCTS
MERCH_CATALOG: dict[str, dict[str, Any]] = {
    "RS-01": {
        "id": "RS-01",
        "code": "RS-01",
        "name": "Áo Raglan Tay Dài",
        "regularPrice": 299000,
        "preorderPrice": 269000,
        "sizes": ["S", "M", "L", "XL"],
    },
    "RS-02": {
        "id": "RS-02",
        "code": "RS-02",
        "name": "Mũ Washed Distressed",
        "regularPrice": 199000,
        "preorderPrice": 179000,
        "sizes": [],
    },
    "RS-03": {
        "id": "RS-03",
        "code": "RS-03",
        "name": "Khăn Bandana Flame & Vinyl",
        "regularPrice": 89000,
        "preorderPrice": 80000,
        "sizes": [],
    },
    "RS-04": {
        "id": "RS-04",
        "code": "RS-04",
        "name": "Móc Khóa Acrylic Trái Tim",
        "regularPrice": 29000,
        "preorderPrice": 26000,
        "sizes": [],
    },
    "FULL-SET": {
        "id": "FULL-SET",
        "code": "FULL-SET",
        "name": "Full Set 04 Món Merch RESOL 2027",
        "regularPrice": 589000,
        "preorderPrice": 530100,
        "sizes": ["S", "M", "L", "XL"],
        "bundleIncludes": ["RS-01 (theo size chọn)", "RS-02 Mũ", "RS-03 Bandana", "RS-04 Móc khóa"],
    },
    "CB-01": {
        "id": "CB-01",
        "code": "CB-01",
        "name": "Áo Raglan + Mũ Washed",
        "regularPrice": 479000,
        "preorderPrice": 431100,
        "sizes": [
            "S",
            "M",
            "L",
            "XL"
        ],
        "bundleIncludes": [
            "RS-01",
            "RS-02"
        ]
    },
    "CB-02": {
        "id": "CB-02",
        "code": "CB-02",
        "name": "Áo Raglan + Bandana",
        "regularPrice": 369000,
        "preorderPrice": 332100,
        "sizes": [
            "S",
            "M",
            "L",
            "XL"
        ],
        "bundleIncludes": [
            "RS-01",
            "RS-03"
        ]
    },
    "CB-03": {
        "id": "CB-03",
        "code": "CB-03",
        "name": "Mũ Washed + Bandana + Móc khóa",
        "regularPrice": 299000,
        "preorderPrice": 269100,
        "sizes": [],
        "bundleIncludes": [
            "RS-02",
            "RS-03",
            "RS-04"
        ]
    },
    "CB-04": {
        "id": "CB-04",
        "code": "CB-04",
        "name": "Bandana + Móc khóa",
        "regularPrice": 110000,
        "preorderPrice": 99000,
        "sizes": [],
        "bundleIncludes": [
            "RS-03",
            "RS-04"
        ]
    },
}

CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"  # Crockford-like, avoids 0/O/1/I
PHONE_RE = re.compile(r"^0\d{8,10}$")
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]{2,}$")
ORDER_CODE_RE = re.compile(r"^RSL27-M-[2-9A-HJ-NP-Z]{6}$")
PICKUP_QR_PREFIX = "RSLQ1."
SESSION_TTL_SECONDS = 12 * 3600


def now_ict() -> datetime:
    return datetime.now(ICT)


def now_iso() -> str:
    return now_ict().isoformat(timespec="seconds")


def load_dotenv(env_path: Path) -> None:
    if not env_path.is_file():
        return
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


def can_view_revenue(actor: dict[str, Any] | None) -> bool:
    return bool(actor and actor.get("role") in ("admin", "btc"))


def hash_pin(pin: str, salt_hex: str) -> str:
    dk = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), bytes.fromhex(salt_hex), 120_000)
    return dk.hex()


def verify_pin(pin: str, salt_hex: str, expected_hex: str) -> bool:
    actual = hash_pin(pin, salt_hex)
    return hmac.compare_digest(actual, expected_hex)


def mask_phone(phone: str) -> str:
    if len(phone) < 6:
        return "***"
    return phone[:3] + "****" + phone[-3:]


def mask_email(email: str) -> str:
    if "@" not in email:
        return "***"
    local, dom = email.split("@", 1)
    head = local[:2] if len(local) >= 2 else local[:1]
    return f"{head}***@{dom}"


def fmt_vnd(amount: int) -> str:
    return f"{int(amount):,}".replace(",", ".") + "đ"


class EmailDispatcher:
    """Safely dispatches QR check-in emails via local outbox (default) or SMTP."""

    def __init__(
        self,
        mode: str = "outbox",
        outbox_dir: Path | None = None,
        smtp_cfg: dict[str, Any] | None = None,
    ) -> None:
        self.mode = (mode or "outbox").strip().lower()
        self.outbox_dir = Path(outbox_dir) if outbox_dir else None
        self.smtp_cfg = smtp_cfg or {}

    def build_qr_email(self, order: dict[str, Any]) -> tuple[EmailMessage, str, bytes]:
        code = order["orderCode"]
        recipient = order["buyerEmail"]
        buyer_name = order["buyerName"]
        qr_payload = order["pickupQrPayload"]
        if not qr_payload:
            raise ValueError("Order has no pickup QR payload")

        png_bytes = render_qr_png_bytes(qr_payload, scale=8, quiet=4)
        png_b64 = base64.b64encode(png_bytes).decode("ascii")
        png_filename = f"RESOL2027-QR-{code}.png"
        cid_val = f"resol-qr-{code}@resol2027.local"

        items_rows_html = "".join(
            (
                "<tr>"
                f"<td style='padding:8px 10px;border-bottom:1px solid #e4ddcb;'>"
                f"<strong>{html_lib.escape(str(it['name']))}</strong><br>"
                f"<span style='font-size:12px;color:#533a60;'>{html_lib.escape(str(it['code']))} · Size: {html_lib.escape(str(it['size']))}</span>"
                "</td>"
                f"<td style='padding:8px 10px;border-bottom:1px solid #e4ddcb;text-align:center;'>×{int(it['qty'])}</td>"
                f"<td style='padding:8px 10px;border-bottom:1px solid #e4ddcb;text-align:right;'>{fmt_vnd(int(it['lineTotal']))}</td>"
                "</tr>"
            )
            for it in order.get("items", [])
        )
        items_text = "\n".join(
            f"- {it['code']} {it['name']} (Size {it['size']}) x {it['qty']} = {fmt_vnd(int(it['lineTotal']))}"
            for it in order.get("items", [])
        )

        subject = f"[RESOL 2027] Xác nhận thanh toán & Mã QR Check-in Đêm nhạc + Nhận Merch (#{code})"
        plain_body = (
            f"Chào {buyer_name},\n\n"
            f"Ban Tổ Chức RESOL 2027 xác nhận đã nhận thanh toán cho đơn Merch #{code}.\n"
            f"Mã QR đính kèm ({png_filename}) đồng thời là VÉ CHECK-IN THAM DỰ ĐÊM NHẠC "
            f"& NHẬN MERCH trực tiếp tại Booth (16/01/2027).\n\n"
            f"Thông tin đơn hàng:\n{items_text}\n"
            f"Tổng đã xác nhận: {fmt_vnd(int(order['grandTotal']))}\n\n"
            f"Lưu ý: Vui lòng không chia sẻ mã QR này cho người khác. "
            f"Mỗi mã QR chỉ sử dụng check-in một lần duy nhất tại booth 16/01/2027.\n"
        )

        def render_html(img_src: str) -> str:
            return f"""<!DOCTYPE html>
<html lang="vi">
<head><meta charset="utf-8"><title>{html_lib.escape(subject)}</title></head>
<body style="margin:0;padding:24px;background:#130E12;font-family:'Be Vietnam Pro',Arial,sans-serif;color:#130E12;">
  <div style="max-width:580px;margin:0 auto;background:#FAF6EE;border:2px solid #130E12;border-radius:16px;overflow:hidden;">
    <div style="background:#340417;color:#FAF6EE;padding:22px 26px;text-align:center;">
      <div style="font-size:11px;letter-spacing:0.18em;color:#E19FC7;font-weight:700;text-transform:uppercase;">RESOL 2027 · Beyond the Sound</div>
      <h1 style="margin:6px 0 0;font-size:24px;font-family:Georgia,serif;">Vé QR Đêm Nhạc &amp; Nhận Merch</h1>
    </div>
    <div style="padding:24px 26px;">
      <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">
        Chào <strong>{html_lib.escape(buyer_name)}</strong>,<br>
        Ban Tổ Chức xác nhận đã nhận thanh toán cho đơn hàng <strong style="color:#4C042D;">{html_lib.escape(code)}</strong>.
        Đến ngày <strong>16/01/2027</strong>, bạn chỉ cần xuất trình mã QR bên dưới tại quầy Booth để <strong>check-in tham dự Đêm nhạc và nhận trực tiếp bộ Merch</strong>.
      </p>
      <div style="margin:20px 0;padding:18px;background:#FFFFFF;border:2px solid #E19FC7;border-radius:12px;text-align:center;">
        <div style="display:inline-block;padding:4px 12px;border-radius:999px;background:#4C042D;color:#FAF6EE;font-size:10.5px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;margin-bottom:12px;">
          QR Check-in Đêm Nhạc &amp; Nhận Merch · 16/01/2027
        </div><br>
        <img src="{img_src}" alt="Mã QR Check-in RESOL 2027" width="240" height="240" style="display:inline-block;border:1px solid #e4ddcb;padding:6px;background:#fff;">
        <div style="margin-top:10px;font-size:12px;color:#4C042D;font-weight:700;">Mã đơn: {html_lib.escape(code)}</div>
        <div style="margin-top:4px;font-size:11px;color:#533A60;">Mã QR không chứa SĐT/Email cá nhân và chỉ có hiệu lực check-in 01 lần duy nhất.</div>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:13px;margin:16px 0;">
        <thead>
          <tr style="background:#E4DDCB;">
            <th style="padding:8px 10px;text-align:left;font-size:11px;text-transform:uppercase;">Sản phẩm</th>
            <th style="padding:8px 10px;text-align:center;font-size:11px;text-transform:uppercase;">SL</th>
            <th style="padding:8px 10px;text-align:right;font-size:11px;text-transform:uppercase;">Thành tiền</th>
          </tr>
        </thead>
        <tbody>{items_rows_html}</tbody>
        <tfoot>
          <tr>
            <td colspan="2" style="padding:10px;font-weight:800;text-transform:uppercase;font-size:12px;">Tổng đã xác nhận</td>
            <td style="padding:10px;text-align:right;font-weight:800;font-size:16px;color:#4C042D;">{fmt_vnd(int(order['grandTotal']))}</td>
          </tr>
        </tfoot>
      </table>
      <p style="margin:14px 0 0;padding:12px;background:#E4DDCB;border-radius:10px;font-size:12px;line-height:1.5;">
        <strong>Lưu ý quan trọng:</strong> Vui lòng giữ bí mật mã QR này (không đăng công khai lên mạng xã hội). File ảnh PNG cũng được đính kèm trong email để bạn dễ lưu sẵn trên điện thoại.
      </p>
    </div>
  </div>
</body>
</html>"""

        html_cid = render_html(f"cid:{cid_val}")
        html_preview = render_html(f"data:image/png;base64,{png_b64}")

        msg = EmailMessage()
        msg["Subject"] = subject
        msg["From"] = f"BTC RESOL 2027 - IMRES <{MERCH_SENDER}>"
        msg["Reply-To"] = MERCH_SENDER
        msg["To"] = recipient
        msg.set_content(plain_body)
        msg.add_alternative(html_cid, subtype="html")
        # Inline image inside HTML alternative part
        html_part = msg.get_payload()[1]
        html_part.add_related(
            png_bytes,
            maintype="image",
            subtype="png",
            cid=f"<{cid_val}>",
            filename=png_filename,
        )
        # Also attach downloadable PNG file
        msg.add_attachment(
            png_bytes,
            maintype="image",
            subtype="png",
            filename=png_filename,
        )
        return msg, html_preview, png_bytes

    def send_qr_email(self, order: dict[str, Any]) -> tuple[str, str, str]:
        """Returns (email_status, preview_filename, error_message)."""
        try:
            msg, html_preview, _ = self.build_qr_email(order)
            code = order["orderCode"]
            if self.mode == "smtp":
                host = str(self.smtp_cfg.get("host") or "").strip()
                port = int(self.smtp_cfg.get("port") or 465)
                user = str(self.smtp_cfg.get("user") or "").strip()
                password = str(self.smtp_cfg.get("password") or "")
                if not host or not user or not password:
                    return ("FAILED", "", "Thiếu cấu hình SMTP (RESOL_SMTP_HOST / USER / PASS).")
                configured_from = str(self.smtp_cfg.get("from_addr") or MERCH_SENDER).strip().lower()
                if configured_from != MERCH_SENDER or user.lower() != MERCH_SENDER:
                    return ("FAILED", "", f"Cần cấu hình SMTP bằng tài khoản {MERCH_SENDER}.")
                if port == 465:
                    with smtplib.SMTP_SSL(host, port, timeout=20) as smtp:
                        smtp.login(user, password)
                        smtp.send_message(msg)
                else:
                    with smtplib.SMTP(host, port, timeout=20) as smtp:
                        smtp.starttls()
                        smtp.login(user, password)
                        smtp.send_message(msg)
                return ("SENT_SMTP", "", "")

            # Default safe local mode: write .eml and self-contained .html into outbox_dir
            if not self.outbox_dir:
                return ("FAILED", "", "Chưa cấu hình thư mục outbox cục bộ.")
            self.outbox_dir.mkdir(parents=True, exist_ok=True)
            preview_name = f"{code}.html"
            eml_name = f"{code}.eml"
            (self.outbox_dir / eml_name).write_bytes(msg.as_bytes())
            (self.outbox_dir / preview_name).write_text(html_preview, encoding="utf-8")
            return ("SENT_OUTBOX", preview_name, "")
        except Exception as exc:
            return ("FAILED", "", str(exc)[:300])


class MerchBackend:
    """Thread-safe SQLite backend for RESOL 2027 Merch & Booth Check-in."""

    def __init__(
        self,
        db_path: Path,
        qr_secret: str,
        session_secret: str,
        btc_users: dict[str, dict[str, str]],
        bank_info: dict[str, str] | None = None,
        email_dispatcher: EmailDispatcher | None = None,
        clock_fn=None,
    ) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.qr_secret = qr_secret.encode("utf-8")
        self.session_secret = session_secret.encode("utf-8")
        self.btc_users = btc_users
        self.bank_info = bank_info or {"bankName": "Vietcombank", "accountNumber": "1064113503", "accountOwner": "NGUYEN VAN ANH"}
        self.email_dispatcher = email_dispatcher or EmailDispatcher(
            mode="outbox",
            outbox_dir=self.db_path.parent / "outbox",
        )
        self.clock_fn = clock_fn or time.time
        self._init_lock = threading.Lock()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA busy_timeout=10000;")
        return conn

    def _init_db(self) -> None:
        with self._init_lock:
            conn = self._connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS orders (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        order_code TEXT NOT NULL UNIQUE,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        pricing_tier TEXT NOT NULL,
                        buyer_name TEXT NOT NULL,
                        buyer_phone TEXT NOT NULL,
                        buyer_email TEXT NOT NULL,
                        fulfillment TEXT NOT NULL CHECK (fulfillment IN ('booth', 'ship')),
                        shipping_address TEXT NOT NULL DEFAULT '',
                        note TEXT NOT NULL DEFAULT '',
                        items_json TEXT NOT NULL,
                        total_qty INTEGER NOT NULL,
                        regular_subtotal INTEGER NOT NULL,
                        discount_amount INTEGER NOT NULL,
                        shipping_fee INTEGER NOT NULL DEFAULT 0,
                        grand_total INTEGER NOT NULL,
                        transfer_syntax TEXT NOT NULL,
                        order_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (order_status IN ('ACTIVE', 'CANCELLED')),
                        payment_status TEXT NOT NULL DEFAULT 'PENDING_PAYMENT' CHECK (payment_status IN ('PENDING_PAYMENT', 'PAID')),
                        paid_at TEXT,
                        paid_by TEXT,
                        payment_ref TEXT NOT NULL DEFAULT '',
                        qr_nonce TEXT,
                        checkin_status TEXT NOT NULL DEFAULT 'NOT_CHECKED_IN' CHECK (checkin_status IN ('NOT_CHECKED_IN', 'CHECKED_IN', 'NOT_APPLICABLE')),
                        checked_in_at TEXT,
                        checked_in_by TEXT,
                        checkin_method TEXT,
                        checkin_note TEXT NOT NULL DEFAULT '',
                        email_status TEXT NOT NULL DEFAULT 'NOT_SENT',
                        email_sent_at TEXT,
                        email_error TEXT NOT NULL DEFAULT '',
                        email_preview_file TEXT NOT NULL DEFAULT ''
                    );

                    CREATE INDEX IF NOT EXISTS idx_orders_code ON orders(order_code);
                    CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(buyer_phone);
                    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(payment_status, fulfillment, checkin_status);

                    CREATE TABLE IF NOT EXISTS audit_logs (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        created_at TEXT NOT NULL,
                        event_type TEXT NOT NULL,
                        order_code TEXT NOT NULL DEFAULT '',
                        actor TEXT NOT NULL,
                        role TEXT NOT NULL DEFAULT '',
                        outcome TEXT NOT NULL,
                        detail_json TEXT NOT NULL DEFAULT '{}'
                    );

                    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_audit_order ON audit_logs(order_code);
                    """
                )
                # Lightweight migration if opening an existing SQLite DB without email tracking columns
                existing_cols = {r["name"] for r in conn.execute("PRAGMA table_info(orders)").fetchall()}
                for col, ddl in [
                    ("email_status", "TEXT NOT NULL DEFAULT 'NOT_SENT'"),
                    ("email_sent_at", "TEXT"),
                    ("email_error", "TEXT NOT NULL DEFAULT ''"),
                    ("email_preview_file", "TEXT NOT NULL DEFAULT ''"),
                ]:
                    if col not in existing_cols:
                        conn.execute(f"ALTER TABLE orders ADD COLUMN {col} {ddl}")
            finally:
                conn.close()

    def is_preorder_active(self) -> bool:
        return self.clock_fn() <= PREORDER_END_TS

    # ---- Pickup QR Token (Zero PII, HMAC-SHA256 signed) ----
    def _sign_qr(self, order_code: str, nonce: str) -> str:
        msg = f"RSLQ1|{order_code}|{nonce}".encode("utf-8")
        digest = hmac.new(self.qr_secret, msg, hashlib.sha256).digest()
        return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")[:24]

    def build_pickup_qr(self, order_code: str, nonce: str) -> str:
        return f"RSLQ1.{order_code}.{nonce}.{self._sign_qr(order_code, nonce)}"

    def parse_and_verify_qr(self, raw_payload: str) -> tuple[str, str | None, str | None]:
        """Returns (status, order_code, nonce). status in {'OK','PAYMENT_QR_MISTAKEN','INVALID_FORMAT','TAMPERED'}."""
        s = (raw_payload or "").strip()
        if not s:
            return ("INVALID_FORMAT", None, None)
        # EMVCo / VietQR payment QR detection (always starts with 000201)
        if s.startswith("000201") or "A000000727" in s or "vietqr" in s.lower():
            return ("PAYMENT_QR_MISTAKEN", None, None)
        if not s.startswith(PICKUP_QR_PREFIX):
            return ("INVALID_FORMAT", None, None)
        parts = s.split(".")
        if len(parts) != 4 or parts[0] != "RSLQ1":
            return ("INVALID_FORMAT", None, None)
        _, order_code, nonce, sig = parts
        if not ORDER_CODE_RE.match(order_code) or not re.match(r"^[a-f0-9]{12}$", nonce):
            return ("INVALID_FORMAT", None, None)
        expected = self._sign_qr(order_code, nonce)
        if not hmac.compare_digest(sig, expected):
            return ("TAMPERED", order_code, None)
        return ("OK", order_code, nonce)

    # ---- BTC Auth (Server-side RBAC session tokens) ----
    def authenticate_btc(self, username: str, pin: str) -> dict[str, Any] | None:
        uname = (username or "").strip()
        rec = self.btc_users.get(uname)
        if not rec or not verify_pin(pin or "", rec["salt"], rec["pin_hash"]):
            return None
        exp = int(self.clock_fn()) + SESSION_TTL_SECONDS
        payload = {"u": uname, "r": rec["role"], "exp": exp}
        b64 = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii").rstrip("=")
        sig = base64.urlsafe_b64encode(hmac.new(self.session_secret, b64.encode("ascii"), hashlib.sha256).digest()).decode("ascii").rstrip("=")
        return {
            "token": f"btc1.{b64}.{sig}",
            "username": uname,
            "role": rec["role"],
            "expiresAt": datetime.fromtimestamp(exp, ICT).isoformat(timespec="seconds"),
        }

    def verify_session(self, auth_header: str | None) -> dict[str, Any] | None:
        if not auth_header or not auth_header.startswith("Bearer "):
            return None
        tok = auth_header[7:].strip()
        parts = tok.split(".")
        if len(parts) != 3 or parts[0] != "btc1":
            return None
        _, b64, sig = parts
        expected = base64.urlsafe_b64encode(hmac.new(self.session_secret, b64.encode("ascii"), hashlib.sha256).digest()).decode("ascii").rstrip("=")
        if not hmac.compare_digest(sig, expected):
            return None
        pad = "=" * ((4 - len(b64) % 4) % 4)
        try:
            payload = json.loads(base64.urlsafe_b64decode(b64 + pad).decode("utf-8"))
        except Exception:
            return None
        if int(payload.get("exp", 0)) < int(self.clock_fn()):
            return None
        uname = payload.get("u")
        if uname not in self.btc_users:
            return None
        return {"username": uname, "role": self.btc_users[uname]["role"]}

    def _log(
        self,
        conn: sqlite3.Connection,
        event_type: str,
        order_code: str,
        actor: str,
        role: str,
        outcome: str,
        detail: dict[str, Any] | None = None,
    ) -> None:
        conn.execute(
            """
            INSERT INTO audit_logs (created_at, event_type, order_code, actor, role, outcome, detail_json)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (now_iso(), event_type, order_code, actor, role, outcome, json.dumps(detail or {}, ensure_ascii=False)),
        )

    def _generate_order_code(self, conn: sqlite3.Connection) -> str:
        for _ in range(30):
            suffix = "".join(secrets.choice(CODE_ALPHABET) for _ in range(6))
            code = f"RSL27-M-{suffix}"
            row = conn.execute("SELECT 1 FROM orders WHERE order_code = ?", (code,)).fetchone()
            if not row:
                return code
        raise RuntimeError("Failed to generate unique order code")

    # ---- Order Creation (Public endpoint, strict server-side validation & pricing) ----
    def create_order(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if not isinstance(body, dict):
            return (400, {"ok": False, "code": "INVALID_BODY", "message": "Dữ liệu gửi lên không hợp lệ."})

        name = str(body.get("name") or "").strip()
        phone = re.sub(r"\s+", "", str(body.get("phone") or ""))
        email = str(body.get("email") or "").strip()
        fulfillment = str(body.get("fulfillment") or "booth").strip().lower()
        note = str(body.get("note") or "").strip()[:300]
        raw_items = body.get("items")

        if len(name) < 2 or len(name) > 100:
            return (400, {"ok": False, "code": "INVALID_NAME", "message": "Vui lòng nhập họ và tên hợp lệ (2–100 ký tự)."})
        if not PHONE_RE.match(phone):
            return (400, {"ok": False, "code": "INVALID_PHONE", "message": "Số điện thoại Việt Nam phải bắt đầu bằng 0 và dài 9–11 chữ số."})
        if not EMAIL_RE.match(email) or len(email) > 120:
            return (400, {"ok": False, "code": "INVALID_EMAIL", "message": "Vui lòng nhập địa chỉ email hợp lệ để nhận mã QR."})
        if fulfillment != "booth":
            return (
                400,
                {
                    "ok": False,
                    "code": "SHIPPING_NOT_SUPPORTED",
                    "message": "RESOL 2027 không nhận ship. Toàn bộ đơn Merch được nhận trực tiếp tại Booth và dùng làm QR check-in tham dự Đêm nhạc 16/01/2027.",
                },
            )
        address = ""
        if not isinstance(raw_items, list) or len(raw_items) == 0 or len(raw_items) > 20:
            return (400, {"ok": False, "code": "INVALID_ITEMS", "message": "Giỏ hàng phải có từ 1 đến 20 dòng sản phẩm."})

        # Merge & strictly validate items; ignore ANY client-provided price/total
        merged: dict[tuple[str, str], int] = {}
        for idx, it in enumerate(raw_items):
            if not isinstance(it, dict):
                return (400, {"ok": False, "code": "INVALID_ITEM", "message": f"Sản phẩm dòng #{idx + 1} không hợp lệ."})
            sku = str(it.get("id") or it.get("sku") or "").strip().upper()
            if sku not in MERCH_CATALOG:
                return (400, {"ok": False, "code": "UNKNOWN_SKU", "message": f"Mã sản phẩm không tồn tại: {sku}."})
            prod = MERCH_CATALOG[sku]
            size = str(it.get("size") or "").strip().upper()
            if prod["sizes"]:
                if size not in prod["sizes"]:
                    return (400, {"ok": False, "code": "INVALID_SIZE", "message": f"Sản phẩm {sku} yêu cầu chọn size hợp lệ ({'/'.join(prod['sizes'])})."})
            else:
                if size not in ("", "FREESIZE"):
                    return (400, {"ok": False, "code": "INVALID_SIZE", "message": f"Sản phẩm {sku} là freesize, không dùng size '{size}'."})
                size = ""
            raw_qty = it.get("qty")
            if isinstance(raw_qty, bool) or not isinstance(raw_qty, int) or raw_qty < 1 or raw_qty > 20:
                return (400, {"ok": False, "code": "INVALID_QTY", "message": f"Số lượng cho {sku} phải là số nguyên từ 1 đến 20."})
            key = (sku, size)
            new_qty = merged.get(key, 0) + raw_qty
            if new_qty > 20:
                return (400, {"ok": False, "code": "QTY_LIMIT_EXCEEDED", "message": f"Tổng số lượng cho {sku} {size} không vượt quá 20."})
            merged[key] = new_qty

        pre = self.is_preorder_active()
        pricing_tier = "PREORDER_10" if pre else "REGULAR"
        normalized_items = []
        regular_subtotal = 0
        final_subtotal = 0
        total_qty = 0

        for (sku, size), qty in merged.items():
            prod = MERCH_CATALOG[sku]
            reg_unit = prod["regularPrice"]
            unit = prod["preorderPrice"] if pre else reg_unit
            line_reg = reg_unit * qty
            line_total = unit * qty
            regular_subtotal += line_reg
            final_subtotal += line_total
            total_qty += qty
            normalized_items.append(
                {
                    "id": sku,
                    "code": prod["code"],
                    "name": prod["name"],
                    "size": size or "Freesize",
                    "qty": qty,
                    "regularUnitPrice": reg_unit,
                    "unitPrice": unit,
                    "lineTotal": line_total,
                }
            )

        discount_amount = max(0, regular_subtotal - final_subtotal)
        shipping_fee = 0
        grand_total = final_subtotal + shipping_fee
        checkin_status = "NOT_CHECKED_IN"

        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE;")
            order_code = self._generate_order_code(conn)
            ts = now_iso()
            transfer_syntax = order_code.replace("-", "")
            conn.execute(
                """
                INSERT INTO orders (
                    order_code, created_at, updated_at, pricing_tier,
                    buyer_name, buyer_phone, buyer_email, fulfillment,
                    shipping_address, note, items_json, total_qty,
                    regular_subtotal, discount_amount, shipping_fee, grand_total,
                    transfer_syntax, order_status, payment_status, checkin_status
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 'PENDING_PAYMENT', ?)
                """,
                (
                    order_code, ts, ts, pricing_tier,
                    name, phone, email, fulfillment,
                    address, note, json.dumps(normalized_items, ensure_ascii=False), total_qty,
                    regular_subtotal, discount_amount, shipping_fee, grand_total,
                    transfer_syntax, checkin_status,
                ),
            )
            self._log(
                conn,
                "ORDER_CREATED",
                order_code,
                "customer",
                "customer",
                "OK",
                {"fulfillment": fulfillment, "grandTotal": grand_total, "totalQty": total_qty, "pricingTier": pricing_tier},
            )
            conn.execute("COMMIT;")
            row = conn.execute("SELECT * FROM orders WHERE order_code = ?", (order_code,)).fetchone()
            return (201, {"ok": True, "order": self._serialize_order(row, audience="buyer")})
        except Exception as exc:
            conn.execute("ROLLBACK;")
            return (500, {"ok": False, "code": "SERVER_ERROR", "message": f"Không thể lưu đơn hàng: {exc}"})
        finally:
            conn.close()

    # ---- Buyer Self-Lookup (Exact order_code + buyer_phone, zero public listing) ----
    def lookup_order_buyer(self, order_code: str, phone: str) -> tuple[int, dict[str, Any]]:
        code = (order_code or "").strip().upper()
        clean_phone = re.sub(r"\s+", "", str(phone or ""))
        if not ORDER_CODE_RE.match(code) or not PHONE_RE.match(clean_phone):
            return (400, {"ok": False, "code": "INVALID_LOOKUP", "message": "Vui lòng nhập đúng mã đơn (RSL27-M-XXXXXX) và số điện thoại đặt hàng."})
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT * FROM orders WHERE order_code = ? AND buyer_phone = ?",
                (code, clean_phone),
            ).fetchone()
            if not row:
                return (404, {"ok": False, "code": "ORDER_NOT_FOUND", "message": "Không tìm thấy đơn khớp với mã đơn và số điện thoại này."})
            return (200, {"ok": True, "order": self._serialize_order(row, audience="buyer")})
        finally:
            conn.close()

    # ---- BTC Endpoints (Authenticated) ----
    def get_dashboard_stats(self, include_revenue: bool = True) -> dict[str, Any]:
        conn = self._connect()
        try:
            row = conn.execute(
                """
                SELECT
                    COUNT(*) AS total_orders,
                    COALESCE(SUM(CASE WHEN order_status='ACTIVE' THEN 1 ELSE 0 END), 0) AS active_orders,
                    COALESCE(SUM(CASE WHEN order_status='ACTIVE' AND payment_status='PENDING_PAYMENT' THEN 1 ELSE 0 END), 0) AS pending_payment,
                    COALESCE(SUM(CASE WHEN order_status='ACTIVE' AND payment_status='PAID' THEN 1 ELSE 0 END), 0) AS paid_orders,
                    COALESCE(SUM(CASE WHEN order_status='ACTIVE' AND payment_status='PAID' THEN grand_total ELSE 0 END), 0) AS paid_revenue,
                    COALESCE(SUM(CASE WHEN order_status='ACTIVE' AND payment_status='PAID' AND fulfillment='booth' AND checkin_status='NOT_CHECKED_IN' THEN 1 ELSE 0 END), 0) AS booth_ready,
                    COALESCE(SUM(CASE WHEN order_status='ACTIVE' AND fulfillment='booth' AND checkin_status='CHECKED_IN' THEN 1 ELSE 0 END), 0) AS booth_checked_in,
                    COALESCE(SUM(CASE WHEN order_status='ACTIVE' AND fulfillment='ship' THEN 1 ELSE 0 END), 0) AS ship_orders,
                    COALESCE(SUM(CASE WHEN order_status='CANCELLED' THEN 1 ELSE 0 END), 0) AS cancelled_orders
                FROM orders
                """
            ).fetchone()
            out = dict(row)
            if not include_revenue:
                out.pop("paid_revenue", None)
            return out
        finally:
            conn.close()

    def list_orders_btc(self, status_filter: str = "all", query: str = "", include_revenue: bool = True) -> list[dict[str, Any]]:
        conn = self._connect()
        try:
            clauses = ["1=1"]
            params: list[Any] = []
            sf = (status_filter or "all").lower()
            if sf == "pending":
                clauses.append("order_status = 'ACTIVE' AND payment_status = 'PENDING_PAYMENT'")
            elif sf == "booth_ready":
                clauses.append("order_status = 'ACTIVE' AND payment_status = 'PAID' AND fulfillment = 'booth' AND checkin_status = 'NOT_CHECKED_IN'")
            elif sf == "checked_in":
                clauses.append("checkin_status = 'CHECKED_IN'")
            elif sf == "ship":
                clauses.append("order_status = 'ACTIVE' AND fulfillment = 'ship'")
            elif sf == "cancelled":
                clauses.append("order_status = 'CANCELLED'")

            q = (query or "").strip()
            if q:
                like = f"%{q}%"
                clauses.append("(order_code LIKE ? OR buyer_name LIKE ? OR buyer_phone LIKE ? OR buyer_email LIKE ?)")
                params.extend([like, like, like, like])

            sql = f"SELECT * FROM orders WHERE {' AND '.join(clauses)} ORDER BY id DESC LIMIT 200"
            rows = conn.execute(sql, params).fetchall()
            return [self._serialize_order(r, audience="btc", include_revenue=include_revenue) for r in rows]
        finally:
            conn.close()

    def list_audit_logs(self, limit: int = 80, include_revenue: bool = True) -> list[dict[str, Any]]:
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?",
                (max(1, min(200, int(limit))),),
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                try:
                    d["detail"] = json.loads(d.pop("detail_json") or "{}")
                except Exception:
                    d["detail"] = {}
                if not include_revenue and isinstance(d["detail"], dict):
                    for k in ("grandTotal", "regularSubtotal", "discountAmount", "paid_revenue", "lineTotal"):
                        d["detail"].pop(k, None)
                out.append(d)
            return out
        finally:
            conn.close()

    def confirm_payment_btc(self, order_code: str, payment_ref: str, actor: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if actor["role"] != "admin":
            return (403, {"ok": False, "code": "FORBIDDEN", "message": "Chỉ tài khoản Admin BTC mới có quyền xác nhận đã thu tiền."})
        code = (order_code or "").strip().upper()
        ref = (payment_ref or "").strip()[:120]
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE;")
            row = conn.execute("SELECT * FROM orders WHERE order_code = ?", (code,)).fetchone()
            if not row:
                conn.execute("ROLLBACK;")
                return (404, {"ok": False, "code": "ORDER_NOT_FOUND", "message": f"Không tìm thấy đơn {code}."})
            if row["order_status"] == "CANCELLED":
                conn.execute("ROLLBACK;")
                return (409, {"ok": False, "code": "ORDER_CANCELLED", "message": "Đơn đã bị hủy, không thể xác nhận thanh toán."})
            if row["payment_status"] == "PAID":
                conn.execute("ROLLBACK;")
                return (200, {"ok": True, "alreadyPaid": True, "order": self._serialize_order(row, audience="btc")})

            ts = now_iso()
            # Issue opaque nonce ONLY for booth orders
            qr_nonce = secrets.token_hex(6) if row["fulfillment"] == "booth" else None
            conn.execute(
                """
                UPDATE orders
                SET payment_status = 'PAID', paid_at = ?, paid_by = ?, payment_ref = ?,
                    qr_nonce = ?, updated_at = ?
                WHERE order_code = ? AND payment_status = 'PENDING_PAYMENT' AND order_status = 'ACTIVE'
                """,
                (ts, actor["username"], ref, qr_nonce, ts, code),
            )
            self._log(
                conn,
                "PAYMENT_CONFIRMED",
                code,
                actor["username"],
                actor["role"],
                "OK",
                {"paymentRef": ref, "qrIssued": bool(qr_nonce)},
            )
            conn.execute("COMMIT;")
        except Exception as exc:
            conn.execute("ROLLBACK;")
            return (500, {"ok": False, "code": "SERVER_ERROR", "message": str(exc)})
        finally:
            conn.close()

        # Automatically dispatch Check-in & Pickup QR email right after payment confirmation
        return self._dispatch_qr_email(code, actor, is_resend=False)

    def _dispatch_qr_email(self, order_code: str, actor: dict[str, Any], is_resend: bool = False) -> tuple[int, dict[str, Any]]:
        conn = self._connect()
        try:
            row = conn.execute("SELECT * FROM orders WHERE order_code = ?", (order_code,)).fetchone()
            if not row:
                return (404, {"ok": False, "code": "ORDER_NOT_FOUND", "message": f"Không tìm thấy đơn {order_code}."})
            if row["order_status"] == "CANCELLED":
                return (409, {"ok": False, "code": "ORDER_CANCELLED", "message": "Đơn đã bị hủy, không gửi email QR."})
            if row["payment_status"] != "PAID" or not row["qr_nonce"]:
                return (409, {"ok": False, "code": "UNPAID_ORDER", "message": "Chỉ gửi email QR cho đơn đã xác nhận thanh toán."})
            if row["fulfillment"] != "booth":
                return (409, {"ok": False, "code": "SHIPPING_ORDER", "message": "Đơn này không có mã QR check-in booth."})
            order_for_mail = self._serialize_order(row, audience="btc")
        finally:
            conn.close()

        email_status, preview_name, err_msg = self.email_dispatcher.send_qr_email(order_for_mail)
        ts = now_iso()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE;")
            conn.execute(
                """
                UPDATE orders
                SET email_status = ?, email_sent_at = ?, email_error = ?, email_preview_file = ?, updated_at = ?
                WHERE order_code = ?
                """,
                (email_status, ts if email_status.startswith("SENT") else None, err_msg, preview_name, ts, order_code),
            )
            ev_type = "QR_EMAIL_RESENT" if is_resend else "QR_EMAIL_SENT"
            if email_status == "FAILED":
                ev_type = "QR_EMAIL_FAILED"
            self._log(
                conn,
                ev_type,
                order_code,
                actor["username"],
                actor["role"],
                email_status,
                {"to": mask_email(order_for_mail["buyerEmail"]), "error": err_msg, "preview": preview_name},
            )
            conn.execute("COMMIT;")
            updated = conn.execute("SELECT * FROM orders WHERE order_code = ?", (order_code,)).fetchone()
            return (
                200,
                {
                    "ok": True,
                    "emailStatus": email_status,
                    "order": self._serialize_order(updated, audience="btc"),
                },
            )
        except Exception as exc:
            conn.execute("ROLLBACK;")
            return (500, {"ok": False, "code": "SERVER_ERROR", "message": str(exc)})
        finally:
            conn.close()

    def resend_qr_email_btc(self, order_code: str, actor: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if actor["role"] != "admin":
            return (403, {"ok": False, "code": "FORBIDDEN", "message": "Chỉ tài khoản Admin BTC mới có quyền gửi lại email QR."})
        return self._dispatch_qr_email((order_code or "").strip().upper(), actor, is_resend=True)

    def get_email_preview_btc(self, order_code: str) -> tuple[int, str]:
        code = (order_code or "").strip().upper()
        if not ORDER_CODE_RE.match(code):
            return (400, "Mã đơn không hợp lệ.")
        conn = self._connect()
        try:
            row = conn.execute("SELECT email_preview_file FROM orders WHERE order_code = ?", (code,)).fetchone()
        finally:
            conn.close()
        if not row or not row["email_preview_file"] or not self.email_dispatcher.outbox_dir:
            return (404, "Chưa có bản xem trước email QR trong outbox cục bộ.")
        outbox_root = self.email_dispatcher.outbox_dir.resolve()
        candidate = (outbox_root / Path(row["email_preview_file"]).name).resolve()
        if not str(candidate).startswith(str(outbox_root)) or not candidate.is_file():
            return (404, "Không tìm thấy tệp xem trước email QR.")
        return (200, candidate.read_text(encoding="utf-8"))

    def cancel_order_btc(self, order_code: str, reason: str, actor: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if actor["role"] != "admin":
            return (403, {"ok": False, "code": "FORBIDDEN", "message": "Chỉ tài khoản Admin BTC mới có quyền hủy đơn."})
        code = (order_code or "").strip().upper()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE;")
            row = conn.execute("SELECT * FROM orders WHERE order_code = ?", (code,)).fetchone()
            if not row:
                conn.execute("ROLLBACK;")
                return (404, {"ok": False, "code": "ORDER_NOT_FOUND", "message": f"Không tìm thấy đơn {code}."})
            if row["checkin_status"] == "CHECKED_IN":
                conn.execute("ROLLBACK;")
                return (409, {"ok": False, "code": "ALREADY_CHECKED_IN", "message": "Đơn đã giao tại booth, không thể hủy."})
            ts = now_iso()
            conn.execute(
                "UPDATE orders SET order_status = 'CANCELLED', qr_nonce = NULL, updated_at = ? WHERE order_code = ?",
                (ts, code),
            )
            self._log(conn, "ORDER_CANCELLED", code, actor["username"], actor["role"], "OK", {"reason": (reason or "")[:200]})
            conn.execute("COMMIT;")
            updated = conn.execute("SELECT * FROM orders WHERE order_code = ?", (code,)).fetchone()
            return (200, {"ok": True, "order": self._serialize_order(updated, audience="btc")})
        except Exception as exc:
            conn.execute("ROLLBACK;")
            return (500, {"ok": False, "code": "SERVER_ERROR", "message": str(exc)})
        finally:
            conn.close()

    def _evaluate_checkin_row(self, row: sqlite3.Row | None, qr_nonce_supplied: str | None) -> tuple[str, str]:
        if not row:
            return ("ORDER_NOT_FOUND", "Không tìm thấy mã đơn trong hệ thống.")
        if row["order_status"] == "CANCELLED":
            return ("ORDER_CANCELLED", "Đơn hàng này đã bị HỦY, không được phép giao hàng.")
        if row["fulfillment"] != "booth":
            return ("SHIPPING_ORDER", "Đơn này chọn GIAO HÀNG TOÀN QUỐC (ship), không nhận tại booth sự kiện!")
        if row["payment_status"] != "PAID":
            return ("UNPAID_ORDER", "Đơn CHƯA XÁC NHẬN THANH TOÁN. Không đủ điều kiện giao hàng tại booth!")
        if qr_nonce_supplied is not None:
            if not row["qr_nonce"] or not hmac.compare_digest(str(row["qr_nonce"]), str(qr_nonce_supplied)):
                return ("TAMPERED_QR", "Mã QR không khớp với mã đã cấp cho đơn hàng này (nghi ngờ giả mạo hoặc đã thu hồi).")
        if row["checkin_status"] == "CHECKED_IN":
            return (
                "ALREADY_CHECKED_IN",
                f"Đơn ĐÃ GIAO HÀNG lúc {row['checked_in_at']} bởi {row['checked_in_by']}. Tuyệt đối không giao trùng!",
            )
        return ("ELIGIBLE", "Đơn hợp lệ, đã thanh toán và đủ điều kiện giao hàng tại booth.")

    def verify_checkin_btc(self, body: dict[str, Any], actor: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        qr_raw = str(body.get("qrPayload") or "").strip()
        manual_code = str(body.get("orderCode") or "").strip().upper()

        # Auto-detect if staff pasted a full QR token into manual input
        if not qr_raw and (manual_code.startswith("RSLQ1.") or manual_code.startswith("000201")):
            qr_raw = manual_code
            manual_code = ""

        qr_nonce: str | None = None
        lookup_code: str | None = None
        method = "manual"

        if qr_raw:
            method = "qr"
            qstatus, qcode, qnonce = self.parse_and_verify_qr(qr_raw)
            if qstatus == "PAYMENT_QR_MISTAKEN":
                return (
                    422,
                    {
                        "ok": False,
                        "status": "PAYMENT_QR_MISTAKEN",
                        "message": "Quét nhầm mã QR THANH TOÁN (VietQR)! Vui lòng yêu cầu khách mở đúng mã QR NHẬN HÀNG BOOTH.",
                    },
                )
            if qstatus == "TAMPERED":
                return (
                    422,
                    {
                        "ok": False,
                        "status": "TAMPERED_QR",
                        "message": "Chữ ký mã QR KHÔNG HỢP LỆ (mã bị sửa đổi hoặc giả mạo).",
                    },
                )
            if qstatus != "OK":
                return (
                    422,
                    {
                        "ok": False,
                        "status": "INVALID_QR",
                        "message": "Mã QR không đúng định dạng QR nhận hàng RESOL 2027.",
                    },
                )
            lookup_code = qcode
            qr_nonce = qnonce
        elif manual_code:
            if not ORDER_CODE_RE.match(manual_code):
                return (
                    400,
                    {
                        "ok": False,
                        "status": "INVALID_CODE",
                        "message": "Mã đơn không đúng định dạng RSL27-M-XXXXXX.",
                    },
                )
            lookup_code = manual_code
        else:
            return (400, {"ok": False, "status": "EMPTY_INPUT", "message": "Vui lòng quét QR hoặc nhập mã đơn."})

        conn = self._connect()
        try:
            row = conn.execute("SELECT * FROM orders WHERE order_code = ?", (lookup_code,)).fetchone()
            status, msg = self._evaluate_checkin_row(row, qr_nonce)
            self._log(
                conn,
                "CHECKIN_VERIFY",
                lookup_code or "",
                actor["username"],
                actor["role"],
                status,
                {"method": method},
            )
            return (
                200,
                {
                    "ok": status == "ELIGIBLE",
                    "status": status,
                    "message": msg,
                    "method": method,
                    "order": self._serialize_order(row, audience="btc", include_revenue=can_view_revenue(actor)) if row else None,
                },
            )
        finally:
            conn.close()

    def confirm_checkin_btc(self, body: dict[str, Any], actor: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        qr_raw = str(body.get("qrPayload") or "").strip()
        manual_code = str(body.get("orderCode") or "").strip().upper()
        note = str(body.get("note") or "").strip()[:200]

        if not qr_raw and (manual_code.startswith("RSLQ1.") or manual_code.startswith("000201")):
            qr_raw = manual_code
            manual_code = ""

        qr_nonce: str | None = None
        lookup_code: str | None = None
        method = "manual"

        if qr_raw:
            method = "qr"
            qstatus, qcode, qnonce = self.parse_and_verify_qr(qr_raw)
            if qstatus == "PAYMENT_QR_MISTAKEN":
                return (422, {"ok": False, "status": "PAYMENT_QR_MISTAKEN", "message": "Quét nhầm mã QR THANH TOÁN (VietQR), không thể xác nhận giao hàng."})
            if qstatus == "TAMPERED":
                return (422, {"ok": False, "status": "TAMPERED_QR", "message": "Chữ ký mã QR không hợp lệ."})
            if qstatus != "OK":
                return (422, {"ok": False, "status": "INVALID_QR", "message": "Mã QR không đúng định dạng RESOL 2027."})
            lookup_code = qcode
            qr_nonce = qnonce
        elif manual_code:
            if not ORDER_CODE_RE.match(manual_code):
                return (400, {"ok": False, "status": "INVALID_CODE", "message": "Mã đơn không đúng định dạng RSL27-M-XXXXXX."})
            lookup_code = manual_code
        else:
            return (400, {"ok": False, "status": "EMPTY_INPUT", "message": "Thiếu mã đơn hoặc mã QR để xác nhận giao hàng."})

        conn = self._connect()
        try:
            # Atomic write lock prevents concurrent double-handover across simultaneous scans
            conn.execute("BEGIN IMMEDIATE;")
            row = conn.execute("SELECT * FROM orders WHERE order_code = ?", (lookup_code,)).fetchone()
            status, msg = self._evaluate_checkin_row(row, qr_nonce)
            if status != "ELIGIBLE":
                self._log(
                    conn,
                    "CHECKIN_BLOCKED",
                    lookup_code or "",
                    actor["username"],
                    actor["role"],
                    status,
                    {"method": method, "reason": msg},
                )
                conn.execute("COMMIT;")
                http_code = 409 if status in ("ALREADY_CHECKED_IN", "UNPAID_ORDER", "SHIPPING_ORDER", "ORDER_CANCELLED") else 422
                if status == "ORDER_NOT_FOUND":
                    http_code = 404
                return (
                    http_code,
                    {
                        "ok": False,
                        "status": status,
                        "message": msg,
                        "order": self._serialize_order(row, audience="btc", include_revenue=can_view_revenue(actor)) if row else None,
                    },
                )

            ts = now_iso()
            cur = conn.execute(
                """
                UPDATE orders
                SET checkin_status = 'CHECKED_IN',
                    checked_in_at = ?,
                    checked_in_by = ?,
                    checkin_method = ?,
                    checkin_note = ?,
                    updated_at = ?
                WHERE order_code = ?
                  AND order_status = 'ACTIVE'
                  AND payment_status = 'PAID'
                  AND fulfillment = 'booth'
                  AND checkin_status = 'NOT_CHECKED_IN'
                """,
                (ts, actor["username"], method, note, ts, lookup_code),
            )
            if cur.rowcount != 1:
                conn.execute("ROLLBACK;")
                fresh = conn.execute("SELECT * FROM orders WHERE order_code = ?", (lookup_code,)).fetchone()
                return (
                    409,
                    {
                        "ok": False,
                        "status": "ALREADY_CHECKED_IN",
                        "message": "Đơn vừa được xử lý bởi thiết bị khác.",
                        "order": self._serialize_order(fresh, audience="btc", include_revenue=can_view_revenue(actor)) if fresh else None,
                    },
                )

            self._log(
                conn,
                "CHECKIN_CONFIRMED",
                lookup_code,
                actor["username"],
                actor["role"],
                "CHECKED_IN",
                {"method": method, "note": note},
            )
            conn.execute("COMMIT;")
            updated = conn.execute("SELECT * FROM orders WHERE order_code = ?", (lookup_code,)).fetchone()
            return (
                200,
                {
                    "ok": True,
                    "status": "CHECKED_IN",
                    "message": f"Đã xác nhận giao hàng cho đơn {lookup_code} thành công!",
                    "order": self._serialize_order(updated, audience="btc", include_revenue=can_view_revenue(actor)),
                },
            )
        except Exception as exc:
            conn.execute("ROLLBACK;")
            return (500, {"ok": False, "status": "SERVER_ERROR", "message": str(exc)})
        finally:
            conn.close()

    def _serialize_order(self, row: sqlite3.Row, audience: str = "buyer", include_revenue: bool = True) -> dict[str, Any]:
        show_money = (audience != "btc") or include_revenue
        raw_items = json.loads(row["items_json"])
        items = raw_items if show_money else [
            {k: it[k] for k in ("id", "code", "name", "size", "qty") if k in it}
            for it in raw_items
        ]
        can_issue_qr = (
            row["order_status"] == "ACTIVE"
            and row["payment_status"] == "PAID"
            and row["fulfillment"] == "booth"
            and bool(row["qr_nonce"])
        )
        pickup_qr = self.build_pickup_qr(row["order_code"], row["qr_nonce"]) if can_issue_qr else None

        data: dict[str, Any] = {
            "orderCode": row["order_code"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "pricingTier": row["pricing_tier"],
            "fulfillment": row["fulfillment"],
            "fulfillmentLabel": (
                "Nhận trực tiếp tại Booth & Check-in Đêm nhạc 16/01/2027"
                if row["fulfillment"] == "booth"
                else "Đơn ship cũ (không áp dụng check-in booth)"
            ),
            "items": items,
            "totalQty": row["total_qty"],
            "orderStatus": row["order_status"],
            "paymentStatus": row["payment_status"],
            "paidAt": row["paid_at"],
            "checkinStatus": row["checkin_status"],
            "checkedInAt": row["checked_in_at"],
            "checkedInBy": row["checked_in_by"],
            "pickupQrPayload": pickup_qr,
            "pickupQrEligible": can_issue_qr,
            "emailStatus": row["email_status"] if "email_status" in row.keys() else "NOT_SENT",
            "emailSentAt": row["email_sent_at"] if "email_sent_at" in row.keys() else None,
            "emailError": row["email_error"] if "email_error" in row.keys() else "",
            "emailPreviewAvailable": bool(
                show_money
                and ("email_preview_file" in row.keys() and row["email_preview_file"])
                and self.email_dispatcher.outbox_dir
            ),
        }
        if show_money:
            data["regularSubtotal"] = row["regular_subtotal"]
            data["discountAmount"] = row["discount_amount"]
            data["shippingFee"] = row["shipping_fee"]
            data["grandTotal"] = row["grand_total"]
            data["transferSyntax"] = row["transfer_syntax"]
            data["bankInfo"] = self.bank_info

        if audience == "btc":
            data["buyerName"] = row["buyer_name"]
            data["buyerPhone"] = row["buyer_phone"]
            data["buyerEmail"] = row["buyer_email"]
            data["shippingAddress"] = row["shipping_address"]
            data["note"] = row["note"]
            data["paidBy"] = row["paid_by"]
            if show_money:
                data["paymentRef"] = row["payment_ref"]
            data["checkinMethod"] = row["checkin_method"]
            data["checkinNote"] = row["checkin_note"]
        else:
            data["buyerName"] = row["buyer_name"]
            data["buyerPhoneMasked"] = mask_phone(row["buyer_phone"])
            data["buyerEmailMasked"] = mask_email(row["buyer_email"])
            data["shippingAddress"] = row["shipping_address"]
            data["note"] = row["note"]
        return data


def make_handler(backend: MerchBackend, static_root: Path):
    static_root_resolved = static_root.resolve()

    class RequestHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            if os.environ.get("RESOL_QUIET_LOG") == "1":
                return
            sys.stderr.write(f"[RESOL-MERCH] {self.address_string()} - {fmt % args}\n")

        def _cors_headers(self) -> None:
            origin = self.headers.get("Origin") or ""
            # Allow localhost/127.0.0.1 and file:// (Origin: null) for local testing only
            if origin in ("null", "") or re.fullmatch(r"http://(?:127\.0\.0\.1|localhost)(?::[0-9]+)?", origin):
                self.send_header("Access-Control-Allow-Origin", origin if origin else "*")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict[str, Any] | None:
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                return None
            if length < 0 or length > 256 * 1024:
                return None
            raw = self.rfile.read(length) if length else b"{}"
            try:
                data = json.loads(raw.decode("utf-8"))
                return data if isinstance(data, dict) else None
            except Exception:
                return None

        def _require_btc(self) -> dict[str, Any] | None:
            actor = backend.verify_session(self.headers.get("Authorization"))
            if not actor:
                self._send_json(401, {"ok": False, "code": "UNAUTHORIZED", "message": "Phiên đăng nhập BTC hết hạn hoặc chưa đăng nhập."})
                return None
            return actor

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self._cors_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/api/health":
                return self._send_json(
                    200,
                    {
                        "ok": True,
                        "service": "resol-2027-merch-checkin",
                        "serverTime": now_iso(),
                        "preorderActive": backend.is_preorder_active(),
                        "preorderEnd": PREORDER_END_ISO,
                    },
                )

            if path == "/api/catalog":
                return self._send_json(
                    200,
                    {
                        "ok": True,
                        "preorderActive": backend.is_preorder_active(),
                        "preorderEnd": PREORDER_END_ISO,
                        "products": list(MERCH_CATALOG.values()),
                    },
                )

            if path == "/api/btc/me":
                actor = self._require_btc()
                if not actor:
                    return
                return self._send_json(200, {"ok": True, "user": actor, "stats": backend.get_dashboard_stats(include_revenue=can_view_revenue(actor))})

            if path == "/api/btc/orders":
                actor = self._require_btc()
                if not actor:
                    return
                qs = parse_qs(parsed.query)
                status_filter = (qs.get("status") or ["all"])[0]
                q = (qs.get("q") or [""])[0]
                show_rev = can_view_revenue(actor)
                return self._send_json(
                    200,
                    {
                        "ok": True,
                        "stats": backend.get_dashboard_stats(include_revenue=show_rev),
                        "orders": backend.list_orders_btc(status_filter, q, include_revenue=show_rev),
                    },
                )

            if path == "/api/btc/logs":
                actor = self._require_btc()
                if not actor:
                    return
                qs = parse_qs(parsed.query)
                limit = int((qs.get("limit") or ["80"])[0])
                return self._send_json(200, {"ok": True, "logs": backend.list_audit_logs(limit, include_revenue=can_view_revenue(actor))})

            m_preview = re.match(r"^/api/btc/orders/([A-Z0-9-]+)/email-preview$", path)
            if m_preview:
                actor = self._require_btc()
                if not actor:
                    return
                if not can_view_revenue(actor):
                    return self._send_json(403, {"ok": False, "code": "FORBIDDEN", "message": "Tài khoản Thành viên không có quyền xem thông tin số tiền trong email."})
                code, html_body = backend.get_email_preview_btc(m_preview.group(1))
                raw = html_body.encode("utf-8")
                self.send_response(code)
                self._cors_headers()
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return

            if path.startswith("/api/"):
                return self._send_json(404, {"ok": False, "code": "NOT_FOUND", "message": "Endpoint không tồn tại."})

            # Only the client and its assets are public. Keep data and configuration private.
            rel = unquote(path.lstrip("/")) or "index.html"
            public_pages = {"index.html", "thiep.html", "btc-checkin.html", "config.js"}
            if ("\\" in rel or ":" in rel or "\x00" in rel or "/." in rel or
                    (rel not in public_pages and not rel.startswith("assets/"))):
                self.send_error(403, "Forbidden")
                return
            target = (static_root_resolved / rel).resolve()
            if not target.is_relative_to(static_root_resolved) or not target.is_file():
                self.send_error(404, "Not Found")
                return
            ctype, _ = mimetypes.guess_type(str(target))
            if target.suffix.lower() == ".webp":
                ctype = "image/webp"
            elif target.suffix.lower() == ".woff2":
                ctype = "font/woff2"
            data = target.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            body = self._read_json()
            if body is None:
                return self._send_json(400, {"ok": False, "code": "BAD_JSON", "message": "JSON không hợp lệ."})

            if path == "/api/orders":
                code, resp = backend.create_order(body)
                return self._send_json(code, resp)

            if path == "/api/orders/lookup":
                code, resp = backend.lookup_order_buyer(body.get("orderCode", ""), body.get("phone", ""))
                return self._send_json(code, resp)

            if path == "/api/btc/login":
                res = backend.authenticate_btc(body.get("username", ""), body.get("pin", ""))
                if not res:
                    return self._send_json(401, {"ok": False, "code": "INVALID_CREDENTIALS", "message": "Sai tài khoản hoặc mã PIN BTC."})
                return self._send_json(200, {"ok": True, **res})

            if path == "/api/btc/checkin/verify":
                actor = self._require_btc()
                if not actor:
                    return
                code, resp = backend.verify_checkin_btc(body, actor)
                return self._send_json(code, resp)

            if path == "/api/btc/checkin/confirm":
                actor = self._require_btc()
                if not actor:
                    return
                code, resp = backend.confirm_checkin_btc(body, actor)
                return self._send_json(code, resp)

            m_pay = re.match(r"^/api/btc/orders/([A-Z0-9-]+)/confirm-payment$", path)
            if m_pay:
                actor = self._require_btc()
                if not actor:
                    return
                code, resp = backend.confirm_payment_btc(m_pay.group(1), body.get("paymentRef", ""), actor)
                return self._send_json(code, resp)

            m_resend = re.match(r"^/api/btc/orders/([A-Z0-9-]+)/resend-email$", path)
            if m_resend:
                actor = self._require_btc()
                if not actor:
                    return
                code, resp = backend.resend_qr_email_btc(m_resend.group(1), actor)
                return self._send_json(code, resp)

            m_cancel = re.match(r"^/api/btc/orders/([A-Z0-9-]+)/cancel$", path)
            if m_cancel:
                actor = self._require_btc()
                if not actor:
                    return
                code, resp = backend.cancel_order_btc(m_cancel.group(1), body.get("reason", ""), actor)
                return self._send_json(code, resp)

            return self._send_json(404, {"ok": False, "code": "NOT_FOUND", "message": "Endpoint không tồn tại."})

    return RequestHandler


def load_or_create_local_secrets(data_dir: Path) -> dict[str, Any]:
    """Load secrets from env or generate a local-only secrets file inside server/data/ (never committed)."""
    data_dir.mkdir(parents=True, exist_ok=True)
    secret_file = data_dir / ".local_secrets.json"
    saved: dict[str, Any] = {}
    if secret_file.is_file():
        try:
            saved = json.loads(secret_file.read_text(encoding="utf-8"))
        except Exception:
            saved = {}

    qr_secret = os.environ.get("RESOL_QR_SECRET") or saved.get("qr_secret") or secrets.token_hex(32)
    session_secret = os.environ.get("RESOL_SESSION_SECRET") or saved.get("session_secret") or secrets.token_hex(32)

    raw_users = os.environ.get("RESOL_BTC_USERS", "").strip()
    btc_users: dict[str, dict[str, str]] = {}
    generated_notice: list[str] = []

    if raw_users:
        for entry in raw_users.split(","):
            parts = [p.strip() for p in entry.split(":")]
            if len(parts) == 3 and parts[2] in ("admin", "btc", "checkin_staff"):
                salt = secrets.token_hex(16)
                btc_users[parts[0]] = {"salt": salt, "pin_hash": hash_pin(parts[1], salt), "role": parts[2]}
    elif saved.get("btc_users"):
        btc_users = saved["btc_users"]
    else:
        # Generate random one-time local dev credentials on first run (never hardcoded in source!)
        admin_pin = "ADM-" + secrets.token_hex(3).upper()
        staff_pin = "BTH-" + secrets.token_hex(3).upper()
        for uname, pin, role in [("btc_admin", admin_pin, "admin"), ("booth_01", staff_pin, "checkin_staff")]:
            salt = secrets.token_hex(16)
            btc_users[uname] = {"salt": salt, "pin_hash": hash_pin(pin, salt), "role": role}
            generated_notice.append(f"  - {uname} ({role}) | PIN: {pin}")
        saved["qr_secret"] = qr_secret
        saved["session_secret"] = session_secret
        saved["btc_users"] = btc_users
        secret_file.write_text(json.dumps(saved, indent=2), encoding="utf-8")

    return {
        "qr_secret": qr_secret,
        "session_secret": session_secret,
        "btc_users": btc_users,
        "generated_notice": generated_notice,
    }


def main() -> None:
    server_dir = Path(__file__).resolve().parent
    static_root = server_dir.parent
    load_dotenv(server_dir / ".env")

    host = os.environ.get("RESOL_HOST", "127.0.0.1")
    port = int(os.environ.get("RESOL_PORT", "8787"))
    data_dir = server_dir / "data"
    db_path = Path(os.environ.get("RESOL_DB_PATH") or (data_dir / "merch_orders.db"))

    sec = load_or_create_local_secrets(data_dir)
    bank_info = {
        "bankName": os.environ.get("RESOL_BANK_NAME", ""),
        "accountNumber": os.environ.get("RESOL_BANK_ACCOUNT", ""),
        "accountOwner": os.environ.get("RESOL_BANK_OWNER", ""),
    }

    email_mode = os.environ.get("RESOL_EMAIL_MODE", "outbox").strip().lower()
    outbox_dir = Path(os.environ.get("RESOL_OUTBOX_DIR") or (data_dir / "outbox"))
    smtp_cfg = {
        "host": os.environ.get("RESOL_SMTP_HOST", ""),
        "port": os.environ.get("RESOL_SMTP_PORT", "465"),
        "user": os.environ.get("RESOL_SMTP_USER", ""),
        "password": os.environ.get("RESOL_SMTP_PASS", ""),
        "from_addr": os.environ.get("RESOL_SMTP_FROM", ""),
    }
    email_dispatcher = EmailDispatcher(mode=email_mode, outbox_dir=outbox_dir, smtp_cfg=smtp_cfg)

    backend = MerchBackend(
        db_path=db_path,
        qr_secret=sec["qr_secret"],
        session_secret=sec["session_secret"],
        btc_users=sec["btc_users"],
        bank_info=bank_info if any(bank_info.values()) else None,
        email_dispatcher=email_dispatcher,
    )
    handler_cls = make_handler(backend, static_root)
    httpd = ThreadingHTTPServer((host, port), handler_cls)

    print(f"=== RESOL 2027 Merch & Booth Check-in Local Server ===")
    print(f"Trang khách đặt hàng : http://{host}:{port}/index.html#merch-section")
    print(f"Web BTC quét QR      : http://{host}:{port}/btc-checkin.html")
    print(f"SQLite DB            : {db_path}")
    print(f"Email QR mode        : {email_mode}" + (f" (outbox: {outbox_dir})" if email_mode != "smtp" else ""))
    if sec["generated_notice"]:
        print("Tài khoản BTC sinh tự động cho phiên chạy thử đầu tiên (lưu hash tại server/data/.local_secrets.json):")
        for line in sec["generated_notice"]:
            print(line)
    print("Nhấn Ctrl+C để dừng máy chủ.")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nĐã dừng máy chủ.")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
