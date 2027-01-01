// عارض المستندات المشاركة العامة (/share.html?t=<token>)
// آمن تماماً (DOM عبر dom.js فقط، بلا innerHTML وبلا روابط خارجية)، وقابل للطباعة A4/PDF.
import { h, mount } from './dom.js';

const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

const DOC_TITLES = {
  sales_invoice: 'فاتورة مبيعات',
  quotation: 'عرض سعر',
  customer_statement: 'كشف حساب عميل',
};

const STATUS_AR = {
  draft: 'مسودة',
  posted: 'مرحّلة',
  approved: 'معتمد',
  converted: 'محوّل',
  cancelled: 'ملغى',
};

const PAY_AR = {
  cash: 'نقداً',
  card: 'بطاقة مصرفية',
  transfer: 'تحويل مصرفي',
  wallet: 'محفظة إلكترونية',
  credit: 'آجل',
  store_credit: 'رصيد متجر',
};

const SOURCE_AR = {
  sales_invoice: 'فاتورة مبيعات',
  sales_return: 'مرتجع مبيعات',
  payment: 'سند قبض / سداد',
  receipt: 'سند قبض',
  manual: 'قيد يدوي',
  opening: 'رصيد افتتاحي',
};

export function fmtMoney(val, currency = 'LYD') {
  const n = Number(val || 0);
  const label = currency === 'LYD' ? 'د.ل' : currency;
  return `${n.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 })} ${label}`;
}

export function fmtQty(val) {
  const n = Number(val || 0);
  return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/\.?0+$/, '');
}

export function normalizeLyPhone(raw) {
  let d = String(raw || '').replace(/\D+/g, '');
  if (!d) return '';
  if (d.startsWith('00218')) d = d.slice(2);
  else if (d.startsWith('09') && d.length === 10) d = `218${d.slice(1)}`;
  else if (d.startsWith('9') && d.length === 9) d = `218${d}`;
  return d;
}

export function buildWhatsappHref(phone, text) {
  const d = normalizeLyPhone(phone);
  const msg = encodeURIComponent(String(text || ''));
  return d ? `whatsapp://send?phone=${d}&text=${msg}` : `whatsapp://send?text=${msg}`;
}

function kv(label, value, { ltr = false } = {}) {
  return h('div.sp-kv', {},
    h('span.sp-kv-k', {}, label),
    h('span.sp-kv-v', ltr ? { dir: 'ltr' } : {}, value || '—'),
  );
}

function renderError(root, title, detail) {
  root.setAttribute('aria-busy', 'false');
  mount(root, h('div.sp-sheet.sp-state.sp-state-err', {},
    h('h1', {}, title),
    h('p.sp-muted', {}, detail),
  ));
}

function renderInvoiceBody(doc, cur) {
  const lines = Array.isArray(doc.lines) ? doc.lines : [];
  const payments = Array.isArray(doc.payments) ? doc.payments : [];
  return [
    h('div.sp-grid', {},
      kv('العميل', doc.customerName || 'زبون نقدي'),
      doc.customerPhone ? kv('هاتف العميل', doc.customerPhone, { ltr: true }) : null,
      kv('التاريخ', doc.date, { ltr: true }),
      doc.dueDate ? kv('تاريخ الاستحقاق', doc.dueDate, { ltr: true }) : null,
      doc.branchName ? kv('الفرع', doc.branchName) : null,
      kv('الحالة', STATUS_AR[doc.status] || doc.status || '—'),
    ),
    h('div.sp-table-wrap', {},
      h('table.sp-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'م'),
          h('th', {}, 'الصنف'),
          h('th', {}, 'الوحدة'),
          h('th.sp-num', {}, 'الكمية'),
          h('th.sp-num', {}, 'السعر'),
          h('th.sp-num', {}, 'الخصم %'),
          h('th.sp-num', {}, 'الصافي'),
        )),
        h('tbody', {}, ...lines.map((l, idx) => h('tr', {},
          h('td', {}, String(l.line || idx + 1)),
          h('td', {}, `${l.name || 'صنف'}${l.label ? ` · ${l.label}` : ''}`),
          h('td', {}, l.unit || '—'),
          h('td.sp-num', {}, fmtQty(l.qty)),
          h('td.sp-num', {}, fmtMoney(l.price, cur)),
          h('td.sp-num', {}, Number(l.discount) ? `${fmtQty(l.discount)}%` : '—'),
          h('td.sp-num', {}, h('strong', {}, fmtMoney(l.net, cur))),
        ))),
      ),
    ),
    h('div.sp-summary', {},
      h('div.sp-box', {},
        h('h3', {}, 'تفاصيل السداد'),
        ...(payments.length
          ? payments.map((p) => h('div.sp-total-row', {},
            h('span', {}, PAY_AR[p.method] || p.method),
            h('strong', {}, fmtMoney(p.amount, cur)),
          ))
          : [h('div.sp-muted', {}, Number(doc.credit) > 0 ? 'مبيعات آجلة' : 'لا توجد دفعات مسجلة')]),
        Number(doc.credit) > 0 ? h('div.sp-total-row', {},
          h('span', {}, 'المتبقي (آجل)'),
          h('strong', {}, fmtMoney(doc.credit, cur)),
        ) : null,
      ),
      h('div.sp-box', {},
        h('div.sp-total-row', {}, h('span', {}, 'المجموع الفرعي'), h('span', {}, fmtMoney(doc.subtotal, cur))),
        Number(doc.discount) > 0 ? h('div.sp-total-row', {}, h('span', {}, 'الخصم'), h('span', {}, `− ${fmtMoney(doc.discount, cur)}`)) : null,
        Number(doc.tax) > 0 ? h('div.sp-total-row', {}, h('span', {}, 'الضريبة'), h('span', {}, fmtMoney(doc.tax, cur))) : null,
        h('div.sp-total-row.sp-grand', {}, h('span', {}, 'الإجمالي المستحق'), h('span', {}, fmtMoney(doc.total, cur))),
      ),
    ),
    doc.note ? h('p.sp-note', {}, `ملاحظات: ${doc.note}`) : null,
  ];
}

function renderQuotationBody(doc, cur) {
  const lines = Array.isArray(doc.lines) ? doc.lines : [];
  return [
    h('div.sp-grid', {},
      kv('العميل', doc.customerName || '—'),
      doc.customerPhone ? kv('هاتف العميل', doc.customerPhone, { ltr: true }) : null,
      kv('التاريخ', doc.date, { ltr: true }),
      doc.validUntil ? kv('صالح حتى', doc.validUntil, { ltr: true }) : null,
      doc.branchName ? kv('الفرع', doc.branchName) : null,
      kv('الحالة', STATUS_AR[doc.status] || doc.status || '—'),
    ),
    h('div.sp-table-wrap', {},
      h('table.sp-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'م'),
          h('th', {}, 'البيان / الصنف'),
          h('th.sp-num', {}, 'الكمية'),
          h('th.sp-num', {}, 'السعر'),
          h('th.sp-num', {}, 'الإجمالي'),
        )),
        h('tbody', {}, ...lines.map((l, idx) => h('tr', {},
          h('td', {}, String(l.line || idx + 1)),
          h('td', {}, l.description || 'بند'),
          h('td.sp-num', {}, fmtQty(l.qty)),
          h('td.sp-num', {}, fmtMoney(l.price, cur)),
          h('td.sp-num', {}, h('strong', {}, fmtMoney(l.total, cur))),
        ))),
      ),
    ),
    h('div.sp-summary', {},
      h('div.sp-box', {},
        h('div.sp-total-row', {}, h('span', {}, 'المجموع الفرعي'), h('span', {}, fmtMoney(doc.subtotal, cur))),
        Number(doc.discount) > 0 ? h('div.sp-total-row', {}, h('span', {}, 'الخصم'), h('span', {}, `− ${fmtMoney(doc.discount, cur)}`)) : null,
        h('div.sp-total-row.sp-grand', {}, h('span', {}, 'الإجمالي'), h('span', {}, fmtMoney(doc.total, cur))),
      ),
    ),
    doc.notes ? h('p.sp-note', {}, `ملاحظات: ${doc.notes}`) : null,
  ];
}

function renderStatementBody(doc, cur) {
  const lines = Array.isArray(doc.lines) ? doc.lines : [];
  const totDebit = lines.reduce((s, x) => s + Number(x.debit || 0), 0);
  const totCredit = lines.reduce((s, x) => s + Number(x.credit || 0), 0);
  return [
    h('div.sp-grid', {},
      kv('العميل', doc.customerName || '—'),
      doc.customerPhone ? kv('الهاتف', doc.customerPhone, { ltr: true }) : null,
      kv('من تاريخ', doc.dateFrom || 'بداية التعامل', { ltr: Boolean(doc.dateFrom) }),
      kv('إلى تاريخ', doc.dateTo || 'حتى الآن', { ltr: Boolean(doc.dateTo) }),
    ),
    h('div.sp-grid', {},
      kv('الرصيد الافتتاحي', fmtMoney(doc.opening, cur)),
      kv('إجمالي المدين', fmtMoney(totDebit, cur)),
      kv('إجمالي الدائن', fmtMoney(totCredit, cur)),
      kv('الرصيد الختامي', fmtMoney(doc.closing, cur)),
    ),
    h('div.sp-table-wrap', {},
      h('table.sp-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'التاريخ'),
          h('th', {}, 'المرجع'),
          h('th', {}, 'البيان'),
          h('th.sp-num', {}, 'مدين'),
          h('th.sp-num', {}, 'دائن'),
          h('th.sp-num', {}, 'الرصيد'),
        )),
        h('tbody', {}, ...(lines.length
          ? lines.map((l) => h('tr', {},
            h('td', { dir: 'ltr' }, l.date || '—'),
            h('td', { dir: 'ltr' }, l.reference || '—'),
            h('td', {}, l.description || SOURCE_AR[l.sourceType] || 'حركة حساب'),
            h('td.sp-num', {}, Number(l.debit) > 0 ? fmtMoney(l.debit, cur) : '—'),
            h('td.sp-num', {}, Number(l.credit) > 0 ? fmtMoney(l.credit, cur) : '—'),
            h('td.sp-num', {}, h('strong', {}, fmtMoney(l.balance, cur))),
          ))
          : [h('tr', {}, h('td', { colspan: '6', class: 'sp-muted' }, 'لا توجد حركات مسجلة في هذه الفترة.'))])),
      ),
    ),
  ];
}

export function renderSharedDocument(root, data) {
  const company = data?.company || {};
  const doc = data?.document || {};
  const cur = company.currency || 'LYD';
  const title = DOC_TITLES[data?.docType] || 'مستند مشارك';
  const docNo = doc.number || '';

  document.title = `${title}${docNo ? ` ${docNo}` : ''} — ${company.name || 'قيد'}`;
  root.setAttribute('aria-busy', 'false');

  const waHref = company.whatsapp
    ? buildWhatsappHref(company.whatsapp, `مرحباً ${company.name || ''}، بخصوص ${title}${docNo ? ` رقم ${docNo}` : ''}`)
    : null;

  let bodyNodes = [];
  if (data.docType === 'sales_invoice') bodyNodes = renderInvoiceBody(doc, cur);
  else if (data.docType === 'quotation') bodyNodes = renderQuotationBody(doc, cur);
  else if (data.docType === 'customer_statement') bodyNodes = renderStatementBody(doc, cur);

  mount(root, [
    h('div.sp-bar', {},
      h('div.sp-bar-brand', {}, `${company.name || 'قيد'} · ${title}`),
      h('div.sp-bar-actions', {},
        waHref ? h('a.sp-btn.sp-btn-wa', { href: waHref, rel: 'noopener' }, 'تواصل عبر واتساب') : null,
        h('button.sp-btn.sp-btn-primary', { type: 'button', on: { click: () => window.print() } }, 'طباعة / حفظ PDF'),
      ),
    ),
    h('article.sp-sheet', {},
      h('header.sp-head', {},
        h('div', {},
          h('h1.sp-co-name', {}, company.name || 'قيد'),
          h('span.sp-doc-badge', {}, doc.patternName ? `${title} · ${doc.patternName}` : title),
        ),
        h('div.sp-doc-meta', {},
          docNo ? h('div.sp-doc-no', { dir: 'ltr' }, docNo) : null,
          data.expiresAt ? h('div.sp-muted', {}, `رابط صالح حتى: ${String(data.expiresAt).slice(0, 10)}`) : null,
        ),
      ),
      ...bodyNodes,
      h('footer.sp-footer', {},
        company.footer ? h('div', {}, company.footer) : null,
        h('div', {}, 'مستند إلكتروني مُصدر عبر نظام قيد — للعرض والطباعة'),
      ),
    ),
  ]);
}

async function boot() {
  const root = document.getElementById('share-root');
  if (!root) return;
  const token = new URLSearchParams(window.location.search).get('t') || '';
  if (!TOKEN_RE.test(token)) {
    renderError(root, 'رابط غير صالح', 'تأكد من نسخ رابط المستند كاملاً أو اطلب رابطاً جديداً من المتجر.');
    return;
  }
  try {
    const res = await fetch(`/api/v2/public/share/${encodeURIComponent(token)}`, {
      cache: 'no-store',
      credentials: 'omit',
      headers: { Accept: 'application/json' },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const heading = res.status === 410 ? 'رابط منتهي أو ملغى'
        : res.status === 429 ? 'طلبات كثيرة مؤقتاً'
        : 'تعذّر فتح المستند';
      renderError(root, heading, body?.message || 'المستند غير متاح حالياً.');
      return;
    }
    renderSharedDocument(root, body);
  } catch {
    renderError(root, 'تعذّر الاتصال', 'تحقق من اتصال الإنترنت ثم أعد تحميل الصفحة.');
  }
}

if (typeof document !== 'undefined' && document.getElementById('share-root')) {
  boot();
}
