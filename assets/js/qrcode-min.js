/**
 * Offline ISO/IEC 18004 QR Code Generator (Byte mode, ECC Level M, Versions 1..10).
 * Zero external requests — Pickup QR tokens never leave the user's device.
 * Public API: window.ResolQR.renderSvg(text, sizePx) -> SVG string
 *             window.ResolQR.makeMatrix(text) -> boolean[][]
 */
(function (global) {
  "use strict";

  // Version 1..10 Level M parameters: [totalCodewords, ecPerBlock, numBlocksGroup1, dataPerBlockG1, numBlocksG2, dataPerBlockG2]
  var VER_M = {
    1:  [26,  10, 1, 16, 0, 0],
    2:  [44,  16, 1, 28, 0, 0],
    3:  [70,  26, 1, 44, 0, 0],
    4:  [100, 18, 2, 32, 0, 0],
    5:  [134, 24, 2, 43, 0, 0],
    6:  [172, 16, 4, 27, 0, 0],
    7:  [196, 18, 4, 31, 0, 0],
    8:  [242, 22, 2, 38, 2, 39],
    9:  [292, 22, 3, 36, 2, 37],
    10: [346, 26, 4, 43, 1, 44]
  };

  var ALIGN_POS = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50]
  };

  // GF(256) with primitive polynomial 0x11d
  var GF_EXP = new Uint8Array(512);
  var GF_LOG = new Uint8Array(256);
  (function initGF() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) GF_EXP[j] = GF_EXP[j - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGenerator(degree) {
    var poly = [1];
    for (var i = 0; i < degree; i++) {
      var next = new Array(poly.length + 1).fill(0);
      var factor = GF_EXP[i];
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsRemainder(data, ecLen) {
    var gen = rsGenerator(ecLen);
    var res = new Array(ecLen).fill(0);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ res.shift();
      res.push(0);
      if (factor !== 0) {
        for (var j = 0; j < ecLen; j++) {
          res[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return res;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") return Array.from(new TextEncoder().encode(str));
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return out;
  }

  function pickVersion(byteLen) {
    for (var v = 1; v <= 10; v++) {
      var p = VER_M[v];
      var dataCap = p[2] * p[3] + p[4] * p[5];
      var ccBits = v <= 9 ? 8 : 16;
      var neededBytes = Math.ceil((4 + ccBits + byteLen * 8) / 8);
      if (neededBytes <= dataCap) return v;
    }
    throw new Error("QR payload exceeds version 10 capacity");
  }

  function buildCodewords(bytes, version) {
    var p = VER_M[version];
    var ecLen = p[1], g1Cnt = p[2], g1Len = p[3], g2Cnt = p[4], g2Len = p[5];
    var dataCap = g1Cnt * g1Len + g2Cnt * g2Len;
    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }
    pushBits(0x4, 4); // Byte mode
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
    var maxBits = dataCap * 8;
    var term = Math.min(4, maxBits - bits.length);
    pushBits(0, term);
    while (bits.length % 8 !== 0) bits.push(0);
    var dataBytes = [];
    for (var b = 0; b < bits.length; b += 8) {
      var v = 0;
      for (var k = 0; k < 8; k++) v = (v << 1) | bits[b + k];
      dataBytes.push(v);
    }
    var padToggle = 0;
    while (dataBytes.length < dataCap) {
      dataBytes.push(padToggle ? 0x11 : 0xec);
      padToggle ^= 1;
    }

    var blocks = [];
    var ecBlocks = [];
    var offset = 0;
    for (var a = 0; a < g1Cnt; a++) {
      var blk = dataBytes.slice(offset, offset + g1Len);
      offset += g1Len;
      blocks.push(blk);
      ecBlocks.push(rsRemainder(blk, ecLen));
    }
    for (var c = 0; c < g2Cnt; c++) {
      var blk2 = dataBytes.slice(offset, offset + g2Len);
      offset += g2Len;
      blocks.push(blk2);
      ecBlocks.push(rsRemainder(blk2, ecLen));
    }

    var out = [];
    var maxDataLen = Math.max(g1Len, g2Len);
    for (var idx = 0; idx < maxDataLen; idx++) {
      for (var bi = 0; bi < blocks.length; bi++) {
        if (idx < blocks[bi].length) out.push(blocks[bi][idx]);
      }
    }
    for (var ei = 0; ei < ecLen; ei++) {
      for (var ebi = 0; ebi < ecBlocks.length; ebi++) {
        out.push(ecBlocks[ebi][ei]);
      }
    }
    return out;
  }

  function makeFunctionGrid(version) {
    var size = version * 4 + 17;
    var modules = Array.from({ length: size }, function () { return new Array(size).fill(false); });
    var isFunc = Array.from({ length: size }, function () { return new Array(size).fill(false); });

    function setFunc(r, c, val) {
      if (r >= 0 && r < size && c >= 0 && c < size) {
        modules[r][c] = val;
        isFunc[r][c] = true;
      }
    }

    function drawFinder(top, left) {
      for (var dy = -1; dy <= 7; dy++) {
        for (var dx = -1; dx <= 7; dx++) {
          var r = top + dy, c = left + dx;
          if (r < 0 || r >= size || c < 0 || c >= size) continue;
          var dist = Math.max(Math.abs(dy - 3), Math.abs(dx - 3));
          setFunc(r, c, dist !== 2 && dist !== 4);
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (var i = 8; i < size - 8; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    var pos = ALIGN_POS[version];
    for (var ai = 0; ai < pos.length; ai++) {
      for (var aj = 0; aj < pos.length; aj++) {
        var ar = pos[ai], ac = pos[aj];
        if ((ai === 0 && aj === 0) || (ai === 0 && aj === pos.length - 1) || (ai === pos.length - 1 && aj === 0)) continue;
        for (var dy = -2; dy <= 2; dy++) {
          for (var dx = -2; dx <= 2; dx++) {
            setFunc(ar + dy, ac + dx, Math.max(Math.abs(dy), Math.abs(dx)) !== 1);
          }
        }
      }
    }

    // Reserve format info areas & dark module
    for (var f = 0; f <= 8; f++) {
      if (f !== 6) {
        setFunc(8, f, false);
        setFunc(f, 8, false);
      }
    }
    for (var f2 = 0; f2 < 8; f2++) {
      setFunc(8, size - 1 - f2, false);
      setFunc(size - 1 - f2, 8, false);
    }
    setFunc(size - 8, 8, true);

    // Version info for v >= 7
    if (version >= 7) {
      var rem = version;
      for (var vb = 0; vb < 12; vb++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      var vbits = (version << 12) | rem;
      for (var vi = 0; vi < 18; vi++) {
        var bit = ((vbits >>> vi) & 1) !== 0;
        var a = size - 11 + (vi % 3);
        var b = Math.floor(vi / 3);
        setFunc(a, b, bit);
        setFunc(b, a, bit);
      }
    }

    return { size: size, modules: modules, isFunc: isFunc };
  }

  function drawFormatBits(modules, size, maskId) {
    // ECC Level M = 00 -> 2-bit indicator 0
    var data = (0 << 3) | maskId;
    var rem = data;
    for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    var bits = ((data << 10) | rem) ^ 0x5412;

    for (var j = 0; j <= 5; j++) modules[8][j] = ((bits >>> (14 - j)) & 1) !== 0;
    modules[8][7] = ((bits >>> 8) & 1) !== 0;
    modules[8][8] = ((bits >>> 7) & 1) !== 0;
    modules[7][8] = ((bits >>> 6) & 1) !== 0;
    for (var k = 9; k < 15; k++) modules[14 - k][8] = ((bits >>> (14 - k)) & 1) !== 0;

    for (var m = 0; m < 8; m++) modules[8][size - 1 - m] = ((bits >>> m) & 1) !== 0;
    for (var n = 8; n < 15; n++) modules[size - 15 + n][8] = ((bits >>> n) & 1) !== 0;
    modules[size - 8][8] = true;
  }

  function maskBit(maskId, r, c) {
    switch (maskId) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function penaltyScore(modules, size) {
    var score = 0;
    for (var r = 0; r < size; r++) {
      var run = 1;
      for (var c = 1; c < size; c++) {
        if (modules[r][c] === modules[r][c - 1]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
    }
    for (var c2 = 0; c2 < size; c2++) {
      var run2 = 1;
      for (var r2 = 1; r2 < size; r2++) {
        if (modules[r2][c2] === modules[r2 - 1][c2]) {
          run2++;
          if (run2 === 5) score += 3;
          else if (run2 > 5) score += 1;
        } else run2 = 1;
      }
    }
    for (var y = 0; y < size - 1; y++) {
      for (var x = 0; x < size - 1; x++) {
        var v = modules[y][x];
        if (v === modules[y][x + 1] && v === modules[y + 1][x] && v === modules[y + 1][x + 1]) score += 3;
      }
    }
    return score;
  }

  function makeMatrix(text) {
    var bytes = utf8Bytes(String(text));
    var version = pickVersion(bytes.length);
    var codewords = buildCodewords(bytes, version);
    var base = makeFunctionGrid(version);
    var size = base.size;

    // Place data bits in zigzag
    var bitIdx = 0;
    var totalBits = codewords.length * 8;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        for (var j = 0; j < 2; j++) {
          var x = right - j;
          var upward = ((right + 1) & 2) === 0;
          var y = upward ? size - 1 - vert : vert;
          if (!base.isFunc[y][x] && bitIdx < totalBits) {
            base.modules[y][x] = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
            bitIdx++;
          }
        }
      }
    }

    var bestModules = null;
    var bestScore = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      var cand = base.modules.map(function (row) { return row.slice(); });
      for (var r = 0; r < size; r++) {
        for (var c = 0; c < size; c++) {
          if (!base.isFunc[r][c] && maskBit(mask, r, c)) cand[r][c] = !cand[r][c];
        }
      }
      drawFormatBits(cand, size, mask);
      var sc = penaltyScore(cand, size);
      if (sc < bestScore) {
        bestScore = sc;
        bestModules = cand;
      }
    }
    return bestModules;
  }

  function renderSvg(text, sizePx, fgColor, bgColor) {
    var mat = makeMatrix(text);
    var n = mat.length;
    var quiet = 4;
    var dim = n + quiet * 2;
    var fg = fgColor || "#130E12";
    var bg = bgColor || "#FFFFFF";
    var px = sizePx || 240;
    var parts = [];
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (mat[r][c]) parts.push("M" + (c + quiet) + "," + (r + quiet) + "h1v1h-1z");
      }
    }
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + dim + " " + dim +
      '" width="' + px + '" height="' + px + '" role="img" aria-label="QR Nhận Hàng Booth RESOL 2027">' +
      '<rect width="' + dim + '" height="' + dim + '" fill="' + bg + '"/>' +
      '<path d="' + parts.join("") + '" fill="' + fg + '"/></svg>'
    );
  }

  global.ResolQR = { makeMatrix: makeMatrix, renderSvg: renderSvg };
})(typeof window !== "undefined" ? window : globalThis);
