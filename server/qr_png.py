"""
Pure-Python ISO/IEC 18004 QR Code Generator (Byte mode, ECC Level M, Versions 1..10)
and PNG encoder using only the Python standard library (struct, zlib).
Zero external dependencies and zero network calls.
"""

from __future__ import annotations

import struct
import zlib

# [totalCodewords, ecPerBlock, numBlocksG1, dataPerBlockG1, numBlocksG2, dataPerBlockG2]
_VER_M: dict[int, tuple[int, int, int, int, int, int]] = {
    1:  (26,  10, 1, 16, 0, 0),
    2:  (44,  16, 1, 28, 0, 0),
    3:  (70,  26, 1, 44, 0, 0),
    4:  (100, 18, 2, 32, 0, 0),
    5:  (134, 24, 2, 43, 0, 0),
    6:  (172, 16, 4, 27, 0, 0),
    7:  (196, 18, 4, 31, 0, 0),
    8:  (242, 22, 2, 38, 2, 39),
    9:  (292, 22, 3, 36, 2, 37),
    10: (346, 26, 4, 43, 1, 44),
}

_ALIGN_POS: dict[int, list[int]] = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
}

_GF_EXP = [0] * 512
_GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    _GF_EXP[_i] = _x
    _GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator(degree: int) -> list[int]:
    poly = [1]
    for i in range(degree):
        nxt = [0] * (len(poly) + 1)
        factor = _GF_EXP[i]
        for j, coef in enumerate(poly):
            nxt[j] ^= coef
            nxt[j + 1] ^= _gf_mul(coef, factor)
        poly = nxt
    return poly


def _rs_remainder(data: list[int], ec_len: int) -> list[int]:
    gen = _rs_generator(ec_len)
    res = [0] * ec_len
    for byte in data:
        factor = byte ^ res.pop(0)
        res.append(0)
        if factor != 0:
            for j in range(ec_len):
                res[j] ^= _gf_mul(gen[j + 1], factor)
    return res


def _pick_version(byte_len: int) -> int:
    for v in range(1, 11):
        _, _, g1c, g1l, g2c, g2l = _VER_M[v]
        data_cap = g1c * g1l + g2c * g2l
        cc_bits = 8 if v <= 9 else 16
        needed_bytes = (4 + cc_bits + byte_len * 8 + 7) // 8
        if needed_bytes <= data_cap:
            return v
    raise ValueError("QR payload exceeds version 10 capacity")


def _build_codewords(raw: bytes, version: int) -> list[int]:
    _, ec_len, g1c, g1l, g2c, g2l = _VER_M[version]
    data_cap = g1c * g1l + g2c * g2l
    bits: list[int] = []

    def push_bits(val: int, length: int) -> None:
        for i in range(length - 1, -1, -1):
            bits.append((val >> i) & 1)

    push_bits(0x4, 4)  # Byte mode
    push_bits(len(raw), 8 if version <= 9 else 16)
    for b in raw:
        push_bits(b, 8)
    max_bits = data_cap * 8
    term = min(4, max_bits - len(bits))
    push_bits(0, term)
    while len(bits) % 8 != 0:
        bits.append(0)

    data_bytes = []
    for i in range(0, len(bits), 8):
        v = 0
        for k in range(8):
            v = (v << 1) | bits[i + k]
        data_bytes.append(v)

    pad_toggle = 0
    while len(data_bytes) < data_cap:
        data_bytes.append(0x11 if pad_toggle else 0xEC)
        pad_toggle ^= 1

    blocks: list[list[int]] = []
    ec_blocks: list[list[int]] = []
    offset = 0
    for _ in range(g1c):
        blk = data_bytes[offset:offset + g1l]
        offset += g1l
        blocks.append(blk)
        ec_blocks.append(_rs_remainder(blk, ec_len))
    for _ in range(g2c):
        blk = data_bytes[offset:offset + g2l]
        offset += g2l
        blocks.append(blk)
        ec_blocks.append(_rs_remainder(blk, ec_len))

    out: list[int] = []
    max_len = max(g1l, g2l)
    for idx in range(max_len):
        for blk in blocks:
            if idx < len(blk):
                out.append(blk[idx])
    for idx in range(ec_len):
        for ec in ec_blocks:
            out.append(ec[idx])
    return out


def _make_function_grid(version: int) -> tuple[int, list[list[bool]], list[list[bool]]]:
    size = version * 4 + 17
    modules = [[False] * size for _ in range(size)]
    is_func = [[False] * size for _ in range(size)]

    def set_func(r: int, c: int, val: bool) -> None:
        if 0 <= r < size and 0 <= c < size:
            modules[r][c] = val
            is_func[r][c] = True

    def draw_finder(top: int, left: int) -> None:
        for dy in range(-1, 8):
            for dx in range(-1, 8):
                r, c = top + dy, left + dx
                if 0 <= r < size and 0 <= c < size:
                    dist = max(abs(dy - 3), abs(dx - 3))
                    set_func(r, c, dist not in (2, 4))

    draw_finder(0, 0)
    draw_finder(0, size - 7)
    draw_finder(size - 7, 0)

    for i in range(8, size - 8):
        set_func(6, i, i % 2 == 0)
        set_func(i, 6, i % 2 == 0)

    pos = _ALIGN_POS[version]
    for ai, ar in enumerate(pos):
        for aj, ac in enumerate(pos):
            if (ai == 0 and aj == 0) or (ai == 0 and aj == len(pos) - 1) or (ai == len(pos) - 1 and aj == 0):
                continue
            for dy in range(-2, 3):
                for dx in range(-2, 3):
                    set_func(ar + dy, ac + dx, max(abs(dy), abs(dx)) != 1)

    for f in range(9):
        if f != 6:
            set_func(8, f, False)
            set_func(f, 8, False)
    for f2 in range(8):
        set_func(8, size - 1 - f2, False)
        set_func(size - 1 - f2, 8, False)
    set_func(size - 8, 8, True)

    if version >= 7:
        rem = version
        for _ in range(12):
            rem = (rem << 1) ^ ((rem >> 11) * 0x1F25)
        vbits = (version << 12) | rem
        for vi in range(18):
            bit = bool((vbits >> vi) & 1)
            a = size - 11 + (vi % 3)
            b = vi // 3
            set_func(a, b, bit)
            set_func(b, a, bit)

    return size, modules, is_func


