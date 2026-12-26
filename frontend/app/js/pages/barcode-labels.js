// استوديو طباعة ملصقات الباركود والرفوف (المرحلة 3 — مستند إلى أنماط InvenTree وJsBarcode):
// يدعم مقاسات الطابعات الحرارية (38×25، 50×30، 58×40mm)، ورقة A4 المقسّمة مع تخطي المواضع المستعملة (Skip)،
// بطاقات أسعار الرفوف، ومعايرة إزاحة الطابعة بالمليمتر + إطار المعايرة التجريبي. 100% محلي وبلا innerHTML.
import { h, mount } from '../dom.js';
import { get } from '../api.js';
import { getState } from '../state.js';
import { registerPage } from '../router.js';
import { pickItems } from '../components/item-picker.js';
import { toast } from '../components/toast.js';
import { icon } from '../icons.js';
import { money } from '../format.js';
import { printLabelSheet } from '../print.js';
import { barcodeSvg } from '../barcode-svg.js';
import { base } from './inventory-common.js';

/** تمرير أصناف جاهزة للطباعة من بطاقة الصنف أو إذن الاستلام. */
export const labelHandoff = { items: [] };

const PRESETS = [
  ['38x25', '38×25mm (حراري صغير)'],
  ['50x30', '50×30mm (حراري قياسي)'],
  ['58x40', '58×40mm (حراري مفصّل)'],
  ['a4_24', 'ورقة A4 مقسّمة (24 ملصق)'],
  ['shelf', 'بطاقة سعر الرف (Shelf)'],
];

const OFFSET_OPTS = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5].map((n) => [n, `${n > 0 ? `+${n}` : n} مم`]);

const clampOffset = (n) => Math.max(-5, Math.min(5, Math.round(Number(n) || 0)));

function offsetClass(axis, val) {
  const v = clampOffset(val);
  if (v === 0) return '';
  return v < 0 ? `qd-lbl-o${axis}-n${Math.abs(v)}` : `qd-lbl-o${axis}-p${v}`;
}

/** اختصار ذكي لاسم الصنف على الملصق الصغير 38×25mm (مبدأ inventree-template-pro). */
function shortLabelName(name, preset) {
  const s = String(name || '—').trim();
  const limit = preset === '38x25' ? 24 : preset === '50x30' ? 36 : 56;
  return s.length > limit ? `${s.slice(0, limit - 1)}…` : s;
}

/** بناء بطاقة ملصق واحدة بـ DOM وSVG أصلي (0 innerHTML). */
function buildLabelCard(item, opts, companyName) {
  const code = String(item.barcode || item.sku || item.code || '').trim();
  const bcHeight = opts.preset === '38x25' ? 20 : opts.preset === '50x30' ? 26 : opts.preset === 'shelf' ? 24 : 30;
  const svg = code ? barcodeSvg(code, { height: bcHeight, showText: true, className: 'qd-lbl-bc' }) : null;
  const priceText = item.price != null && item.price !== '' ? `${money(item.price)} د.ل` : null;

  if (opts.preset === 'shelf') {
    return h('div.qd-lbl-card.qd-lbl-shelf', {},
      opts.showCompany && companyName ? h('div.qd-lbl-co', {}, companyName) : null,
      h('div.qd-lbl-name', {}, shortLabelName(item.name, opts.preset)),
      item.unit ? h('div.qd-lbl-unit', {}, item.unit) : null,
      opts.showPrice && priceText ? h('div.qd-lbl-shelf-price', { dir: 'ltr' }, priceText) : null,
      svg ? h('div.qd-lbl-bc-wrap', {}, svg) : h('div.qd-lbl-nobc', {}, 'بلا باركود'));
  }

  return h('div.qd-lbl-card', {},
    opts.showCompany && companyName ? h('div.qd-lbl-co', {}, companyName) : null,
    h('div.qd-lbl-name', {}, shortLabelName(item.name, opts.preset)),
    svg ? h('div.qd-lbl-bc-wrap', {}, svg) : h('div.qd-lbl-nobc', {}, 'بلا باركود'),
    h('div.qd-lbl-foot', {},
      opts.showPrice && priceText ? h('span.qd-lbl-price', { dir: 'ltr' }, priceText) : null,
      item.expiry ? h('span.qd-lbl-exp', { dir: 'ltr' }, `EXP ${item.expiry}`) : null));
}

