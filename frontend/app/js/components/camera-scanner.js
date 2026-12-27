// ماسح الباركود المحلي بكاميرا الجوال (100% محلي، صفر مكتبات خارجية، متوافق مع CSP الصارم).
// يعتمد على window.BarcodeDetector الأصلي إن وُجد، مع محرك فك تشفير محلي خالص (EAN-13 + Code128)
// عبر Canvas لمتصفحات iOS Safari وFirefox، وخيار التقاط صورة من الكاميرا عند غياب HTTPS أو صلاحية البث.
import { h, mount } from '../dom.js';
import { openDialog } from './dialog.js';

const PREFERRED_FORMATS = ['ean_13', 'ean_8', 'code_128', 'code_39', 'upc_a', 'upc_e', 'itf', 'qr_code'];

// ==================== 1. محرك فك تشفير EAN-13 وCode128 محلي خالص (Fallback) ====================
const EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const EAN_G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
const EAN_R = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100'];
const EAN_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

// جداول Code128 (العروض النسبية الـ6 لكل رمز 0..105 + رمز التوقف 106)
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
  '114131', '311141', '411131', '211412', '211214', '211232',
];
const C128_MAP = new Map(C128_PATTERNS.map((p, i) => [p, i]));

function eanCheckValid(digits) {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3);
  return ((10 - (sum % 10)) % 10) === Number(digits[12]);
}

function runsFromLuma(luma, threshold) {
  const runs = [];
  let cur = luma[0] < threshold ? 1 : 0; // 1 = أسود، 0 = أبيض
  let len = 1;
  for (let i = 1; i < luma.length; i += 1) {
    const bit = luma[i] < threshold ? 1 : 0;
    if (bit === cur) len += 1;
    else { runs.push({ b: cur, w: len }); cur = bit; len = 1; }
  }
  runs.push({ b: cur, w: len });
  return runs;
}

function decodeEan13FromRuns(runs) {
  for (let s = 0; s + 58 < runs.length; s += 1) {
    if (runs[s].b !== 1) continue;
    const u = (runs[s].w + runs[s + 1].w + runs[s + 2].w) / 3;
    if (u < 0.8) continue;
    if (Math.abs(runs[s].w - u) > u * 0.55 || Math.abs(runs[s + 1].w - u) > u * 0.55 || Math.abs(runs[s + 2].w - u) > u * 0.55) continue;
    // استخراج 95 وحدة بت من بداية الحارس
    const totalW = runs.slice(s, s + 59).reduce((a, r) => a + r.w, 0);
    const mod = totalW / 95;
    if (mod < 0.8) continue;
    const bits = [];
    let acc = 0;
    for (let k = s; k < s + 59; k += 1) {
      const start = acc;
      acc += runs[k].w;
      const b0 = Math.round(start / mod);
      const b1 = Math.round(acc / mod);
      for (let m = b0; m < b1 && bits.length < 95; m += 1) bits.push(runs[k].b);
    }
    if (bits.length !== 95) continue;
    const str = bits.join('');
    if (!str.startsWith('101') || str.slice(45, 50) !== '01010' || !str.endsWith('101')) continue;
    const leftP = [];
    const digits = [];
    let ok = true;
    for (let i = 0; i < 6; i += 1) {
      const seg = str.slice(3 + i * 7, 10 + i * 7);
      const li = EAN_L.indexOf(seg);
      if (li >= 0) { leftP.push('L'); digits.push(String(li)); continue; }
      const gi = EAN_G.indexOf(seg);
      if (gi >= 0) { leftP.push('G'); digits.push(String(gi)); continue; }
      ok = false; break;
    }
    if (!ok) continue;
    const first = EAN_PARITY.indexOf(leftP.join(''));
    if (first < 0) continue;
    for (let i = 0; i < 6; i += 1) {
      const seg = str.slice(50 + i * 7, 57 + i * 7);
      const ri = EAN_R.indexOf(seg);
      if (ri < 0) { ok = false; break; }
      digits.push(String(ri));
    }
    if (!ok) continue;
    const code = `${first}${digits.join('')}`;
    if (eanCheckValid(code)) return code;
  }
  return null;
}

