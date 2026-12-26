// مكون الطباعة الموحدة لمستندات المشتريات والمبيعات (R6-4 + المرحلة 2):
// يدعم A4، إيصال 80mm، إيصال 58mm (تخطيط مدمج بسطرين)، إذن استلام بلا أسعار، ورمز QR وباركود محلي بـ SVG.
// يبني DOM بالكامل عبر h() وcreateElementNS (بلا innerHTML) للامتثال التام لـ check-ui-safety.mjs.
import { h } from './dom.js';
import { printSheetA4, printReceipt80mm, printReceipt58mm } from './print.js';
import { barcodeSvg } from './barcode-svg.js';
import { qrSvg } from './qr-svg.js';

/** عناصر قائمة الطباعة الموحدة لجميع المستندات. */
export function printMenuItems(onPrint, { a4Label = 'طباعة A4', showNoPrice = true } = {}) {
  return [
    { label: a4Label, onClick: () => onPrint('a4') },
    { label: 'إيصال 80mm', onClick: () => onPrint('receipt') },
    { label: 'إيصال 58mm', onClick: () => onPrint('receipt58') },
    showNoPrice ? { label: 'إذن استلام بدون أسعار', onClick: () => onPrint('grn') } : null,
    { label: 'طباعة مع رمز QR', onClick: () => onPrint('qr') },
  ].filter(Boolean);
}

/**
 * يبني ورقة الطباعة ويطلق window.print() ثم يزيل الورقة بعد الطباعة.
 * opts: { kind: 'a4'|'receipt'|'receipt58'|'grn'|'qr', title, headerText, statusChip, meta: [[k,v]], head: [], rows: [[]],
 *         sums: Node|null, signs: Node|null, qrText?: string, barcodeText?: string, paperSaving?: boolean }
 */
export function printPurchaseDoc({
  kind = 'a4',
  title,
  headerText = null,
  statusChip = null,
  meta = [],
  head = [],
  rows = [],
  sums = null,
  signs = null,
  qrText = null,
  barcodeText = null,
  paperSaving = false,
}) {
  const is58 = kind === 'receipt58';
  const isReceipt = kind === 'receipt' || is58;

  // في إيصال 58mm (~32 خانة/سطر): نعرض كل صنف ببطاقة مدمجة من سطرين بدل جدول ضيق يقص الأسماء والأرقام
  let contentNode;
  if (is58 && rows.length) {
    contentNode = h('div.qd-r58-list', {}, ...rows.map((r) => {
      const itemLabel = r[0] == null ? '—' : r[0] instanceof Node ? r[0] : String(r[0]);
      const rest = r.slice(1).map((x) => (x == null ? '—' : x instanceof Node ? x : String(x)));
      return h('div.qd-r58-row', {},
        h('div.qd-r58-name', {}, itemLabel),
        h('div.qd-r58-vals', {}, ...rest.map((v, idx) => h('span', { dir: idx > 0 ? 'ltr' : 'auto' }, v))));
    }));
  } else {
    contentNode = h('table.qd-pi-ptable', {},
      h('thead', {}, h('tr', {}, ...head.map((x) => h('th', {}, String(x))))),
      h('tbody', {}, ...rows.map((r) => h('tr', {}, ...r.map((x) => h('td', {}, x == null ? '—' : x instanceof Node ? x : String(x)))))));
  }

  // رمز QR والباركود المحليان بـ SVG (0 innerHTML)
  const codes = [];
  if (barcodeText) {
    const bc = barcodeSvg(barcodeText, { height: is58 ? 28 : 34, showText: true, className: 'qd-print-barcode' });
    if (bc) codes.push(h('div.qd-print-code-item', {}, bc));
  }
  const effectiveQr = qrText || (kind === 'qr' ? `${title || 'قيد'} | ${meta.slice(0, 3).map(([k, v]) => `${k}:${v}`).join(' | ')}` : null);
  if (effectiveQr) {
    const qr = qrSvg(effectiveQr, { className: 'qd-print-qr', label: 'رمز QR للمستند' });
    if (qr) codes.push(h('div.qd-print-code-item', {}, qr));
  }

  const body = [
    h('div.qd-pi-phead', {},
      h('div.qd-pi-phead-main', {},
        h('h2', {}, title),
        headerText ? h('div.qd-pi-pheader-sub', {}, headerText) : null),
      statusChip),
    h('div.qd-pi-pmeta', {}, ...meta.map(([k, v]) => h('div', {}, h('span', {}, `${k}: `), h('b', {}, v == null ? '—' : String(v))))),
    contentNode,
    sums,
    codes.length ? h('div.qd-print-codes', {}, ...codes) : null,
    signs,
  ];
  const sheet = is58 ? printReceipt58mm(...body) : isReceipt ? printReceipt80mm(...body) : printSheetA4(...body);
  sheet.classList.add('qd-print-active', 'qd-pi-print');
  if (paperSaving && isReceipt) sheet.classList.add('qd-print-compact');
  // R6-7: ورقة طباعة سابقة (إيصال بيع ثم إيصال مرتجع) تُزال حتى لا تتراكم الأوراق النشطة
  document.querySelectorAll('.qd-print-sheet.qd-pi-print').forEach((el) => el.remove());
  document.body.appendChild(sheet);
  const done = () => { sheet.remove(); window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done);
  window.print();
  setTimeout(done, 60000);
}