registerPage('barcode-labels', (container) => {
  const page = h('div.qd-page.qd-lbl-page');
  mount(container, page);

  const st = getState(); const companyName = st.me?.companies?.find((c) => c.id === st.companyId)?.name || st.companies?.find((c) => c.id === st.companyId)?.name || '';
  const opts = {
    preset: '50x30',
    skip: 0,
    offsetX: 0,
    offsetY: 0,
    showPrice: true,
    showCompany: true,
    showBorder: false,
  };

  /** @type {Array<{id:string, name:string, barcode:string, sku:string, unit:string, price:number|null, expiry:string, copies:number}>} */
  const queue = [];

  // استلام الأصناف المُمرَّرة من بطاقة الصنف أو إذن الاستلام
  if (Array.isArray(labelHandoff.items) && labelHandoff.items.length) {
    for (const it of labelHandoff.items) {
      queue.push({
        id: it.id || crypto.randomUUID(),
        name: it.name || 'صنف',
        barcode: it.barcode || it.sku || '',
        sku: it.sku || '',
        unit: it.unit || '',
        price: it.price ?? null,
        expiry: it.expiry || '',
        copies: Math.max(1, Math.min(200, Math.round(Number(it.copies) || 1))),
      });
    }
    labelHandoff.items = [];
  }

  // قراءة الإعدادات الافتراضية للطباعة من الشركة إن وُجدت
  (async () => {
    try {
      const r = await get(`${base()}/pos-settings`);
      const rec = r.body.items ? r.body.items[0] : r.body;
      const s = rec?.settings || {};
      if (s.label_preset) opts.preset = s.label_preset;
      if (s.label_offset_x_mm != null) opts.offsetX = clampOffset(s.label_offset_x_mm);
      if (s.label_offset_y_mm != null) opts.offsetY = clampOffset(s.label_offset_y_mm);
      if (s.label_show_price != null) opts.showPrice = Boolean(s.label_show_price);
      if (s.label_show_company != null) opts.showCompany = Boolean(s.label_show_company);
      paint();
    } catch { /* نعمل بالإعدادات الافتراضية دون إزعاج المستخدم */ }
  })();

  async function addFromCatalog() {
    const picked = await pickItems({ title: 'اختر أصنافاً لطباعة ملصقاتها', withQty: false });
    if (!picked || !picked.length) return;
    for (const it of picked) {
      const code = it.barcode || it.sku || it.code || '';
      const label = it.label ? `${it.name} · ${it.label}` : it.name;
      const existing = queue.find((q) => q.id === (it.variant || it.id));
      if (existing) existing.copies = Math.min(200, existing.copies + 1);
      else queue.push({
        id: it.variant || it.id || crypto.randomUUID(),
        name: label || 'صنف',
        barcode: code,
        sku: it.sku || '',
        unit: it.unit || it.base_unit || '',
        price: it.price ?? it.sell_price ?? null,
        expiry: '',
        copies: 1,
      });
    }
    paint();
  }

  function addCustom() {
    queue.push({
      id: crypto.randomUUID(),
      name: 'صنف جديد',
      barcode: '2000000000018',
      sku: '',
      unit: 'قطعة',
      price: 10,
      expiry: '',
      copies: 1,
    });
    paint();
  }

  function expandCards(limit = Infinity) {
    const cards = [];
    if (opts.preset === 'a4_24' && opts.skip > 0) {
      for (let i = 0; i < Math.min(23, opts.skip); i++) {
        cards.push(h('div.qd-lbl-card.qd-lbl-skip', { 'aria-hidden': 'true' }));
      }
    }
    for (const item of queue) {
      const n = Math.max(1, Math.min(200, Math.round(Number(item.copies) || 1)));
      for (let i = 0; i < n; i++) {
        if (cards.length >= limit) return cards;
        cards.push(buildLabelCard(item, opts, companyName));
      }
    }
    return cards;
  }

  function doPrint() {
    const total = queue.reduce((a, q) => a + Math.max(1, Math.round(Number(q.copies) || 1)), 0);
    if (!total) { toast('أضف صنفاً واحداً على الأقل قبل الطباعة.', { kind: 'error' }); return; }
    const cards = expandCards(500);
    const sheet = printLabelSheet(opts.preset, h('div.qd-lbl-grid', {}, ...cards));
    sheet.classList.add('qd-print-active', 'qd-lbl-print');
    if (opts.showBorder) sheet.classList.add('qd-lbl-debug-border');
    const ox = offsetClass('x', opts.offsetX);
    const oy = offsetClass('y', opts.offsetY);
    if (ox) sheet.classList.add(ox);
    if (oy) sheet.classList.add(oy);

    document.querySelectorAll('.qd-print-sheet.qd-lbl-print').forEach((el) => el.remove());
    document.body.appendChild(sheet);
    const done = () => { sheet.remove(); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    window.print();
    setTimeout(done, 60000);
  }

  function paint() {
    const totalLabels = queue.reduce((a, q) => a + Math.max(1, Math.round(Number(q.copies) || 1)), 0);
    const previewCards = expandCards(24);
    const previewWrap = h(`div.qd-lbl-preview-stage.qd-lbl-preset-${opts.preset}${opts.showBorder ? '.qd-lbl-debug-border' : ''}`, {},
      previewCards.length
        ? h('div.qd-lbl-grid', {}, ...previewCards)
        : h('p.qd-muted', {}, 'أضف أصنافاً من الكتالوج أو يدوياً لمعاينة الملصقات هنا قبل الطباعة.'));

    mount(page, [
      h('div.qd-inv-head', {},
        h('div', {},
          h('h1', {}, 'طباعة ملصقات الباركود والرفوف'),
          h('p.qd-muted', {}, 'توليد باركود محلي بـ SVG (Code128 / EAN-13) مع مقاسات حرارية، ورق A4 بتخطي المواضع، ومعايرة الطابعة.')),
        h('div.qd-row-actions', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: addFromCatalog } }, icon('search', { size: 16 }), ' اختيار من الأصناف'),
          h('button.qd-btn-secondary', { type: 'button', on: { click: addCustom } }, '+ ملصق يدوي'),
          h('button.qd-btn-primary', { type: 'button', disabled: !totalLabels, on: { click: doPrint } }, icon('printer', { size: 16 }), ` طباعة (${totalLabels})`))),

      h('section.qd-card.qp-card-pad', {},
        h('h2', {}, 'إعدادات المقاس والمعايرة'),
        h('div.qd-lbl-controls', {},
          h('label.qd-inv-field', {}, h('span', {}, 'مقاس الملصق'),
            h('select', { 'aria-label': 'مقاس الملصق', on: { change: (e) => { opts.preset = e.target.value; paint(); } } },
              ...PRESETS.map(([v, l]) => h('option', { value: v, selected: opts.preset === v }, l)))),
          opts.preset === 'a4_24'
            ? h('label.qd-inv-field', {}, h('span', {}, 'تخطي مواضع مستعملة (Skip)'),
              h('input.qd-inv-num', { type: 'number', min: '0', max: '23', dir: 'ltr', value: String(opts.skip), 'aria-label': 'تخطي مواضع مستعملة',
                on: { input: (e) => { opts.skip = Math.max(0, Math.min(23, Number(e.target.value) || 0)); paint(); } } }))
            : null,
          h('label.qd-inv-field', {}, h('span', {}, 'إزاحة أفقية (X)'),
            h('select', { 'aria-label': 'إزاحة أفقية', on: { change: (e) => { opts.offsetX = Number(e.target.value); paint(); } } },
              ...OFFSET_OPTS.map(([v, l]) => h('option', { value: String(v), selected: opts.offsetX === v }, l)))),
          h('label.qd-inv-field', {}, h('span', {}, 'إزاحة عمودية (Y)'),
            h('select', { 'aria-label': 'إزاحة عمودية', on: { change: (e) => { opts.offsetY = Number(e.target.value); paint(); } } },
              ...OFFSET_OPTS.map(([v, l]) => h('option', { value: String(v), selected: opts.offsetY === v }, l))))),
        h('div.qd-lbl-checks', {},
          h('label.qp-check', {}, h('input', { type: 'checkbox', checked: opts.showPrice, on: { change: (e) => { opts.showPrice = e.target.checked; paint(); } } }), 'إظهار السعر'),
          h('label.qp-check', {}, h('input', { type: 'checkbox', checked: opts.showCompany, on: { change: (e) => { opts.showCompany = e.target.checked; paint(); } } }), 'إظهار اسم الشركة'),
          h('label.qp-check', {}, h('input', { type: 'checkbox', checked: opts.showBorder, on: { change: (e) => { opts.showBorder = e.target.checked; paint(); } } }), 'إطار معايرة تجريبي (لمطابقة الورق)'))),

      h('section.qd-card.qp-card-pad', {},
        h('div.qd-inv-head', {},
          h('h2', {}, `قائمة الطباعة (${queue.length} أصناف · ${totalLabels} ملصق)`),
          queue.length ? h('button.qd-btn-secondary', { type: 'button', on: { click: () => { queue.length = 0; paint(); } } }, 'تفريغ القائمة') : null),
        queue.length
          ? h('div.qd-table-wrap', {}, h('table.qd-table', {},
            h('thead', {}, h('tr', {},
              h('th', {}, 'الصنف'), h('th', {}, 'الباركود / الرمز'), h('th', {}, 'السعر (د.ل)'), h('th', {}, 'الصلاحية (اختياري)'), h('th', {}, 'النسخ'), h('th', {}, ''))),
            h('tbody', {}, ...queue.map((item, idx) => h('tr', {},
              h('td', {}, h('input.qd-lbl-in', { type: 'text', value: item.name, 'aria-label': 'اسم الصنف', on: { change: (e) => { item.name = e.target.value; paint(); } } })),
              h('td', {}, h('input.qd-lbl-in', { type: 'text', dir: 'ltr', value: item.barcode, 'aria-label': 'الباركود', on: { change: (e) => { item.barcode = e.target.value.trim(); paint(); } } })),
              h('td', {}, h('input.qd-inv-num', { type: 'number', step: '0.001', dir: 'ltr', value: item.price == null ? '' : String(item.price), 'aria-label': 'السعر',
                on: { change: (e) => { item.price = e.target.value === '' ? null : Number(e.target.value); paint(); } } })),
              h('td', {}, h('input.qd-lbl-in', { type: 'text', dir: 'ltr', placeholder: '2027-06', value: item.expiry || '', 'aria-label': 'الصلاحية',
                on: { change: (e) => { item.expiry = e.target.value.trim(); paint(); } } })),
              h('td', {}, h('input.qd-inv-num', { type: 'number', min: '1', max: '200', dir: 'ltr', value: String(item.copies), 'aria-label': 'عدد النسخ',
                on: { change: (e) => { item.copies = Math.max(1, Math.min(200, Number(e.target.value) || 1)); paint(); } } })),
              h('td', {}, h('button.qd-icon-btn', { type: 'button', title: 'حذف', 'aria-label': 'حذف الصنف', on: { click: () => { queue.splice(idx, 1); paint(); } } }, icon('trash-2', { size: 16 }))))))))
          : h('p.qd-muted', {}, 'لا توجد أصناف في قائمة الطباعة بعد. اضغط «اختيار من الأصناف» أو «+ ملصق يدوي».')),

      h('section.qd-card.qp-card-pad', {},
        h('h2', {}, 'معاينة الملصقات قبل الطباعة'),
        previewWrap),
    ]);
  }

  paint();
});
