// المخزون ← تقارير المخزون وإعادة الطلب والتقييم والصلاحية — المرحلتان 4 و 4.5:
// 1) تقرير إعادة الطلب والنواقص (مع تعيين حد الطلب + زر إنشاء طلب شراء تلقائي من النواقص)
// 2) تقرير تنبيهات الصلاحية والدفعات القريبة من الانتهاء (30/60/90/180 يوماً)
// 3) تقرير تقييم المخزون (IAS 2 المتوسط المتحرك) مقارنة بسعر البيع والهامش المتوقع
// + التحكم بإظهار/إخفاء الأعمدة والنقر المزدوج (Drill-Down) إلى حركات الصنف.
import { h, mount, skeleton } from '../dom.js';
import { list, command } from '../api.js';
import { hasAny, getState } from '../state.js';
import { registerPage } from '../router.js';
import { openDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { errorBox } from '../components/form.js';
import { money } from '../format.js';
import { base, loadWarehouses, loadAll, today, qty, num } from './inventory-common.js';
import { companyName, downloadCsv, printReport } from './report-common.js';
import { columnTogglePanel } from './reports-pro.js';

async function loadVariantsLite() {
  const items = await loadAll('/items').catch(() => []);
  const out = [];
  const multi = [];
  for (const it of items) {
    if (it.variant_id && Number(it.variants_count || 1) <= 1) {
      out.push({ id: it.variant_id, label: it.name + (it.sku ? ` (${it.sku})` : '') });
    } else if (it.id) multi.push(it);
  }
  const details = [];
  for (let i = 0; i < multi.length; i += 20) {
    const batch = await Promise.all(multi.slice(i, i + 20).map((it) => list(`${base()}/items/${it.id}`).catch(() => null)));
    details.push(...batch);
  }
  for (const d of details) {
    const prod = d?.item || d;
    if (!prod) continue;
    for (const v of prod.variants || []) {
      out.push({ id: v.id, label: `${prod.name}${v.label ? ` — ${v.label}` : ''}${v.sku ? ` (${v.sku})` : ''}` });
    }
  }
  return out;
}

async function runCmd(type, payload) {
  const r = await command(`${base()}/commands/${type}`, payload);
  if (!r.ok) throw r.error || new Error('تعذّر تنفيذ العملية');
  return r.result?.result || r.result || r;
}

function showModal({ title, body, actions }) {
  return openDialog((panel, close) => {
    mount(panel, [
      h('h2', {}, title),
      body,
      h('div.qd-modal-actions', {}, ...actions(close)),
    ]);
  });
}

registerPage('inventory-reports', (container) => {
  const page = h('div.qd-page');
  mount(container, page);
  const canCatalog = hasAny(['catalog.manage']);
  const canOrder = hasAny(['procurement.order', 'sales.create']);

  let tab = 'reorder'; // reorder | expiry | valuation
  let warehouseId = '';
  let daysHorizon = '90';
  let rows = [];
  let warehouses = [];
  let branches = [];
  let variants = [];
  const hiddenReorderCols = new Set();
  const hiddenValCols = new Set();

  async function ensureLookups() {
    if (!warehouses.length) warehouses = await loadWarehouses().catch(() => []);
    if (!branches.length) branches = await loadAll('/branches').catch(() => []);
  }

  async function refresh() {
    mount(page, [header(), tabsBar(), h('div', {}, skeleton(4))]);
    await ensureLookups();
    const p = new URLSearchParams();
    if (warehouseId) p.set('warehouse', warehouseId);
    if (tab === 'expiry') p.set('days', daysHorizon);
    const qs = p.toString();
    const url = tab === 'reorder'
      ? `${base()}/inventory-reports/reorder${qs ? `?${qs}` : ''}`
      : tab === 'expiry'
        ? `${base()}/inventory-reports/expiry${qs ? `?${qs}` : ''}`
        : `${base()}/inventory-reports/valuation${qs ? `?${qs}` : ''}`;
    const all = [];
    let after = null;
    try {
      for (let i = 0; i < 20; i += 1) {
        const res = await list(url, after ? { after } : {});
        all.push(...(res?.items || []));
        if (!res?.next || res.next === after) break;
        after = res.next;
      }
    } catch (err) {
      toast(err?.message || 'تعذر تحميل تقرير المخزون.', { kind: 'error' });
    }
    rows = all;
    render();
  }

  async function createRequisitionFromDeficits() {
    if (!rows.length) return;
    const branchId = getState().branchId || branches[0]?.id;
    if (!branchId) { toast('تعذّر تحديد الفرع الافتراضي.', 'error'); return; }
    try {
      const lines = rows.map((r) => ({
        variant: r.variant_id,
        description: `${r.product_name}${r.variant_label ? ` — ${r.variant_label}` : ''}`,
        qty: Math.max(1, Number(r.suggested_order || r.deficit || 1)),
        price: 0,
      }));
      const res = await runCmd('docs.save_commercial', {
        doc_type: 'purchase_requisition',
        pattern_name: 'طلب شراء تلقائي من النواقص',
        branch: branchId,
        ...(warehouseId || warehouses[0]?.id ? { warehouse: warehouseId || warehouses[0].id } : {}),
        doc_date: today(),
        lines,
        discount: 0,
        notes: `مولّد تلقائياً من تقرير إعادة الطلب (${lines.length} أصناف تحت الحد الأدنى)`,
      });
      toast(`تم إنشاء طلب الشراء ${res?.doc_no || ''} تلقائياً (${lines.length} بنود)`, 'success');
      window.location.hash = '#/sales/commercial-docs';
    } catch (e) {
      toast(e?.message || 'تعذّر إنشاء طلب الشراء من النواقص', 'error');
    }
  }

  function header() {
    return h('div.qd-inv-head', {},
      h('div', {},
        h('h1', {}, 'تقارير المخزون وإعادة الطلب'),
        h('p.qd-muted', {}, 'متابعة نواقص المخزون، تنبيهات الصلاحية، وتقييم المخزون حسب متوسط التكلفة والهامش المتوقع.'),
      ),
      h('div.qd-row-actions', {},
        tab === 'reorder' && canOrder && rows.length
          ? h('button.qd-btn-primary', { type: 'button', on: { click: createRequisitionFromDeficits } }, '+ إنشاء طلب شراء من النواقص')
          : null,
        canCatalog ? h('button.qd-btn-ghost', { type: 'button', on: { click: () => openLimitsDialog() } }, 'تعيين حد إعادة الطلب') : null,
        rows.length ? h('button.qd-btn-ghost', { type: 'button', on: { click: exportCsv } }, 'تصدير إكسل') : null,
        rows.length ? h('button.qd-btn-ghost', { type: 'button', on: { click: printCurrent } }, 'طباعة') : null,
      ),
    );
  }

  function tabsBar() {
    const whSel = h('select', { style: 'max-width:190px', on: { change: (e) => { warehouseId = e.target.value; refresh(); } } },
      h('option', { value: '' }, 'كل المخازن'),
      ...warehouses.map((w) => h('option', { value: w.id, selected: warehouseId === w.id }, w.name)),
    );
    const daySel = tab === 'expiry'
      ? h('select', { style: 'max-width:150px', on: { change: (e) => { daysHorizon = e.target.value; refresh(); } } },
          ...[30, 60, 90, 180].map((d) => h('option', { value: String(d), selected: daysHorizon === String(d) }, `خلال ${d} يوماً`)))
      : null;

    return h('div.qd-inv-filters', {},
      ...[
        ['reorder', 'إعادة الطلب والنواقص'],
        ['expiry', 'تنبيهات الصلاحية والدفعات'],
        ['valuation', 'تقييم المخزون والهامش'],
      ].map(([k, lbl]) => h(`button.qd-inv-fchip${tab === k ? '.qd-on' : ''}`, {
        type: 'button', 'data-tab': k, on: { click: () => { tab = k; refresh(); } },
      }, lbl)),
      h('div', { style: 'margin-inline-start:auto;display:flex;gap:8px;flex-wrap:wrap' }, whSel, daySel),
    );
  }

  function render() {
    let content;
    if (tab === 'reorder') content = renderReorder();
    else if (tab === 'expiry') content = renderExpiry();
    else content = renderValuation();
    mount(page, [header(), tabsBar(), content]);
  }

  function renderReorder() {
    const COLS = [
      { key: 'product', label: 'الصنف / المتغير' },
      { key: 'sku', label: 'رمز الصنف' },
      { key: 'warehouse', label: 'المخزن' },
      { key: 'on_hand', label: 'الرصيد الحالي', num: true },
      { key: 'min_stock', label: 'حد الطلب', num: true },
      { key: 'deficit', label: 'العجز', num: true },
      { key: 'suggested', label: 'الكمية المقترحة', num: true },
    ];
    const vis = COLS.filter((c) => !hiddenReorderCols.has(c.key));
    const colPanel = columnTogglePanel(COLS, hiddenReorderCols, render);

    if (!rows.length) {
      return h('div', {}, colPanel, h('div.qd-card', {}, h('p.qd-muted', {}, 'لا توجد أصناف تحت حد إعادة الطلب حالياً. استخدم زر «تعيين حد إعادة الطلب» لتفعيل المراقبة على أي صنف.')));
    }
    return h('div', {}, colPanel,
      h('div.qd-card.qd-table-wrap', {},
        h('table.qd-table', {},
          h('thead', {}, h('tr', {},
            ...vis.map((c) => h(c.num ? 'th.qd-num' : 'th', {}, c.label)),
            canCatalog ? h('th', {}, 'تعديل') : null,
          )),
          h('tbody', {}, ...rows.map((r) => h('tr.qd-drill-row', {
            title: 'انقر مرتين لفتح حركات الصنف',
            on: { dblclick: () => { if (r.variant_id) window.location.hash = `#/inventory/movements?variant=${r.variant_id}`; } },
          },
            ...vis.map((c) => {
              if (c.key === 'product') return h('td', {}, h('strong', {}, r.product_name), r.variant_label ? h('span.qd-muted', {}, ` — ${r.variant_label}`) : null);
              if (c.key === 'sku') return h('td', { dir: 'ltr' }, r.sku || '—');
              if (c.key === 'warehouse') return h('td', {}, r.warehouse_name);
              if (c.key === 'on_hand') return h('td.qd-num', {}, qty(r.on_hand));
              if (c.key === 'min_stock') return h('td.qd-num', {}, qty(r.min_stock));
              if (c.key === 'deficit') return h('td.qd-num', {}, h('span.qd-chip.qd-chip-danger', {}, qty(r.deficit)));
              return h('td.qd-num', {}, h('strong', {}, qty(r.suggested_order)));
            }),
            canCatalog ? h('td', {}, h('button.qd-btn-ghost', { type: 'button', on: { click: (ev) => { ev.stopPropagation(); openLimitsDialog(r.variant_id, r.min_stock, r.max_stock); } } }, 'تعديل الحد')) : null,
          ))),
        ),
      ),
      h('p.qd-muted.qd-inv-note', {}, 'تلميح: انقر مرتين على أي صنف لفتح حركاته المخزنية، أو اضغط «+ إنشاء طلب شراء من النواقص» لتوليد طلب شراء فوري.'),
    );
  }

  function renderExpiry() {
    if (!rows.length) {
      return h('div.qd-card', {}, h('p.qd-muted', {}, `لا توجد دفعات منتهية أو قريبة من الانتهاء خلال ${daysHorizon} يوماً.`));
    }
    return h('div.qd-card.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'رقم الدفعة'),
          h('th', {}, 'الصنف'),
          h('th', {}, 'المخزن'),
          h('th', {}, 'تاريخ الانتهاء'),
          h('th.qd-num', {}, 'الأيام المتبقية'),
          h('th.qd-num', {}, 'الرصيد'),
          h('th', {}, 'الحالة'),
        )),
        h('tbody', {}, ...rows.map((r) => h('tr', {},
          h('td', { dir: 'ltr' }, h('strong', {}, r.lot_no)),
          h('td', {}, r.product_name + (r.variant_label ? ` — ${r.variant_label}` : '')),
          h('td', {}, r.warehouse_name),
          h('td', { dir: 'ltr' }, String(r.expiry_date || '').slice(0, 10)),
          h('td.qd-num', {}, String(r.days_left)),
          h('td.qd-num', {}, qty(r.on_hand)),
          h('td', {}, h(`span.qd-chip.${r.expiry_status === 'expired' ? 'qd-chip-danger' : 'qd-chip-warn'}`, {},
            r.expiry_status === 'expired' ? 'منتهي الصلاحية' : 'قريب الانتهاء')),
        ))),
      ),
    );
  }

  function renderValuation() {
    const totCost = rows.reduce((a, r) => a + Number(r.stock_value || 0), 0);
    const totRetail = rows.reduce((a, r) => a + Number(r.retail_value || 0), 0);
    const totMargin = rows.reduce((a, r) => a + Number(r.expected_margin || 0), 0);
    const kpis = h('div.qd-kpi-strip', {},
      h('div.qd-kpi-box', {}, h('small', {}, 'إجمالي تكلفة المخزون'), h('strong', { dir: 'ltr' }, money(totCost))),
      h('div.qd-kpi-box', {}, h('small', {}, 'القيمة البيعية المتوقعة'), h('strong', { dir: 'ltr' }, money(totRetail))),
      h('div.qd-kpi-box', {}, h('small', {}, 'الهامش المتوقع'), h('strong', { dir: 'ltr' }, money(totMargin))),
    );

    const COLS = [
      { key: 'product', label: 'الصنف' },
      { key: 'warehouse', label: 'المخزن' },
      { key: 'on_hand', label: 'الكمية', num: true },
      { key: 'unit_cost', label: 'متوسط التكلفة', num: true },
      { key: 'stock_value', label: 'قيمة المخزون', num: true },
      { key: 'sale_price', label: 'سعر البيع', num: true },
      { key: 'expected_margin', label: 'الهامش المتوقع', num: true },
    ];
    const vis = COLS.filter((c) => !hiddenValCols.has(c.key));
    const colPanel = columnTogglePanel(COLS, hiddenValCols, render);

    if (!rows.length) {
      return h('div', {}, kpis, colPanel, h('div.qd-card', {}, h('p.qd-muted', {}, 'لا توجد أرصدة مخزون موجبة للتقييم حالياً.')));
    }
    return h('div', {}, kpis, colPanel,
      h('div.qd-card.qd-table-wrap', {},
        h('table.qd-table', {},
          h('thead', {}, h('tr', {}, ...vis.map((c) => h(c.num ? 'th.qd-num' : 'th', {}, c.label)))),
          h('tbody', {}, ...rows.map((r) => h('tr.qd-drill-row', {
            title: 'انقر مرتين لفتح حركات هذا الصنف',
            on: { dblclick: () => { if (r.variant_id) window.location.hash = `#/inventory/movements?variant=${r.variant_id}`; } },
          }, ...vis.map((c) => {
            if (c.key === 'product') return h('td', {}, h('strong', {}, r.product_name), r.variant_label ? h('span.qd-muted', {}, ` — ${r.variant_label}`) : null);
            if (c.key === 'warehouse') return h('td', {}, r.warehouse_name);
            if (c.key === 'on_hand') return h('td.qd-num', {}, qty(r.on_hand));
            if (c.key === 'unit_cost') return h('td.qd-num', {}, money(r.unit_cost));
            if (c.key === 'stock_value') return h('td.qd-num', {}, h('strong', {}, money(r.stock_value)));
            if (c.key === 'sale_price') return h('td.qd-num', {}, money(r.sale_price));
            return h('td.qd-num', {}, money(r.expected_margin));
          })))),
        ),
      ),
      h('p.qd-muted.qd-inv-note', {}, 'تلميح: انقر مرتين على أي صنف للانتقال مباشرة إلى بطاقة حركاته المخزنية.'),
    );
  }

  async function openLimitsDialog(preVariant = '', preMin = '10', preMax = '50') {
    if (!variants.length) variants = await loadVariantsLite();
    const errEl = h('div');
    const varSel = h('select', {}, ...variants.map((v) => h('option', { value: v.id, selected: preVariant === v.id }, v.label)));
    const minIn = h('input', { type: 'number', step: '0.001', min: '0', value: String(preMin ?? 10) });
    const maxIn = h('input', { type: 'number', step: '0.001', min: '0', value: preMax != null ? String(preMax) : '' });

    showModal({
      title: 'تعيين حد إعادة الطلب والحد الأقصى',
      body: h('div', {},
        errEl,
        h('label.qd-field', {}, h('span', {}, 'الصنف / المتغير *'), varSel),
        h('div.qd-filters-row', {},
          h('label.qd-field', {}, h('span', {}, 'الحد الأدنى (حد إعادة الطلب) *'), minIn),
          h('label.qd-field', {}, h('span', {}, 'الحد الأقصى (اختياري)'), maxIn),
        ),
      ),
      actions: (close) => [
        h('button.qd-btn-ghost', { type: 'button', on: { click: () => close() } }, 'إلغاء'),
        h('button.qd-btn-primary', {
          type: 'button',
          on: {
            click: async () => {
              mount(errEl, []);
              try {
                const payload = { variant: varSel.value, min_stock: num(minIn.value) || 0 };
                if (maxIn.value.trim() !== '') payload.max_stock = num(maxIn.value);
                await runCmd('catalog.set_stock_limits', payload);
                close();
                toast('تم حفظ حدود إعادة الطلب بنجاح', 'success');
                tab = 'reorder';
                await refresh();
              } catch (e) {
                mount(errEl, errorBox(e));
              }
            },
          },
        }, 'حفظ الحدود'),
      ],
    });
  }

  function exportCsv() {
    if (tab === 'reorder') {
      downloadCsv('stock-reorder.csv', [companyName(), 'إعادة الطلب والنواقص'],
        ['الصنف', 'المتغير', 'رمز الصنف', 'المخزن', 'الرصيد', 'حد الطلب', 'العجز', 'المقترح للطلب'],
        rows.map((r) => [r.product_name, r.variant_label, r.sku, r.warehouse_name, r.on_hand, r.min_stock, r.deficit, r.suggested_order]));
    } else if (tab === 'expiry') {
      downloadCsv('stock-expiry.csv', [companyName(), 'تنبيهات الصلاحية'],
        ['الدفعة', 'الصنف', 'المخزن', 'الانتهاء', 'الأيام المتبقية', 'الرصيد', 'الحالة'],
        rows.map((r) => [r.lot_no, r.product_name, r.warehouse_name, String(r.expiry_date || '').slice(0, 10), r.days_left, r.on_hand, r.expiry_status]));
    } else {
      downloadCsv('stock-valuation-ias2.csv', [companyName(), 'تقييم المخزون'],
        ['الصنف', 'المتغير', 'المخزن', 'الكمية', 'متوسط التكلفة', 'قيمة المخزون', 'سعر البيع', 'الهامش المتوقع'],
        rows.map((r) => [r.product_name, r.variant_label, r.warehouse_name, r.on_hand, r.unit_cost, r.stock_value, r.sale_price, r.expected_margin]));
    }
  }

  function printCurrent() {
    const tbl = page.querySelector('table.qd-table');
    if (!tbl) return;
    const titles = {
      reorder: 'تقرير إعادة الطلب ونواقص المخزون',
      expiry: `تقرير تنبيهات الصلاحية (خلال ${daysHorizon} يوماً)`,
      valuation: 'تقرير تقييم المخزون والهامش المتوقع',
    };
    printReport({
      title: titles[tab] || 'تقرير المخزون',
      period: today(),
      scope: companyName(),
      table: tbl.cloneNode(true),
      wide: true,
    });
  }

  refresh();
});