function decodeCode128FromRuns(runs) {
  for (let s = 0; s + 18 < runs.length; s += 1) {
    if (runs[s].b !== 1) continue;
    const startSum = runs[s].w + runs[s + 1].w + runs[s + 2].w + runs[s + 3].w + runs[s + 4].w + runs[s + 5].w;
    const u = startSum / 11;
    if (u < 0.8) continue;
    const key0 = [0, 1, 2, 3, 4, 5].map((k) => Math.max(1, Math.min(4, Math.round(runs[s + k].w / u)))).join('');
    const startCode = C128_MAP.get(key0);
    if (startCode !== 103 && startCode !== 104 && startCode !== 105) continue;

    const codes = [startCode];
    let idx = s + 6;
    let stopped = false;
    while (idx + 6 <= runs.length && codes.length < 64) {
      // فحص رمز التوقف (7 أشرطة = 2331112، مجموعها 13 وحدة)
      if (idx + 7 <= runs.length) {
        const stopW = runs[idx].w + runs[idx + 1].w + runs[idx + 2].w + runs[idx + 3].w + runs[idx + 4].w + runs[idx + 5].w + runs[idx + 6].w;
        const su = stopW / 13;
        const stopKey = [0, 1, 2, 3, 4, 5, 6].map((k) => Math.max(1, Math.min(4, Math.round(runs[idx + k].w / su)))).join('');
        if (stopKey === '2331112') { stopped = true; break; }
      }
      const cw = runs[idx].w + runs[idx + 1].w + runs[idx + 2].w + runs[idx + 3].w + runs[idx + 4].w + runs[idx + 5].w;
      const cu = cw / 11;
      const kstr = [0, 1, 2, 3, 4, 5].map((k) => Math.max(1, Math.min(4, Math.round(runs[idx + k].w / cu)))).join('');
      const val = C128_MAP.get(kstr);
      if (val == null || val >= 103) break;
      codes.push(val);
      idx += 6;
    }
    if (!stopped || codes.length < 3) continue;
    const check = codes.pop();
    let sum = codes[0];
    for (let i = 1; i < codes.length; i += 1) sum += codes[i] * i;
    if ((sum % 103) !== check) continue;

    let set = codes[0] === 105 ? 'C' : (codes[0] === 103 ? 'A' : 'B');
    let out = '';
    for (let i = 1; i < codes.length; i += 1) {
      const v = codes[i];
      if (v === 99) { set = 'C'; continue; }
      if (v === 100) { set = 'B'; continue; }
      if (v === 101) { set = 'A'; continue; }
      if (v >= 95 && set !== 'C') continue;
      if (set === 'C') out += String(v).padStart(2, '0');
      else out += String.fromCharCode(v + 32);
    }
    if (out.length >= 2) return out;
  }
  return null;
}

/** فك تشفير باركود 1D من عنصر Canvas محلياً دون أي مكتبات خارجية. */
export function decodeCanvas1D(canvas) {
  const w = canvas.width;
  const hgt = canvas.height;
  if (!w || !hgt) return null;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const data = ctx.getImageData(0, 0, w, hgt).data;
  const ys = [0.5, 0.42, 0.58, 0.35, 0.65, 0.25, 0.75];
  const luma = new Uint8Array(w);

  for (const ry of ys) {
    const y = Math.min(hgt - 1, Math.max(0, Math.floor(hgt * ry)));
    const rowOff = y * w * 4;
    let mn = 255;
    let mx = 0;
    for (let x = 0; x < w; x += 1) {
      const p = rowOff + x * 4;
      const g = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
      luma[x] = g;
      if (g < mn) mn = g;
      if (g > mx) mx = g;
    }
    if (mx - mn < 35) continue;
    const thr = (mn + mx) * 0.5;
    const runs = runsFromLuma(luma, thr);
    const hit = decodeEan13FromRuns(runs) || decodeCode128FromRuns(runs);
    if (hit) return hit;
    const rev = [...runs].reverse();
    const hitRev = decodeEan13FromRuns(rev) || decodeCode128FromRuns(rev);
    if (hitRev) return hitRev;
  }
  return null;
}

/** صوت تأكيد محلي خفيف عبر Web Audio دون أي ملفات خارجية. */
function beepOk() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ac = new Ctx();
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'sine';
    osc.frequency.value = 1320;
    gain.gain.value = 0.12;
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start();
    osc.stop(ac.currentTime + 0.08);
    setTimeout(() => ac.close().catch(() => {}), 180);
  } catch { /* ignore */ }
}

