// مولّد رمز QR محلي نقي (ISO/IEC 18004، مستند إلى خوارزمية Project Nayuki - MIT)
// يبني SVG بمسار واحد عبر createElementNS بدون innerHTML أو تبعيات خارجية (متوافق 100% مع CSP).
const SVG_NS = 'http://www.w3.org/2000/svg';

// مستويات تصحيح الخطأ (0=L, 1=M, 2=Q, 3=H) ورموز التنسيق (formatBits)
export const QR_ECC = { L: 0, M: 1, Q: 2, H: 3 };
const ECC_FORMAT_BITS = [1, 0, 3, 2];

// جدول [ecCodewordsPerBlock, numBlocks] للإصدارات 1..15 (تغطي حتى ~520 بايت UTF-8 عند M)
const ECC_TABLE = [
  // L: [ecPerBlock, numBlocks] for v=1..15
  [[7,1],[10,1],[15,1],[20,1],[26,1],[18,2],[20,2],[24,2],[30,2],[18,4],[20,4],[24,4],[26,4],[30,4],[22,6]],
  // M
  [[10,1],[16,1],[26,1],[18,2],[24,2],[16,4],[18,4],[22,4],[22,5],[26,5],[30,5],[22,8],[22,9],[24,9],[24,10]],
  // Q
  [[13,1],[22,1],[18,2],[26,2],[18,4],[24,4],[18,6],[22,6],[20,8],[24,8],[28,8],[26,10],[24,12],[20,16],[30,12]],
  // H
  [[17,1],[28,1],[22,2],[16,4],[22,4],[28,4],[26,5],[26,6],[24,8],[28,8],[24,11],[28,11],[22,16],[24,16],[24,18]],
];

