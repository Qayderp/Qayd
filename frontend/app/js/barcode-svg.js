// مولّد باركود محلي نقي (Code128 Auto B/C، EAN-13، EAN-8) بـ SVG أصلي عبر createElementNS
// خالٍ تماماً من التبعيات الخارجية وinnerHTML (متوافق 100% مع CSP وcheck-ui-safety.mjs).
const SVG_NS = 'http://www.w3.org/2000/svg';

// أنماط Code128 القياسية (ISO/IEC 15417): القيم 0..106 (106 = STOP بطول 13 وحدة).
const C128_PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

// جداول EAN-13 / EAN-8 (ISO/IEC 15420)
const EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const EAN_G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
const EAN_R = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100'];
const EAN13_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

/** حساب خانة الفحص القياسية GS1 (EAN-13 / EAN-8 / UPC-A). */
export function gs1CheckDigit(digits) {
  const s = String(digits || '').replace(/\D/g, '');
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    const n = s.charCodeAt(s.length - 1 - i) - 48;
    sum += i % 2 === 0 ? n * 3 : n;
  }
  return (10 - (sum % 10)) % 10;
}

/** التحقق من صحة خانة الفحص لباركود GS1 (EAN-13 أو EAN-8). */
export function isValidGs1(code) {
  const s = String(code || '').trim();
  if (!/^\d{8}$|^\d{13}$/.test(s)) return false;
  return gs1CheckDigit(s.slice(0, -1)) === Number(s[s.length - 1]);
}

/** ترميز EAN-13 إلى سلسلة بتات (95 وحدة). يعيد null إذا كان الرمز غير صالح. */
export function encodeEan13(raw) {
  const s = String(raw || '').trim();
  if (!/^\d{13}$/.test(s) || !isValidGs1(s)) return null;
  const first = Number(s[0]);
  const parity = EAN13_PARITY[first];
  let bits = '101';
  for (let i = 1; i <= 6; i++) {
    const d = Number(s[i]);
    bits += parity[i - 1] === 'L' ? EAN_L[d] : EAN_G[d];
  }
  bits += '01010';
  for (let i = 7; i <= 12; i++) bits += EAN_R[Number(s[i])];
  bits += '101';
  return { format: 'EAN13', text: s, bits };
}

/** ترميز EAN-8 إلى سلسلة بتات (67 وحدة). يعيد null إذا كان الرمز غير صالح. */
export function encodeEan8(raw) {
  const s = String(raw || '').trim();
  if (!/^\d{8}$/.test(s) || !isValidGs1(s)) return null;
  let bits = '101';
  for (let i = 0; i < 4; i++) bits += EAN_L[Number(s[i])];
  bits += '01010';
  for (let i = 4; i < 8; i++) bits += EAN_R[Number(s[i])];
  bits += '101';
  return { format: 'EAN8', text: s, bits };
}

/** حساب عدد الأرقام المتتالية بدءاً من الموضع idx. */
function digitRun(str, idx) {
  let n = 0;
  while (idx + n < str.length && str.charCodeAt(idx + n) >= 48 && str.charCodeAt(idx + n) <= 57) n++;
  return n;
}

/** ترميز Code128 مع تبديل تلقائي بين Code B وCode C (ضغط الأرقام بكثافة مضاعفة). */
export function encodeCode128(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c > 126) return null;
  }
  const codes = [];
  let i = 0;
  const initDigits = digitRun(text, 0);
  let mode = (initDigits >= 4 || (initDigits === 2 && text.length === 2)) ? 'C' : 'B';
  codes.push(mode === 'C' ? 105 : 104); // Start C or Start B

  while (i < text.length) {
    if (mode === 'C') {
      const run = digitRun(text, i);
      if (run >= 2) {
        codes.push(Number(text.slice(i, i + 2)));
        i += 2;
      } else {
        codes.push(100); // Code B
        mode = 'B';
      }
    } else {
      const run = digitRun(text, i);
      if (run >= 4 && (run % 2 === 0 || i + run < text.length)) {
        if (run % 2 === 1) {
          codes.push(text.charCodeAt(i) - 32);
          i += 1;
        }
        codes.push(99); // Code C
        mode = 'C';
      } else {
        codes.push(text.charCodeAt(i) - 32);
        i += 1;
      }
    }
  }

  let check = codes[0];
  for (let k = 1; k < codes.length; k++) check += codes[k] * k;
  codes.push(check % 103);
  codes.push(106); // Stop

  let bits = '';
  for (const c of codes) {
    const pat = C128_PATTERNS[c];
    for (let j = 0; j < pat.length; j++) {
      bits += (j % 2 === 0 ? '1' : '0').repeat(Number(pat[j]));
    }
  }
  return { format: 'CODE128', text, bits, codes };
}

/** اختيار الترميز الأنسب تلقائياً: EAN-13 أو EAN-8 إذا كان رمز GS1 صحيحاً، وإلا Code128. */
export function encodeBarcode(raw, format = 'auto') {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (format === 'ean13') return encodeEan13(s);
  if (format === 'ean8') return encodeEan8(s);
  if (format === 'code128') return encodeCode128(s);
  if (/^\d{13}$/.test(s) && isValidGs1(s)) return encodeEan13(s);
  if (/^\d{8}$/.test(s) && isValidGs1(s)) return encodeEan8(s);
  return encodeCode128(s);
}

/** تحويل سلسلة بتات الباركود إلى عنصر SVG أصلي (مسار واحد + نص اختياري أسفله). */
export function barcodeSvg(raw, { format = 'auto', height = 36, quiet = 10, showText = true, className = 'qd-barcode-svg' } = {}) {
  const enc = encodeBarcode(raw, format);
  if (!enc) return null;
  const { bits, text } = enc;
  const totalW = bits.length + quiet * 2;
  const textH = showText ? 12 : 0;
  const totalH = height + textH;

  // دمج الأشرطة السوداء المتتالية في مسار واحد خفيف وسريع
  let d = '';
  let i = 0;
  while (i < bits.length) {
    if (bits[i] === '1') {
      const start = i;
      while (i < bits.length && bits[i] === '1') i++;
      d += `M${start + quiet},0h${i - start}v${height}h-${i - start}z`;
    } else {
      i++;
    }
  }

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${totalW} ${totalH}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `باركود ${text}`);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  if (className) svg.setAttribute('class', className);

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(totalW));
  bg.setAttribute('height', String(totalH));
  bg.setAttribute('fill', '#ffffff');
  svg.appendChild(bg);

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#000000');
  svg.appendChild(path);

  if (showText) {
    const t = document.createElementNS(SVG_NS, 'text');
    t.setAttribute('x', String(totalW / 2));
    t.setAttribute('y', String(height + 10));
    t.setAttribute('text-anchor', 'middle');
    t.setAttribute('font-size', '9');
    t.setAttribute('font-family', 'JetBrains Mono, monospace');
    t.setAttribute('fill', '#000000');
    t.textContent = text;
    svg.appendChild(t);
  }
  return svg;
}