def _draw_format_bits(modules: list[list[bool]], size: int, mask_id: int) -> None:
    data = mask_id  # ECC Level M = 00
    rem = data
    for _ in range(10):
        rem = (rem << 1) ^ ((rem >> 9) * 0x537)
    bits = ((data << 10) | rem) ^ 0x5412

    for j in range(6):
        modules[8][j] = bool((bits >> (14 - j)) & 1)
    modules[8][7] = bool((bits >> 8) & 1)
    modules[8][8] = bool((bits >> 7) & 1)
    modules[7][8] = bool((bits >> 6) & 1)
    for k in range(9, 15):
        modules[14 - k][8] = bool((bits >> (14 - k)) & 1)

    for m in range(8):
        modules[8][size - 1 - m] = bool((bits >> m) & 1)
    for n in range(8, 15):
        modules[size - 15 + n][8] = bool((bits >> n) & 1)
    modules[size - 8][8] = True


def _mask_bit(mask_id: int, r: int, c: int) -> bool:
    if mask_id == 0:
        return (r + c) % 2 == 0
    if mask_id == 1:
        return r % 2 == 0
    if mask_id == 2:
        return c % 3 == 0
    if mask_id == 3:
        return (r + c) % 3 == 0
    if mask_id == 4:
        return ((r // 2) + (c // 3)) % 2 == 0
    if mask_id == 5:
        return ((r * c) % 2) + ((r * c) % 3) == 0
    if mask_id == 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 == 0
    return (((r + c) % 2) + ((r * c) % 3)) % 2 == 0


def _penalty_score(modules: list[list[bool]], size: int) -> int:
    score = 0
    for r in range(size):
        run = 1
        for c in range(1, size):
            if modules[r][c] == modules[r][c - 1]:
                run += 1
                if run == 5:
                    score += 3
                elif run > 5:
                    score += 1
            else:
                run = 1
    for c in range(size):
        run = 1
        for r in range(1, size):
            if modules[r][c] == modules[r - 1][c]:
                run += 1
                if run == 5:
                    score += 3
                elif run > 5:
                    score += 1
            else:
                run = 1
    for y in range(size - 1):
        for x in range(size - 1):
            v = modules[y][x]
            if v == modules[y][x + 1] == modules[y + 1][x] == modules[y + 1][x + 1]:
                score += 3
    return score


def make_qr_matrix(text: str) -> list[list[bool]]:
    raw = str(text).encode("utf-8")
    version = _pick_version(len(raw))
    codewords = _build_codewords(raw, version)
    size, modules, is_func = _make_function_grid(version)

    bit_idx = 0
    total_bits = len(codewords) * 8
    right = size - 1
    while right >= 1:
        if right == 6:
            right = 5
        for vert in range(size):
            for j in range(2):
                x = right - j
                upward = ((right + 1) & 2) == 0
                y = (size - 1 - vert) if upward else vert
                if not is_func[y][x] and bit_idx < total_bits:
                    modules[y][x] = bool((codewords[bit_idx >> 3] >> (7 - (bit_idx & 7))) & 1)
                    bit_idx += 1
        right -= 2

    best_modules: list[list[bool]] | None = None
    best_score = 10**12
    for mask_id in range(8):
        cand = [row[:] for row in modules]
        for r in range(size):
            for c in range(size):
                if not is_func[r][c] and _mask_bit(mask_id, r, c):
                    cand[r][c] = not cand[r][c]
        _draw_format_bits(cand, size, mask_id)
        sc = _penalty_score(cand, size)
        if sc < best_score:
            best_score = sc
            best_modules = cand
    assert best_modules is not None
    return best_modules


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def render_qr_png_bytes(
    text: str,
    scale: int = 8,
    quiet: int = 4,
    fg_rgb: tuple[int, int, int] = (19, 14, 18),
    bg_rgb: tuple[int, int, int] = (255, 255, 255),
) -> bytes:
    """Render QR matrix into a valid 8-bit RGB PNG (universally supported by email clients)."""
    mat = make_qr_matrix(text)
    n = len(mat)
    dim = (n + quiet * 2) * scale
    fg_px = bytes(fg_rgb)
    bg_px = bytes(bg_rgb)

    white_row = b"\x00" + bg_px * dim
    raw_rows: list[bytes] = []

    for _ in range(quiet * scale):
        raw_rows.append(white_row)
    for row in mat:
        line_parts = [bg_px * (quiet * scale)]
        for cell in row:
            line_parts.append((fg_px if cell else bg_px) * scale)
        line_parts.append(bg_px * (quiet * scale))
        scanline = b"\x00" + b"".join(line_parts)
        for _ in range(scale):
            raw_rows.append(scanline)
    for _ in range(quiet * scale):
        raw_rows.append(white_row)

    compressed = zlib.compress(b"".join(raw_rows), level=9)
    ihdr = struct.pack(">IIBBBBB", dim, dim, 8, 2, 0, 0, 0)  # 8-bit truecolor RGB
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )
