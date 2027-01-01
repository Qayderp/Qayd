// طباعة فاتورة البيع الموحدة (R6-6، P27 + المرحلة 2): فاتورة A4، إيصال 80mm/58mm، إذن تسليم بلا أسعار، QR وباركود محليان.
// غير المرحّلة تُطبع بعلامة «مسودة» ظاهرة، والإعادة من الكاشير تُطبع «نسخة رقم n».
import { h } from './dom.js';
import { money } from './format.js';
import { printPurchaseDoc } from './print-doc.js';

const q3 = (v) => String(Math.round(Number(v || 0) * 1000) / 1000);
const at = (v) => (v ? new Date(v).toLocaleString('ar-LY', { timeZone: 'Africa/Tripoli' }) : '—');
export const SALE_STATUS = { draft: ['مسودة', 'qd-chip-warn'], posted: ['مرحّلة', 'qd-chip-success'] };
export const PAY_METHOD = { cash: 'نقداً', card: 'بطاقة', credit: 'آجل' };

/** مجاميع الفاتورة: المرحّلة من الخادم، والمسودة من صافي سطورها المسعّرة على الخادم (قبل خصم الفاتورة). */
export function saleTotals(inv) {
  if (inv.status === 'posted' || inv.provisional) return { subtotal: Number(inv.subtotal), discount: Number(inv.discount || 0), total: Number(inv.total) };
  const net = (inv.lines || []).reduce((s, l) => s + (l.net == null ? 0 : Number(l.net)), 0);
  const d = Number(inv.discountPct || 0);
  const total = Math.round(net * (1 - d / 100) * 1000) / 1000;
  return { subtotal: net, discount: Math.round((net - total) * 1000) / 1000, total };
}

/** kind: 'a4' | 'receipt' | 'receipt58' | 'grn' | 'qr'. copy: رقم النسخة عند إعادة الطباعة. */
export function printSale(inv, kind = 'a4', { copy = 0 } = {}) {
  const posted = inv.status === 'posted';
  const provisional = Boolean(inv.provisional);
  const priced = kind !== 'grn';
  const T = saleTotals(inv);
  const store = inv.store || {};
  const receiptKind = kind === 'receipt58' ? 'receipt58' : (kind === 'receipt' && store.receiptWidth === '58mm' ? 'receipt58' : kind);
  const isReceipt = receiptKind === 'receipt' || receiptKind === 'receipt58';
  const name = (l) => `${l.name || '—'}${l.label ? ` · ${l.label}` : ''}`;
  const head = !priced ? ['م', 'الصنف', 'الوحدة', 'الكمية'] : isReceipt ? ['الصنف', 'الكمية', 'السعر', 'الصافي'] : ['م', 'الصنف', 'الوحدة', 'الكمية', 'السعر', 'الخصم', 'الصافي'];
  const rows = (inv.lines || []).map((l, i) => (!priced ? [i + 1, name(l), l.unit, q3(l.qty)]
    : isReceipt ? [`${name(l)} (${l.unit || ''})`, q3(l.qty), l.price == null ? '—' : money(l.price), l.net == null ? '—' : money(l.net)]
      : [i + 1, name(l), l.unit, q3(l.qty), l.price == null ? '—' : money(l.price), Number(l.discount) ? `${q3(l.discount)}%` : '—', l.net == null ? '—' : money(l.net)]));
  const title = !priced ? 'إذن تسليم بضاعة' : isReceipt ? (store.name || 'إيصال بيع') : 'فاتورة بيع';
  const meta = [['الرقم', inv.number || 'مسودة'], ['التاريخ', posted && inv.postedAt ? at(inv.postedAt) : (provisional ? at(inv.occurredAt || inv.date) : inv.date)],
    inv.customerName ? ['الزبون', inv.customerName] : (isReceipt ? null : ['الزبون', 'زبون نقدي']),
    inv.registerName ? ['نقطة البيع', inv.registerName] : (inv.branchName ? ['الفرع', inv.branchName] : null),
    inv.cashier && isReceipt ? ['الكاشير', inv.cashier] : null,
    Number(inv.credit) && inv.dueDate ? ['الاستحقاق', inv.dueDate] : null,
    inv.repName && !isReceipt ? ['المندوب', inv.repName] : null,
    copy > 1 ? ['النسخة', `نسخة رقم ${copy}`] : null].filter(Boolean);
  const line = (k, v, strong = false) => h(strong ? 'b' : 'div', {}, `${k} ${v}`);
  const pays = (posted || provisional) ? (inv.payments || []).map((p) => line(PAY_METHOD[p.method] || p.method, money(p.amount))) : [];
  const sums = priced ? h('div.qd-pi-psum', {},
    line('المجموع', money(T.subtotal)), T.discount ? line('الخصم', `−${money(T.discount)}`) : null,
    line(posted ? 'الإجمالي' : (provisional ? 'الإجمالي (مبدئي)' : 'الإجمالي التقديري'), `${money(T.total)} د.ل`, true),
    ...pays,
    posted && Number(inv.rounding) ? line('تقريب النقد', money(inv.rounding)) : null,
    (posted || provisional) && Number(inv.tendered) ? line('المدفوع نقداً', money(inv.tendered)) : null,
    (posted || provisional) && Number(inv.change) ? line('الباقي', money(inv.change)) : null,
    isReceipt && store.footer ? h('p.qd-print-footer', {}, store.footer) : null) : null;
  const signs = isReceipt ? null : h('div.qd-pi-psign', {}, h('div', {}, priced ? 'توقيع الزبون: ____________' : 'المستلم: ____________'), h('div', {}, 'البائع: ____________'));
  // P27/التحذير 3: غير المرحّلة لا تُطبع بلا علامة «مسودة» أو «إيصال مبدئي»
  const chip = posted
    ? (copy > 1 ? h('span.qd-chip', {}, `نسخة رقم ${copy}`) : null)
    : h('span.qd-chip.qd-chip-warn', {}, provisional ? 'إيصال مبدئي — قيد المزامنة' : 'مسودة، ليست فاتورة نهائية');
  const qrText = posted && priced && (kind === 'qr' || store.showQr !== false)
    ? `QAYD|${store.name || ''}|${inv.number || ''}|${inv.date || ''}|${money(T.total)} ${store.currency || 'LYD'}`
    : null;
  const barcodeText = (posted || provisional) && isReceipt && inv.number && store.showBarcode !== false ? inv.number : null;
  printPurchaseDoc({
    kind: receiptKind === 'qr' ? 'a4' : receiptKind,
    title,
    headerText: isReceipt ? (store.header || null) : null,
    statusChip: chip,
    meta,
    head,
    rows,
    sums,
    signs,
    qrText,
    barcodeText,
    paperSaving: Boolean(store.paperSaving),
  });
}