function getNumRawDataModules(ver) {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

function getNumDataCodewords(ver, ecc) {
  const [ecPerBlock, numBlocks] = ECC_TABLE[ecc][ver - 1];
  return Math.floor(getNumRawDataModules(ver) / 8) - ecPerBlock * numBlocks;
}

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree) {
  const res = new Uint8Array(degree);
  res[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < res.length; j++) {
      res[j] = gfMul(res[j], root);
      if (j + 1 < res.length) res[j] ^= res[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return res;
}

function rsRemainder(data, divisor) {
  const res = new Uint8Array(divisor.length);
  for (const b of data) {
    const factor = b ^ res[0];
    res.copyWithin(0, 1);
    res[res.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) res[i] ^= gfMul(divisor[i], factor);
  }
  return res;
}

function getAlignmentPositions(ver) {
  if (ver === 1) return [];
  const numAlign = Math.floor(ver / 7) + 2;
  const step = Math.floor((ver * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2;
  const pos = [6];
  for (let p = ver * 4 + 10; pos.length < numAlign; p -= step) pos.splice(1, 0, p);
  return pos;
}

function appendBits(val, len, out) {
  for (let i = len - 1; i >= 0; i--) out.push((val >>> i) & 1);
}

/** ترميز نص UTF-8 إلى مصفوفة QR { version, size, ecc, mask, modules } */
export function encodeQr(text, ecc = QR_ECC.M) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let ver = 1;
  let capBits = 0;
  for (; ver <= 15; ver++) {
    const ccLen = ver <= 9 ? 8 : 16;
    const needed = 4 + ccLen + bytes.length * 8;
    const avail = getNumDataCodewords(ver, ecc) * 8;
    if (needed <= avail) { capBits = avail; break; }
  }
  if (ver > 15) return null;

  // ترقية مستوى تصحيح الخطأ مجاناً إذا كان النص يتسع ضمن نفس الإصدار (مبدأ Nayuki)
  for (let nextEcc = 3; nextEcc > ecc; nextEcc--) {
    const ccLen = ver <= 9 ? 8 : 16;
    if (4 + ccLen + bytes.length * 8 <= getNumDataCodewords(ver, nextEcc) * 8) {
      ecc = nextEcc;
      capBits = getNumDataCodewords(ver, ecc) * 8;
      break;
    }
  }

  const bits = [];
  appendBits(0x4, 4, bits); // Byte mode
  appendBits(bytes.length, ver <= 9 ? 8 : 16, bits);
  for (const b of bytes) appendBits(b, 8, bits);
  appendBits(0, Math.min(4, capBits - bits.length), bits);
  appendBits(0, (8 - (bits.length % 8)) % 8, bits);
  for (let pad = 0xec; bits.length < capBits; pad ^= 0xec ^ 0x11) appendBits(pad, 8, bits);

  const dataCodewords = new Uint8Array(bits.length / 8);
  for (let i = 0; i < bits.length; i++) dataCodewords[i >>> 3] |= bits[i] << (7 - (i & 7));

  // إضافة كود Reed-Solomon وتداخل الكتل
  const [ecPerBlock, numBlocks] = ECC_TABLE[ecc][ver - 1];
  const rawCodewords = Math.floor(getNumRawDataModules(ver) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const divisor = rsDivisor(ecPerBlock);
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const datLen = shortBlockLen - ecPerBlock + (i < numShortBlocks ? 0 : 1);
    const dat = dataCodewords.subarray(k, k + datLen);
    k += datLen;
    const ec = rsRemainder(dat, divisor);
    const blk = new Uint8Array(shortBlockLen + (i < numShortBlocks ? 0 : 1));
    blk.set(dat);
    blk.set(ec, datLen);
    blocks.push({ dat, ec, short: i < numShortBlocks });
  }
  const allCodewords = [];
  const maxDatLen = shortBlockLen - ecPerBlock + (numShortBlocks < numBlocks ? 1 : 0);
  for (let i = 0; i < maxDatLen; i++) {
    for (const b of blocks) if (i < b.dat.length) allCodewords.push(b.dat[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const b of blocks) allCodewords.push(b.ec[i]);
  }

  const size = ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const setFunc = (x, y, dark) => { modules[y][x] = dark ? 1 : 0; isFunc[y][x] = 1; };

  // أنماط التوقيت
  for (let i = 0; i < size; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }
  // أنماط التحديد الثلاثة (Finder patterns)
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunc(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // أنماط المحاذاة (Alignment patterns)
  const alignPos = getAlignmentPositions(ver);
  for (let i = 0; i < alignPos.length; i++) {
    for (let j = 0; j < alignPos.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === alignPos.length - 1) || (i === alignPos.length - 1 && j === 0)) continue;
      const cx = alignPos[i];
      const cy = alignPos[j];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) setFunc(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  // حجز بتات التنسيق والإصدار
  const drawFormat = (mask) => {
    const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const fbits = ((data << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) setFunc(8, i, ((fbits >>> i) & 1) !== 0);
    setFunc(8, 7, ((fbits >>> 6) & 1) !== 0);
    setFunc(8, 8, ((fbits >>> 7) & 1) !== 0);
    setFunc(7, 8, ((fbits >>> 8) & 1) !== 0);
    for (let i = 9; i < 15; i++) setFunc(14 - i, 8, ((fbits >>> i) & 1) !== 0);
    for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, ((fbits >>> i) & 1) !== 0);
    for (let i = 8; i < 15; i++) setFunc(8, size - 15 + i, ((fbits >>> i) & 1) !== 0);
    setFunc(8, size - 8, true);
  };
  drawFormat(0);

  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vbits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((vbits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  // توزيع بتات البيانات بنمط Zig-Zag
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunc[y][x] && bitIdx < allCodewords.length * 8) {
          modules[y][x] = (allCodewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
      }
    }
  }

  // تطبيق القناع وتقييم العقوبة لاختيار أفضل قناع من الأقنعة الـ 8
  const applyMask = (m) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (isFunc[y][x]) continue;
        let inv = false;
        if (m === 0) inv = (x + y) % 2 === 0;
        else if (m === 1) inv = y % 2 === 0;
        else if (m === 2) inv = x % 3 === 0;
        else if (m === 3) inv = (x + y) % 3 === 0;
        else if (m === 4) inv = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
        else if (m === 5) inv = ((x * y) % 2) + ((x * y) % 3) === 0;
        else if (m === 6) inv = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
        else if (m === 7) inv = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
        if (inv) modules[y][x] ^= 1;
      }
    }
  };

  const penalty = () => {
    let score = 0;
    // قاعدة 1: صفوف وأعمدة متتالية بنفس اللون
    for (let y = 0; y < size; y++) {
      let runC = modules[y][0]; let runL = 1;
      for (let x = 1; x < size; x++) {
        if (modules[y][x] === runC) { runL++; if (runL === 5) score += 3; else if (runL > 5) score += 1; }
        else { runC = modules[y][x]; runL = 1; }
      }
    }
    for (let x = 0; x < size; x++) {
      let runC = modules[0][x]; let runL = 1;
      for (let y = 1; y < size; y++) {
        if (modules[y][x] === runC) { runL++; if (runL === 5) score += 3; else if (runL > 5) score += 1; }
        else { runC = modules[y][x]; runL = 1; }
      }
    }
    // قاعدة 2: مربعات 2×2 بنفس اللون
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = modules[y][x];
        if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) score += 3;
      }
    }
    // قاعدة 4: توازن النسبة المظلمة
    let dark = 0;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) dark += modules[y][x];
    const total = size * size;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    score += Math.max(0, k) * 10;
    return score;
  };

  let bestMask = 0;
  let minPenalty = Infinity;
  for (let m = 0; m < 8; m++) {
    applyMask(m);
    drawFormat(m);
    const p = penalty();
    if (p < minPenalty) { minPenalty = p; bestMask = m; }
    applyMask(m); // إرجاع قبل تجربة القناع التالي
  }
  applyMask(bestMask);
  drawFormat(bestMask);

  return { version: ver, size, ecc, mask: bestMask, modules };
}

/** تحويل رمز QR إلى عنصر SVG أصلي بمسار واحد خفيف (0 innerHTML). */
export function qrSvg(text, { ecc = QR_ECC.M, border = 2, className = 'qd-qr-svg', label = 'رمز QR' } = {}) {
  const qr = encodeQr(text, ecc);
  if (!qr) return null;
  const dim = qr.size + border * 2;
  let d = '';
  for (let y = 0; y < qr.size; y++) {
    let x = 0;
    while (x < qr.size) {
      if (qr.modules[y][x]) {
        const start = x;
        while (x < qr.size && qr.modules[y][x]) x++;
        d += `M${start + border},${y + border}h${x - start}v1h-${x - start}z`;
      } else {
        x++;
      }
    }
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${dim} ${dim}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  if (className) svg.setAttribute('class', className);

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(dim));
  bg.setAttribute('height', String(dim));
  bg.setAttribute('fill', '#ffffff');
  svg.appendChild(bg);

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#000000');
  svg.appendChild(path);
  return svg;
}