async function createNativeDetector() {
  if (typeof window.BarcodeDetector !== 'function') return null;
  try {
    const supported = typeof window.BarcodeDetector.getSupportedFormats === 'function'
      ? await window.BarcodeDetector.getSupportedFormats()
      : PREFERRED_FORMATS;
    const formats = PREFERRED_FORMATS.filter((f) => supported.includes(f));
    return formats.length ? new window.BarcodeDetector({ formats }) : null;
  } catch {
    return null;
  }
}

/**
 * فتح نافذة مسح الباركود بالكاميرا (محلي 100%).
 * @param {object} opts
 * @param {string} [opts.title] عنوان النافذة
 * @param {boolean} [opts.continuous] وضع المسح المستمر (مثالي للجرد) مقابل الإغلاق التلقائي بعد أول مسحة
 * @param {(code: string) => void|Promise<void>} opts.onScan دالة تُستدعى عند كل قراءة ناجحة
 */
export async function openCameraScanner({ title = 'مسح الباركود بالكاميرا', continuous = false, onScan } = {}) {
  const detector = await createNativeDetector();
  let stream = null;
  let rafId = 0;
  let closed = false;
  let contMode = Boolean(continuous);
  let facing = 'environment';
  let torchOn = false;
  let lastCode = '';
  let lastAt = 0;
  let busyScan = false;

  const canvas = document.createElement('canvas');

  const stopStream = () => {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (stream) {
      for (const tr of stream.getTracks()) tr.stop();
      stream = null;
    }
  };

  await openDialog((panel, close) => {
    const finish = () => {
      closed = true;
      stopStream();
      close(undefined);
    };

    const video = h('video.qd-cam-video', { playsinline: true, muted: true, autoplay: true });
    const frame = h('div.qd-cam-frame', {}, h('div.qd-cam-laser'));
    const statusEl = h('p.qd-cam-status', {}, 'جاري تشغيل الكاميرا الخلفية…');
    const lastHitEl = h('div.qd-cam-hit-pill', { hidden: true });
    const torchBtn = h('button.qd-btn-secondary', { type: 'button', hidden: true, on: { click: async () => {
      const tr = stream?.getVideoTracks()?.[0];
      if (!tr) return;
      try {
        torchOn = !torchOn;
        await tr.applyConstraints({ advanced: [{ torch: torchOn }] });
        torchBtn.textContent = torchOn ? 'إطفاء الفلاش' : 'تشغيل الفلاش';
      } catch { torchOn = false; }
    } } }, 'تشغيل الفلاش');

    const switchBtn = h('button.qd-btn-secondary', { type: 'button', on: { click: () => {
      facing = facing === 'environment' ? 'user' : 'environment';
      startCamera();
    } } }, 'تبديل الكاميرا');

    const modeBtn = h(`button.qd-cnt-tab${contMode ? '.qd-cnt-tab-active' : ''}`, { type: 'button', on: { click: () => {
      contMode = !contMode;
      modeBtn.classList.toggle('qd-cnt-tab-active', contMode);
      modeBtn.textContent = contMode ? 'وضع: مسح متواصل' : 'وضع: مسحة واحدة';
    } } }, contMode ? 'وضع: مسح متواصل' : 'وضع: مسحة واحدة');

    const emitCode = async (raw) => {
      const code = String(raw || '').trim();
      if (!code) return;
      const now = Date.now();
      if (code === lastCode && (now - lastAt) < 1400) return;
      lastCode = code;
      lastAt = now;
      beepOk();
      try { navigator.vibrate?.(60); } catch { /* ignore */ }
      frame.classList.add('qd-cam-hit');
      setTimeout(() => frame.classList.remove('qd-cam-hit'), 380);
      lastHitEl.hidden = false;
      lastHitEl.textContent = `تم المسح: ${code}`;
      if (onScan) await onScan(code);
      if (!contMode) finish();
    };

    // التقاط صورة من كاميرا الجوال أو المعرض (يعمل حتى على HTTP أو بدون صلاحية بث)
    const fileInput = h('input.qd-cam-file', {
      type: 'file',
      accept: 'image/*',
      capture: 'environment',
      'aria-label': 'التقاط صورة باركود',
      on: { change: async (e) => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (!f) return;
        statusEl.textContent = 'جاري تحليل الصورة…';
        try {
          const bmp = await createImageBitmap(f);
          let code = null;
          if (detector) {
            const found = await detector.detect(bmp).catch(() => []);
            if (found?.[0]?.rawValue) code = found[0].rawValue;
          }
          if (!code) {
            canvas.width = Math.min(bmp.width, 1280);
            canvas.height = Math.round(bmp.height * (canvas.width / bmp.width));
            canvas.getContext('2d', { willReadFrequently: true }).drawImage(bmp, 0, 0, canvas.width, canvas.height);
            code = decodeCanvas1D(canvas);
          }
          bmp.close?.();
          if (code) {
            statusEl.textContent = `قُرئ الرمز: ${code}`;
            await emitCode(code);
          } else {
            statusEl.textContent = 'لم يتم التعرف على باركود واضح في الصورة. قرّب الكاميرا وحاول مجدداً.';
          }
        } catch {
          statusEl.textContent = 'تعذّر قراءة الصورة.';
        }
      } },
    });

    const manualIn = h('input.qd-cam-manual-in', {
      type: 'search',
      dir: 'ltr',
      placeholder: 'أو أدخل الباركود يدوياً ثم Enter',
      'aria-label': 'إدخال الباركود يدوياً',
      on: { keydown: async (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const v = manualIn.value.trim();
          if (!v) return;
          manualIn.value = '';
          await emitCode(v);
        }
      } },
    });

    const tick = async () => {
      if (closed) return;
      if (!busyScan && video.readyState >= 2 && video.videoWidth > 0) {
        busyScan = true;
        try {
          let code = null;
          if (detector) {
            const hits = await detector.detect(video).catch(() => []);
            if (hits?.[0]?.rawValue) code = hits[0].rawValue;
          }
          if (!code) {
            const tw = Math.min(video.videoWidth, 960);
            const th = Math.round(video.videoHeight * (tw / video.videoWidth));
            if (canvas.width !== tw || canvas.height !== th) { canvas.width = tw; canvas.height = th; }
            canvas.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0, tw, th);
            code = decodeCanvas1D(canvas);
          }
          if (code) await emitCode(code);
        } finally {
          busyScan = false;
        }
      }
      if (!closed) rafId = requestAnimationFrame(tick);
    };

    const startCamera = async () => {
      stopStream();
      torchBtn.hidden = true;
      torchOn = false;
      if (!navigator.mediaDevices?.getUserMedia) {
        statusEl.textContent = 'البث المباشر غير متاح في هذا المتصفح (يتطلب HTTPS). استخدم «التقاط صورة» أو الإدخال اليدوي أدناه.';
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } },
        });
        if (closed) { stopStream(); return; }
        video.srcObject = stream;
        await video.play().catch(() => {});
        const track = stream.getVideoTracks()[0];
        const caps = track?.getCapabilities?.();
        if (caps?.torch) torchBtn.hidden = false;
        statusEl.textContent = detector
          ? 'وجّه الكاميرا نحو الباركود أو رمز QR (محرك المتصفح الأصلي).'
          : 'وجّه الكاميرا أفقياً نحو الباركود (محرك قيد المحلي).';
        rafId = requestAnimationFrame(tick);
      } catch (err) {
        const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
        statusEl.textContent = denied
          ? 'تم رفض إذن الكاميرا. اسمح بالوصول من إعدادات المتصفح أو استخدم «التقاط صورة» أدناه.'
          : 'تعذّر فتح الكاميرا المباشرة. يمكنك استخدام «التقاط صورة» أو الإدخال اليدوي.';
      }
    };

    mount(panel, [
      h('div.qd-cam-head', {},
        h('h2', {}, title),
        h('button.qd-link-btn', { type: 'button', 'aria-label': 'إغلاق الماسح', on: { click: finish } }, '✕ إغلاق')),
      h('div.qd-cam-stage', {}, video, frame, lastHitEl),
      statusEl,
      h('div.qd-cam-controls', {},
        modeBtn,
        switchBtn,
        torchBtn,
        h('label.qd-btn-secondary.qd-cam-file-btn', {}, 'التقاط صورة', fileInput)),
      h('div.qd-cam-manual', {}, manualIn),
    ]);

    // ضمان إيقاف الكاميرا حتى عند الإغلاق بـ Escape
    const dlg = panel.closest('dialog');
    dlg?.addEventListener('close', () => { closed = true; stopStream(); }, { once: true });

    startCamera();
  });
}