// R6-7: المرتجع. إيصال مرتجع 80mm/58mm من الكاشير، وإشعار دائن A4 من المكتب. المسودة بعلامتها كالفاتورة.
export const RETURN_STATUS = SALE_STATUS;
export const REFUND_METHOD = { cash: 'نقداً', store_credit: 'رصيد للزبون', credit: 'تخفيض الآجل' };

/** kind: 'receipt' | 'receipt58' | 'a4' | 'qr'. copy: رقم النسخة عند إعادة الطباعة. */
export function printReturn(r, kind = 'receipt', { copy = 0 } = {}) {
  const posted = r.status === 'posted';
  const store = r.store || {};
  const receiptKind = kind === 'receipt58' ? 'receipt58' : (kind === 'receipt' && store.receiptWidth === '58mm' ? 'receipt58' : kind);
  const receipt = receiptKind === 'receipt' || receiptKind === 'receipt58';
  const name = (l) => `${l.name || '—'}${l.label ? ` · ${l.label}` : ''}`;
  const head = receipt ? ['الصنف', 'الكمية', 'الصافي'] : ['م', 'الصنف', 'الوحدة', 'الكمية', 'السعر', 'الصافي'];
  const rows = (r.lines || []).map((l, i) => (receipt ? [`${name(l)} (${l.unit || ''})`, q3(l.qty), l.net == null ? '—' : money(l.net)]
    : [i + 1, name(l), l.unit, q3(l.qty), l.price == null ? '—' : money(l.price), l.net == null ? '—' : money(l.net)]));
  const title = receipt ? `${store.name ? `${store.name} · ` : ''}إيصال مرتجع` : 'إشعار دائن: مرتجع مبيعات';
  const meta = [['الرقم', r.number || 'مسودة'], ['التاريخ', posted && r.postedAt ? at(r.postedAt) : r.date],
    ['الفاتورة الأصلية', r.invoiceNumber || 'بلا فاتورة'],
    r.customerName ? ['الزبون', r.customerName] : (receipt ? null : ['الزبون', 'زبون نقدي']),
    r.registerName ? ['نقطة البيع', r.registerName] : (r.branchName ? ['الفرع', r.branchName] : null),
    r.cashier && receipt ? ['الكاشير', r.cashier] : null,
    r.exchangeInvoice ? ['فاتورة الاستبدال', r.exchangeInvoice.number] : null,
    copy > 1 ? ['النسخة', `نسخة رقم ${copy}`] : null].filter(Boolean);
  const line = (k, v, strong = false) => h(strong ? 'b' : 'div', {}, `${k} ${v}`);
  const refunds = posted ? [Number(r.credit) ? line(REFUND_METHOD.credit, money(r.credit)) : null,
    Number(r.storeCredit) ? line(REFUND_METHOD.store_credit, money(r.storeCredit)) : null,
    Number(r.cash) ? line(r.exchange ? 'حُسب من البديل' : 'رُدّ نقداً', money(r.cash)) : null,
    Number(r.rounding) ? line('تقريب النقد', money(r.rounding)) : null] : [];
  const sums = h('div.qd-pi-psum', {},
    Number(r.discount) ? line('حصة الخصم', `−${money(r.discount)}`) : null,
    line(posted ? 'قيمة المرتجع' : 'القيمة التقديرية', `${money(r.total ?? 0)} د.ل`, true), ...refunds,
    receipt && store.footer ? h('p.qd-print-footer', {}, store.footer) : null);
  const signs = receipt ? null : h('div.qd-pi-psign', {}, h('div', {}, 'توقيع الزبون: ____________'), h('div', {}, 'المستلم: ____________'));
  const chip = posted ? (copy > 1 ? h('span.qd-chip', {}, `نسخة رقم ${copy}`) : null) : h('span.qd-chip.qd-chip-warn', {}, 'مسودة، ليست إشعاراً نهائياً');
  const qrText = posted && (kind === 'qr' || store.showQr !== false)
    ? `QAYD-RET|${store.name || ''}|${r.number || ''}|${r.date || ''}|${money(r.total ?? 0)} ${store.currency || 'LYD'}`
    : null;
  const barcodeText = posted && receipt && r.number && store.showBarcode !== false ? r.number : null;
  printPurchaseDoc({
    kind: receiptKind === 'qr' ? 'a4' : receiptKind,
    title,
    headerText: receipt ? (store.header || null) : null,
    statusChip: chip,
    meta,
    head,
    rows,
    sums,
    signs,
    qrText,
    barcodeText,
    paperSaving: Boolean(store.paperSaving),
  });
}
