// مكوّن اختيار الأصناف الموحّد الاحترافي (الدفعة 31):
// - جدول بيانات شجري عريض يعرض الأصناف ومتغيراتها بأسمائها وأسعارها وأرصدتها وكمياتها المستقلة.
// - اختيار متعدد للمتغيرات من نفس الصنف أو من عدة أصناف بضغطة واحدة (بلا نوافذ فرعية متكررة).
// - فلاتر خادم كاملة: البحث المرتّب بالأهمية، المخزن، الرصيد، الفئة الشجرية، البراند، المتغيرات/السمات، الحقول المخصصة، التتبع.
// - pickVariantsDialog: نافذة اختيار متغير أو أكثر عند الاختيار من البحث السريع في الفواتير.
// - positionFloatingMenu: تعويم قائمة الاقتراحات فوق الجدول لمنع القصّ والـ scrollbar الداخلي.
import { h, mount } from '../dom.js';
import { list, command } from '../api.js';
import { openDialog } from './dialog.js';
import { toast } from './toast.js';
import { money } from '../format.js';
import { base, loadAll, qty, num, trackingChip } from '../pages/inventory-common.js';

let cache = null;
async function lookups() {
  if (!cache) {
    const [categories, brands, warehouses, attributes, customFields] = await Promise.all([
      loadAll('/categories').catch(() => []),
      loadAll('/brands').catch(() => []),
      loadAll('/warehouses').catch(() => []),
      loadAll('/attributes').catch(() => []),
      loadAll('/item-fields').catch(() => []),
    ]);
    cache = {
      categories: categories.filter((c) => c.status === 'active').sort((a, b) => String(a.code).localeCompare(String(b.code))),
      brands: brands.filter((b) => b.status !== 'inactive').sort((a, b) => a.name.localeCompare(b.name, 'ar')),
      warehouses: warehouses.filter((w) => w.status !== 'inactive').sort((a, b) => String(a.code || '').localeCompare(String(b.code || ''))),
      attributes: attributes.filter((a) => (a.values || []).length > 0).sort((a, b) => String(a.name).localeCompare(String(b.name), 'ar')),
      customFields: customFields.filter((f) => f.status === 'active').sort((a, b) => (a.position || 0) - (b.position || 0)),
    };
  }
  return cache;
}
export function forgetLookups() { cache = null; }

/** الفلاتر كاستعلام: f = { q, category, brand, tracking, stock, le, warehouse, attr_value, field, field_q }. */
export function itemsQuery(f) {
  const p = new URLSearchParams();
  for (const k of ['q', 'category', 'brand', 'tracking', 'warehouse', 'attr_value', 'field']) {
    if (f[k]) p.set(k, f[k]);
  }
  if (f.field && f.field_q) p.set('field_q', f.field_q);
  if (f.warehouse && f.stock) {
    p.set('stock', f.stock);
    if (f.stock === 'le') p.set('le', String(Number.isFinite(f.le) ? f.le : 0));
  }
  const s = p.toString();
  return `${base()}/items${s ? `?${s}` : ''}`;
}

/** تعويم قائمة الاقتراحات .qd-inv-acmenu فوق الجدول لمنع قصّها بـ overflow:auto. */
export function positionFloatingMenu(anchor, menu) {
  if (!anchor || !menu || menu.hidden || !anchor.isConnected) return;
  const r = anchor.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(Math.max(r.width, 320), vw - 24);
  const spaceBelow = vh - r.bottom - 12;
  const openUp = spaceBelow < 180 && r.top > spaceBelow;
  let left = r.right - w;
  if (left < 12) left = 12;
  if (left + w > vw - 12) left = Math.max(12, vw - w - 12);
  menu.style.position = 'fixed';
  menu.style.left = `${Math.round(left)}px`;
  menu.style.right = 'auto';
  menu.style.width = `${Math.round(w)}px`;
  menu.style.zIndex = '950';
  if (openUp) {
    menu.style.top = 'auto';
    menu.style.bottom = `${Math.round(vh - r.top + 4)}px`;
    menu.style.maxHeight = `${Math.min(300, Math.max(120, Math.round(r.top - 16)))}px`;
  } else {
    menu.style.bottom = 'auto';
    menu.style.top = `${Math.round(r.bottom + 4)}px`;
    menu.style.maxHeight = `${Math.min(300, Math.max(120, Math.round(spaceBelow)))}px`;
  }
}

/**
 * شريط الفلاتر الموحّد. تستعمله صفحة الأصناف ونافذة منتقي الأصناف.
 */
export function itemFilters(f, onChange, {
  warehouses = null,
  withSearch = true,
  withTracking = true,
  withAttributes = false,
  withCustomFields = false,
  withWarehousePicker = false,
  onPending = null,
  onReset = null,
} = {}) {
  const bar = h('div.qd-pick-filters');
  const fire = () => onChange({ ...f });
  let timer = null;
  let cfTimer = null;

  const draw = async () => {
    const lk = await lookups();
    const whList = warehouses || (withWarehousePicker ? lk.warehouses : null);
    const sel = (label, value, options, onSet) => h('label.qd-inv-field.qd-pick-f', {}, h('span', {}, label),
      h('select', { on: { change: (e) => { onSet(e.target.value); fire(); } } },
        ...options.map(([v, t]) => h('option', { value: v, selected: value === v }, t))));

    const le = h('input.qd-inv-num', {
      inputmode: 'numeric', dir: 'ltr',
      value: Number.isFinite(f.le) ? String(f.le) : '5',
      'aria-label': 'حتى كمية',
      hidden: f.stock !== 'le',
      on: { change: (e) => { f.le = num(e.target.value); fire(); } },
    });

    const attrSel = withAttributes && lk.attributes.length ? h('label.qd-inv-field.qd-pick-f', {}, h('span', {}, 'المتغير / السمة'),
      h('select', { 'aria-label': 'فلتر المتغير أو السمة', on: { change: (e) => { f.attr_value = e.target.value; fire(); } } },
        h('option', { value: '', selected: !f.attr_value }, 'كل المتغيرات'),
        ...lk.attributes.map((a) => h('optgroup', { label: a.name },
          ...(a.values || []).map((v) => h('option', { value: v.id, selected: f.attr_value === v.id }, `${a.name}: ${v.value}`)))))) : null;

    const cfValIn = withCustomFields && lk.customFields.length ? h('input', {
      value: f.field_q || '',
      placeholder: 'قيمة الحقل…',
      'aria-label': 'قيمة الحقل المخصص',
      hidden: !f.field,
      on: { input: (e) => { onPending?.(); clearTimeout(cfTimer); cfTimer = setTimeout(() => { f.field_q = e.target.value.trim(); fire(); }, 250); } },
    }) : null;

    const cfWrap = withCustomFields && lk.customFields.length ? h('div.qd-pick-cf', {},
      sel('حقل مخصص', f.field || '', [['', 'كل الحقول'], ...lk.customFields.map((cf) => [cf.id, cf.name])], (v) => {
        f.field = v;
        if (!v) f.field_q = '';
        if (cfValIn) { cfValIn.hidden = !v; if (!v) cfValIn.value = ''; }
      }),
      cfValIn) : null;

    const hasActive = Boolean(f.q || f.category || f.brand || f.tracking || f.stock || f.attr_value || f.field);

    mount(bar, [
      withSearch ? h('label.qd-inv-field.qd-pick-q', {}, h('span', {}, 'بحث فوري'),
        h('input', {
          value: f.q || '',
          placeholder: 'ابحث بالاسم أو الرمز أو SKU المتغير أو الباركود…',
          autocomplete: 'off',
          on: { input: (e) => { onPending?.(); clearTimeout(timer); timer = setTimeout(() => { f.q = e.target.value.trim(); fire(); }, 220); } },
        })) : null,
      sel('الفئة', f.category || '', [['', 'كل الفئات'], ...lk.categories.map((c) => [c.code, `${'· '.repeat(Math.max(0, (c.depth || 1) - 1))}${c.name}`])], (v) => { f.category = v; }),
      sel('البراند', f.brand || '', [['', 'كل البراندات'], ['none', 'بلا براند'], ...lk.brands.map((b) => [b.id, b.name])], (v) => { f.brand = v; }),
      whList ? sel('المخزن', f.warehouse || '', [['', 'كل المخازن'], ...whList.map((w) => [w.id, w.name])], (v) => { f.warehouse = v; if (!v) f.stock = ''; draw(); }) : null,
      f.warehouse ? h('div.qd-pick-stock', {},
        sel('الرصيد', f.stock || '', [['', 'الكل'], ['in', 'متوفر'], ['out', 'نفد'], ['le', 'حتى حد']], (v) => {
          f.stock = v;
          le.hidden = v !== 'le';
          if (v === 'le' && !Number.isFinite(f.le)) f.le = 5;
        }), le) : null,
      !withTracking ? null : sel('التتبع', f.tracking || '', [['', 'الكل'], ['none', 'عادي'], ['lot', 'دفعة'], ['serial', 'سيريال']], (v) => { f.tracking = v; }),
      attrSel,
      cfWrap,
      onReset && hasActive ? h('div.qd-pick-reset', {},
        h('button.qd-link-btn', { type: 'button', on: { click: () => { onReset(); draw(); } } }, 'مسح الفلاتر')) : null,
    ]);
  };
  draw();
  return bar;
}

/**
 * نافذة جدول اختيار متغير أو أكثر لصنف واحد (عند اختيار الصنف من البحث السريع في سطر الفاتورة).
 * تعيد مصفوفة [{ item, variant, qty }] أو [] عند الإلغاء.
 */
export async function pickVariantsDialog(item, { warehouse = null, withQty = true } = {}) {
  const vs = (item.variants || []).filter((v) => v.status !== 'inactive');

  // فحص إمكانية عرض مصفوفة المتغيرات ثنائية الأبعاد (Odoo Order Grid Entry: سمتان × قيمهما)
  const rawOpts = (item.options || []).filter((o) => Array.isArray(o.values) && o.values.length > 0);
  let gridMeta = null;
  if (rawOpts.length === 2) {
    const [optR, optC] = rawOpts;
    const isDynamic = optR.creation_mode === 'dynamically' || optC.creation_mode === 'dynamically';
    const usedIds = new Set(vs.flatMap((v) => v.values || []));
    const rVals = optR.creation_mode === 'dynamically' ? optR.values : optR.values.filter((val) => usedIds.has(val.id));
    const cVals = optC.creation_mode === 'dynamically' ? optC.values : optC.values.filter((val) => usedIds.has(val.id));
    const cellMap = new Map();
    for (const v of vs) {
      const vset = new Set(v.values || []);
      const rv = rVals.find((x) => vset.has(x.id));
      const cv = cVals.find((x) => vset.has(x.id));
      if (rv && cv) cellMap.set(`${rv.id}|${cv.id}`, v);
    }
    if (rVals.length > 0 && cVals.length > 0 && (cellMap.size > 0 || isDynamic)) {
      gridMeta = { optR, optC, rVals, cVals, cellMap, isDynamic };
    }
  }

  const hasUncreatedDynamicCells = Boolean(gridMeta?.isDynamic && (gridMeta.rVals.length * gridMeta.cVals.length) > gridMeta.cellMap.size);
  if (vs.length <= 1 && !hasUncreatedDynamicCells) {
    return vs[0] ? [{ item, variant: vs[0], qty: withQty ? 1 : null }] : [];
  }

  const balMap = new Map();
  for (const b of (item.balances || [])) {
    if (warehouse && b.warehouse !== warehouse) continue;
    balMap.set(b.variant, (balMap.get(b.variant) || 0) + Number(b.onHand || 0));
  }

  const chosen = new Map(); // variant.id => { variant, qty }
  const picked = await openDialog((panel, close) => {
    panel.classList.add('qd-pick-dialog');
    let mode = gridMeta ? 'grid' : 'table';
    const searchIn = h('input', { placeholder: 'تصفية المتغيرات بالاسم أو SKU أو الباركود…', autocomplete: 'off' });
    const searchWrap = h('div.qd-pick-vsearch', {}, searchIn);
    const countEl = h('span.qd-muted');
    const submitBtn = h('button.qd-btn-primary', { type: 'button', on: { click: () => close([...chosen.values()]) } }, 'إدراج المختار');
    const bodyWrap = h('div.qd-table-wrap.qd-pick-twrap');
    let q = '';

    const visible = () => {
      const t = q.trim().toLowerCase();
      if (!t) return vs;
      return vs.filter((v) => `${v.label || ''} ${v.sku || ''} ${(v.barcodes || []).map((b) => b.barcode).join(' ')}`.toLowerCase().includes(t));
    };

    const paintCount = () => {
      const sumQ = [...chosen.values()].reduce((acc, x) => acc + (Number.isFinite(x.qty) ? x.qty : 0), 0);
      countEl.textContent = withQty
        ? `${chosen.size} متغير مختار · الإجمالي ${qty(sumQ)} ${item.base_unit || ''}`
        : `${chosen.size} متغير مختار`;
      submitBtn.textContent = chosen.size ? `إدراج المختار (${chosen.size})` : 'إدراج المختار';
    };

    const modeGridBtn = gridMeta ? h('button.qd-btn-secondary', {
      type: 'button',
      on: { click: () => { mode = 'grid'; paintBody(); } },
    }, 'مصفوفة') : null;
    const modeTableBtn = gridMeta ? h('button.qd-btn-secondary', {
      type: 'button',
      on: { click: () => { mode = 'table'; paintBody(); } },
    }, 'جدول') : null;

    const selAllBtn = h('button.qd-btn-secondary', {
      type: 'button',
      on: {
        click: () => {
          if (mode === 'grid') {
            chosen.clear();
            paintBody(); paintCount();
            return;
          }
          const rows = visible();
          const allOn = rows.length > 0 && rows.every((v) => chosen.has(v.id));
          if (allOn) rows.forEach((v) => chosen.delete(v.id));
          else rows.forEach((v) => { if (!chosen.has(v.id)) chosen.set(v.id, { variant: v, qty: 1 }); });
          paintBody(); paintCount();
        },
      },
    }, 'تحديد / إلغاء الكل');

    const paintGrid = () => {
      const { optR, optC, rVals, cVals, cellMap } = gridMeta;
      const rowTotEls = new Map();
      const colTotEls = new Map();
      const grandEl = h('td.qd-vgrid-grand', { dir: 'ltr' }, '0');

      const recalcTotals = () => {
        let grand = 0;
        const colSums = new Map(cVals.map((c) => [c.id, 0]));
        for (const r of rVals) {
          let rSum = 0;
          for (const c of cVals) {
            const key = `${r.id}|${c.id}`;
            const v = cellMap.get(key);
            const ck = v ? v.id : `dyn:${key}`;
            if (!chosen.has(ck)) continue;
            const qv = withQty ? Number(chosen.get(ck).qty || 0) : 1;
            rSum += qv;
            colSums.set(c.id, colSums.get(c.id) + qv);
            grand += qv;
          }
          const rEl = rowTotEls.get(r.id);
          if (rEl) rEl.textContent = qty(rSum);
        }
        for (const c of cVals) {
          const cEl = colTotEls.get(c.id);
          if (cEl) cEl.textContent = qty(colSums.get(c.id) || 0);
        }
        grandEl.textContent = qty(grand);
        paintCount();
      };

      const trs = rVals.map((r) => {
        const rTot = h('td.qd-vgrid-tot', { dir: 'ltr' }, '0');
        rowTotEls.set(r.id, rTot);
        return h('tr', {},
          h('th.qd-vgrid-rhead', { scope: 'row' }, r.value),
          ...cVals.map((c) => {
            const key = `${r.id}|${c.id}`;
            const v = cellMap.get(key);
            if (!v && !gridMeta.isDynamic) return h('td.qd-vgrid-na', {}, '—');
            const ck = v ? v.id : `dyn:${key}`;
            const on = chosen.has(ck);
            const oh = v ? (balMap.get(v.id) || 0) : 0;
            const cell = h(`td.qd-vgrid-cell${on ? '.qd-vgrid-has' : ''}${!v ? '.qd-vgrid-dyn' : ''}`);
            const makeEntry = (qVal) => (v ? { variant: v, qty: qVal } : { dynamicValues: [r.id, c.id], qty: qVal });
            if (withQty) {
              const inp = h('input.qd-inv-num.qd-vgrid-in', {
                inputmode: 'decimal', dir: 'ltr', placeholder: '0',
                value: on ? String(chosen.get(ck).qty) : '',
                'aria-label': `كمية ${r.value} / ${c.value}`,
                on: {
                  input: (e) => {
                    const n = num(e.target.value);
                    if (Number.isFinite(n) && n > 0) {
                      chosen.set(ck, makeEntry(n));
                      cell.classList.add('qd-vgrid-has');
                    } else {
                      chosen.delete(ck);
                      cell.classList.remove('qd-vgrid-has');
                    }
                    recalcTotals();
                  },
                },
              });
              mount(cell, [inp, h('div.qd-vgrid-oh', {}, v ? `رصيد: ${qty(oh)}` : 'يُنشأ تلقائياً')]);
            } else {
              const cb = h('input', {
                type: 'checkbox', checked: on,
                'aria-label': `اختيار ${r.value} / ${c.value}`,
                on: {
                  change: (e) => {
                    if (e.target.checked) { chosen.set(ck, makeEntry(1)); cell.classList.add('qd-vgrid-has'); }
                    else { chosen.delete(ck); cell.classList.remove('qd-vgrid-has'); }
                    recalcTotals();
                  },
                },
              });
              mount(cell, [cb, h('div.qd-vgrid-oh', {}, v ? qty(oh) : 'تلقائي')]);
            }
            return cell;
          }),
          rTot);
      });

      const footCells = cVals.map((c) => {
        const el = h('td.qd-vgrid-tot', { dir: 'ltr' }, '0');
        colTotEls.set(c.id, el);
        return el;
      });

      mount(bodyWrap, h('table.qd-table.qd-vgrid-table', {},
        h('thead', {}, h('tr', {},
          h('th.qd-vgrid-corner', {}, `${optR.name} \\ ${optC.name}`),
          ...cVals.map((c) => h('th.qd-vgrid-chead', {}, c.value)),
          h('th.qd-vgrid-chead', {}, 'المجموع'))),
        h('tbody', {}, ...trs),
        h('tfoot', {}, h('tr', {},
          h('th.qd-vgrid-rhead', {}, 'الإجمالي'),
          ...footCells,
          grandEl))));
      recalcTotals();
      const firstIn = bodyWrap.querySelector('input.qd-vgrid-in');
      if (firstIn) setTimeout(() => firstIn.focus(), 30);
    };

    const paintTable = () => {
      const rows = visible();
      const tbody = h('tbody', {}, ...(rows.length ? rows.map((v) => {
        const on = chosen.has(v.id);
        const oh = balMap.get(v.id) || 0;
        const bc = (v.barcodes || [])[0]?.barcode || '';
        let tr = null;
        let cb = null;
        const qIn = h('input.qd-inv-num', {
          inputmode: 'decimal', dir: 'ltr',
          value: on ? String(chosen.get(v.id).qty) : '1',
          'aria-label': `كمية ${v.label || v.sku || item.name}`,
          on: {
            input: (e) => {
              const n = num(e.target.value);
              if (Number.isFinite(n) && n > 0) {
                chosen.set(v.id, { variant: v, qty: n });
                if (cb) cb.checked = true;
                if (tr) tr.classList.add('qd-pick-selected');
              } else if (chosen.has(v.id)) {
                chosen.get(v.id).qty = 1;
              }
              paintCount();
            },
          },
        });
        cb = h('input', {
          type: 'checkbox', checked: on,
          'aria-label': `اختيار ${v.label || v.sku || ''}`,
          on: {
            change: (e) => {
              if (e.target.checked) chosen.set(v.id, { variant: v, qty: num(qIn.value) || 1 });
              else chosen.delete(v.id);
              if (tr) tr.classList.toggle('qd-pick-selected', e.target.checked);
              paintCount();
            },
          },
        });
        tr = h(`tr${on ? '.qd-pick-selected' : ''}`, {},
          h('td.qd-pick-c-cb', {}, cb),
          h('td.qd-code', { dir: 'ltr' }, v.sku || '—'),
          h('td', {}, h('b', {}, v.label || v.sku || 'متغير'), bc ? h('div.qd-muted.qd-inv-sub', { dir: 'ltr' }, bc) : null),
          h('td.qd-pick-oh', {}, `${qty(oh)} ${item.base_unit}`),
          h('td.qd-num', { dir: 'ltr' }, v.price != null ? money(v.price) : '—'),
          withQty ? h('td.qd-pick-c-qty', {}, qIn) : null);
        return tr;
      }) : [h('tr', {}, h('td.qd-muted', { colspan: withQty ? 6 : 5 }, 'لا متغيرات مطابقة.'))]));

      mount(bodyWrap, h('table.qd-table.qd-pick-table', {},
        h('thead', {}, h('tr', {},
          h('th.qd-pick-c-cb', {}, ''),
          h('th', {}, 'الرمز (SKU)'),
          h('th', {}, 'المتغير'),
          h('th', {}, 'الرصيد'),
          h('th', {}, 'السعر'),
          withQty ? h('th.qd-pick-c-qty', {}, 'الكمية') : null)),
        tbody));
    };

    const paintBody = () => {
      if (modeGridBtn && modeTableBtn) {
        modeGridBtn.classList.toggle('is-active', mode === 'grid');
        modeTableBtn.classList.toggle('is-active', mode === 'table');
      }
      searchWrap.hidden = mode === 'grid' || vs.length <= 5;
      selAllBtn.textContent = mode === 'grid' ? 'مسح الكميات' : 'تحديد / إلغاء الكل';
      if (mode === 'grid' && gridMeta) paintGrid();
      else paintTable();
    };

    searchIn.addEventListener('input', () => { q = searchIn.value; if (mode === 'table') paintTable(); });

    mount(panel, [
      h('div.qd-pick-head', {},
        h('div', {}, h('h2', {}, `متغيرات «${item.name}»`),
          h('div.qd-muted.qd-inv-sub', {}, h('span.qd-code', { dir: 'ltr' }, item.code || ''), ` · ${vs.length} متغير`,
            gridMeta ? ` · ${gridMeta.optR.name} × ${gridMeta.optC.name}` : '')),
        h('div.qd-pick-mode', {},
          modeGridBtn, modeTableBtn, selAllBtn)),
      searchWrap,
      bodyWrap,
      h('div.qd-modal-actions.qd-pick-foot', {},
        countEl,
        h('div.qd-pick-foot-btns', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: () => close([]) } }, 'إلغاء'),
          submitBtn)),
    ]);
    paintBody();
    paintCount();
  });

  if (!picked?.length) return [];
  const dynPicks = picked.filter((x) => x.dynamicValues && !x.variant);
  let resolvedItem = item;
  const createdMap = new Map();
  if (dynPicks.length) {
    for (const dp of dynPicks) {
      const r = await command(`${base()}/commands/catalog.ensure_variant`, { product: item.id, values: dp.dynamicValues }, { intent: `catalog.ensure_variant:${item.id}:${dp.dynamicValues.join(',')}` });
      if (!r.ok) { toast(r.error?.message || 'تعذر إنشاء المتغير الديناميكي.', { kind: 'error' }); continue; }
      const vid = (r.result?.result || r.result)?.id;
      if (vid) createdMap.set(dp.dynamicValues.join('|'), vid);
    }
    if (createdMap.size) {
      resolvedItem = await list(`${base()}/items/${item.id}`).catch(() => item);
    }
  }
  const out = [];
  for (const entry of picked) {
    let v = entry.variant;
    if (!v && entry.dynamicValues) {
      const vid = createdMap.get(entry.dynamicValues.join('|'));
      v = (resolvedItem.variants || []).find((x) => x.id === vid);
    }
    if (v) out.push({ item: resolvedItem, variant: v, qty: withQty ? (Number.isFinite(entry.qty) && entry.qty > 0 ? entry.qty : 1) : null });
  }
  return out;
}

export async function pickItems({ title = 'اختيار أصناف', warehouse = null, withQty = true, stockOnly = false, exclude = [] } = {}) {
  const f = {
    q: '', category: '', brand: '', tracking: '',
    warehouse: warehouse || '',
    stock: stockOnly && warehouse ? 'in' : '',
    le: 5,
    attr_value: '', field: '', field_q: '',
  };
  // chosen: variantId => { productId, variantId, qty }
  const chosen = new Map();
  const expanded = new Set(); // product.id للمنتجات المفتوحة شجرياً
  const lk = await lookups();
  const cfCols = new Set(lk.customFields.filter((cf) => cf.invoice_column).map((cf) => cf.id));

  const picked = await openDialog((panel, close) => {
    panel.classList.add('qd-pick-dialog');
    const tableBox = h('div.qd-table-wrap.qd-pick-twrap');
    const count = h('span.qd-muted');
    const submitBtn = h('button.qd-btn-primary', { type: 'button', on: { click: () => close([...chosen.values()]) } }, 'إدراج المختار');
    const allQty = h('input.qd-inv-num', { inputmode: 'decimal', dir: 'ltr', value: '1', 'aria-label': 'كمية للكل' });
    const colsPanel = h('div.qd-col-panel', { hidden: true });

    let rows = [];
    let next = null;
    let ctl = null;
    let seq = 0;

    const allBtn = h('button.qd-btn-secondary', { type: 'button', disabled: true, on: { click: () => selectAll() } }, 'تحديد الكل الظاهر');
    const expandAllBtn = h('button.qd-btn-secondary', { type: 'button', disabled: true, on: { click: () => toggleExpandAll() } }, 'توسيع المتغيرات');
    const pending = () => { allBtn.disabled = true; expandAllBtn.disabled = true; };

    const paintCount = () => {
      count.textContent = `${chosen.size} مختار`;
      submitBtn.textContent = chosen.size ? `إدراج المختار (${chosen.size})` : 'إدراج المختار';
    };

    const visibleVariantsOf = (r) => {
      const listV = Array.isArray(r.variants_list) ? r.variants_list : [];
      if (!f.attr_value) return listV;
      return listV.filter((v) => Array.isArray(v.values) && v.values.includes(f.attr_value));
    };

    const activeCustomFields = () => lk.customFields.filter((cf) => cfCols.has(cf.id));

    const paintColsPanel = () => {
      if (!lk.customFields.length) return;
      mount(colsPanel, [
        h('span.qd-muted', {}, 'أعمدة الحقول المخصصة:'),
        ...lk.customFields.map((cf) => h('label', {},
          h('input', {
            type: 'checkbox', checked: cfCols.has(cf.id),
            on: { change: (e) => { if (e.target.checked) cfCols.add(cf.id); else cfCols.delete(cf.id); paint(); } },
          }), cf.name)),
      ]);
    };

    const buildRows = () => {
      const cfs = activeCustomFields();
      const trs = [];
      for (const r of rows) {
        const vs = visibleVariantsOf(r);
        const isMulti = (r.variants || vs.length) > 1;
        const singleV = !isMulti ? vs[0] : null;
        const qLow = (f.q || '').toLowerCase();
        const isOpen = isMulti && (expanded.has(r.id) || Boolean(f.attr_value) || Boolean(qLow && vs.some((v) => (v.label || '').toLowerCase().includes(qLow) || (v.sku || '').toLowerCase().includes(qLow))));

        if (!isMulti && singleV) {
          const on = chosen.has(singleV.id);
          const unitPrice = singleV.price ?? r.price;
          let tr = null;
          let cb = null;
          const qIn = h('input.qd-inv-num', {
            inputmode: 'decimal', dir: 'ltr',
            value: on ? String(chosen.get(singleV.id).qty) : '1',
            'aria-label': `كمية ${r.name}`,
            hidden: !withQty,
            on: {
              input: (e) => {
                const val = num(e.target.value);
                if (Number.isFinite(val) && val > 0) {
                  chosen.set(singleV.id, { productId: r.id, variantId: singleV.id, qty: val });
                  if (cb) cb.checked = true;
                  if (tr) tr.classList.add('qd-pick-selected');
                } else if (chosen.has(singleV.id)) {
                  chosen.get(singleV.id).qty = 1;
                }
                paintCount();
              },
            },
          });
          cb = h('input', {
            type: 'checkbox', checked: on,
            'aria-label': `اختيار ${r.name}`,
            on: {
              change: (e) => {
                if (e.target.checked) chosen.set(singleV.id, { productId: r.id, variantId: singleV.id, qty: num(qIn.value) || 1 });
                else chosen.delete(singleV.id);
                if (tr) tr.classList.toggle('qd-pick-selected', e.target.checked);
                paintCount();
              },
            },
          });
          tr = h(`tr.qd-pick-tr${on ? '.qd-pick-selected' : ''}`, {},
            h('td.qd-pick-c-cb', {}, cb),
            h('td.qd-code', { dir: 'ltr' }, singleV.sku || r.code || '—'),
            h('td', {},
              h('div.qd-pick-name', {}, h('b', {}, r.name), trackingChip(r.tracking)),
              r.barcode ? h('div.qd-muted.qd-inv-sub', { dir: 'ltr' }, r.barcode) : null),
            h('td.qd-muted', {}, [r.category, r.brand].filter(Boolean).join(' · ') || '—'),
            h('td.qd-pick-oh', {}, `${qty(r.on_hand)} ${r.base_unit}`),
            h('td.qd-num', { dir: 'ltr' }, unitPrice != null ? money(unitPrice) : '—'),
            withQty ? h('td.qd-pick-c-qty', {}, qIn) : null,
            ...cfs.map((cf) => h('td.qd-muted', {}, r.custom_fields?.[cf.id] || '—')));
          trs.push(tr);
          continue;
        }

        // صنف متعدد المتغيرات: صف أب قابل للتوسيع + صفوف شجرية للمتغيرات
        const chosenCount = vs.filter((v) => chosen.has(v.id)).length;
        const allChosen = vs.length > 0 && chosenCount === vs.length;
        const chosenBadge = h('span.qd-pick-vbadge.qd-pick-vbadge-on', { hidden: chosenCount === 0 }, `${chosenCount} مختار`);
        let parentTr = null;
        const parentCb = h('input', {
          type: 'checkbox', checked: allChosen,
          'aria-label': `اختيار كل متغيرات ${r.name}`,
          ref: (el) => { el.indeterminate = chosenCount > 0 && !allChosen; },
          on: {
            change: (e) => {
              const defQ = num(allQty.value) || 1;
              if (e.target.checked) {
                for (const v of vs) if (!chosen.has(v.id)) chosen.set(v.id, { productId: r.id, variantId: v.id, qty: defQ });
                expanded.add(r.id);
              } else {
                for (const v of vs) chosen.delete(v.id);
              }
              paint(); paintCount();
            },
          },
        });
        const syncParentState = () => {
          const cnt = vs.filter((v) => chosen.has(v.id)).length;
          const all = vs.length > 0 && cnt === vs.length;
          parentCb.checked = all;
          parentCb.indeterminate = cnt > 0 && !all;
          chosenBadge.textContent = `${cnt} مختار`;
          chosenBadge.hidden = cnt === 0;
          if (parentTr) parentTr.classList.toggle('qd-pick-selected', cnt > 0);
        };
        const expBtn = h('button.qd-pick-exp', {
          type: 'button',
          'aria-expanded': isOpen ? 'true' : 'false',
          'aria-label': isOpen ? `طي متغيرات ${r.name}` : `عرض متغيرات ${r.name}`,
          on: { click: () => { if (expanded.has(r.id)) expanded.delete(r.id); else expanded.add(r.id); paint(); } },
        }, isOpen ? '▾' : '▸');

        parentTr = h(`tr.qd-pick-tr.qd-pick-parent${chosenCount > 0 ? '.qd-pick-selected' : ''}`, {},
          h('td.qd-pick-c-cb', {}, parentCb),
          h('td.qd-code', { dir: 'ltr' }, r.code || '—'),
          h('td', {},
            h('div.qd-pick-name', {},
              expBtn,
              h('button.qd-pick-titlebtn', { type: 'button', on: { click: () => { if (expanded.has(r.id)) expanded.delete(r.id); else expanded.add(r.id); paint(); } } }, r.name),
              h('span.qd-pick-vbadge', {}, `${vs.length} متغير`),
              h('button.qd-pick-gridbtn', {
                type: 'button',
                title: 'فتح مصفوفة المتغيرات لإدخال الكميات دفعة واحدة',
                on: {
                  click: async () => {
                    try {
                      const full = await list(`${base()}/items/${r.id}`);
                      const res = await pickVariantsDialog(full, { warehouse: f.warehouse || null, withQty });
                      if (res.length) {
                        for (const x of res) chosen.set(x.variant.id, { productId: r.id, variantId: x.variant.id, qty: x.qty || 1 });
                        expanded.add(r.id);
                        paint(); paintCount();
                      }
                    } catch (err) { toast(err.message, { kind: 'error' }); }
                  },
                },
              }, 'مصفوفة'),
              chosenBadge,
              trackingChip(r.tracking))),
          h('td.qd-muted', {}, [r.category, r.brand].filter(Boolean).join(' · ') || '—'),
          h('td.qd-pick-oh', {}, `${qty(r.on_hand)} ${r.base_unit}`),
          h('td.qd-num', { dir: 'ltr' }, r.price != null ? money(r.price) : '—'),
          withQty ? h('td.qd-pick-c-qty.qd-muted', {}, isOpen ? '—' : `${vs.length} شكل`) : null,
          ...cfs.map((cf) => h('td.qd-muted', {}, r.custom_fields?.[cf.id] || '—')));
        trs.push(parentTr);

        if (isOpen) {
          for (const v of vs) {
            const on = chosen.has(v.id);
            let vTr = null;
            let vcb = null;
            const vq = h('input.qd-inv-num', {
              inputmode: 'decimal', dir: 'ltr',
              value: on ? String(chosen.get(v.id).qty) : '1',
              'aria-label': `كمية ${r.name} ${v.label || v.sku || ''}`,
              hidden: !withQty,
              on: {
                input: (e) => {
                  const val = num(e.target.value);
                  if (Number.isFinite(val) && val > 0) {
                    chosen.set(v.id, { productId: r.id, variantId: v.id, qty: val });
                    if (vcb) vcb.checked = true;
                    if (vTr) vTr.classList.add('qd-pick-selected');
                  } else if (chosen.has(v.id)) {
                    chosen.get(v.id).qty = 1;
                  }
                  syncParentState();
                  paintCount();
                },
              },
            });
            vcb = h('input', {
              type: 'checkbox', checked: on,
              'aria-label': `اختيار ${r.name} - ${v.label || v.sku || ''}`,
              on: {
                change: (e) => {
                  if (e.target.checked) chosen.set(v.id, { productId: r.id, variantId: v.id, qty: num(vq.value) || 1 });
                  else chosen.delete(v.id);
                  if (vTr) vTr.classList.toggle('qd-pick-selected', e.target.checked);
                  syncParentState();
                  paintCount();
                },
              },
            });
            vTr = h(`tr.qd-pick-vrow${on ? '.qd-pick-selected' : ''}`, {},
              h('td.qd-pick-c-cb', {}, vcb),
              h('td.qd-code.qd-pick-vsku', { dir: 'ltr' }, v.sku || '—'),
              h('td.qd-pick-vcell', {},
                h('span.qd-pick-branch', { 'aria-hidden': 'true' }, '└'),
                h('div', {},
                  h('span.qd-pick-vlbl', {}, v.label || v.sku || 'متغير'),
                  v.barcode ? h('span.qd-muted.qd-pick-vbc', { dir: 'ltr' }, ` · ${v.barcode}`) : null)),
              h('td.qd-muted', {}, ''),
              h('td.qd-pick-oh', {}, v.on_hand != null ? `${qty(v.on_hand)} ${r.base_unit}` : '—'),
              h('td.qd-num', { dir: 'ltr' }, v.price != null ? money(v.price) : '—'),
              withQty ? h('td.qd-pick-c-qty', {}, vq) : null,
              ...cfs.map(() => h('td', {}, '')));
            trs.push(vTr);
          }
        }
      }
      return trs;
    };

    const paint = () => {
      const cfs = activeCustomFields();
      const trs = buildRows();
      const multiCount = rows.filter((r) => (r.variants || (r.variants_list || []).length) > 1).length;
      const allExpanded = multiCount > 0 && rows.filter((r) => (r.variants || (r.variants_list || []).length) > 1).every((r) => expanded.has(r.id));
      expandAllBtn.textContent = allExpanded ? 'طي المتغيرات' : 'توسيع المتغيرات';
      expandAllBtn.disabled = multiCount === 0;

      if (!rows.length) {
        mount(tableBox, h('p.qd-muted.qd-pick-empty', {}, 'لا أصناف مطابقة لهذه الفلاتر.'));
        return;
      }
      mount(tableBox, [
        h('table.qd-table.qd-pick-table', {},
          h('thead', {}, h('tr', {},
            h('th.qd-pick-c-cb', {}, ''),
            h('th', {}, 'الرمز / SKU'),
            h('th', {}, 'الصنف والمتغيرات'),
            h('th', {}, 'الفئة / البراند'),
            h('th', {}, 'الرصيد'),
            h('th', {}, 'السعر'),
            withQty ? h('th.qd-pick-c-qty', {}, 'الكمية') : null,
            ...cfs.map((cf) => h('th', {}, cf.name)))),
          h('tbody', {}, ...trs)),
        next ? h('div.qd-pick-more', {}, h('button.qd-btn-secondary', { type: 'button', on: { click: () => load(true) } }, 'تحميل المزيد')) : null,
      ]);
    };

    const load = async (more = false) => {
      ctl?.abort(); ctl = new AbortController();
      const my = ++seq;
      pending();
      try {
        const res = await list(itemsQuery(f), { after: more ? next : null, signal: ctl.signal });
        if (my !== seq) return;
        const got = (res.items || []).filter((x) => x.kind !== 'service' && x.status === 'active' && !exclude.includes(x.id));
        rows = more ? rows.concat(got) : got;
        next = res.next || null;
        paint();
        allBtn.disabled = !rows.length;
      } catch (err) {
        if (err.name !== 'AbortError' && my === seq) mount(tableBox, h('p.qd-muted.qd-pick-empty', {}, err.message));
      }
    };

    const selectAll = () => {
      if (allBtn.disabled) return;
      const vq = num(allQty.value) || 1;
      for (const r of rows) {
        for (const v of visibleVariantsOf(r)) {
          chosen.set(v.id, { productId: r.id, variantId: v.id, qty: vq });
        }
      }
      paint(); paintCount();
    };

    const toggleExpandAll = () => {
      const multis = rows.filter((r) => (r.variants || (r.variants_list || []).length) > 1);
      const allOpen = multis.every((r) => expanded.has(r.id));
      if (allOpen) expanded.clear();
      else multis.forEach((r) => expanded.add(r.id));
      paint();
    };

    const resetFilters = () => {
      Object.assign(f, { q: '', category: '', brand: '', tracking: '', stock: stockOnly && f.warehouse ? 'in' : '', le: 5, attr_value: '', field: '', field_q: '' });
      load();
    };

    const colsBtn = lk.customFields.length ? h('button.qd-btn-secondary', {
      type: 'button',
      on: { click: () => { colsPanel.hidden = !colsPanel.hidden; } },
    }, 'الأعمدة') : null;

    paintColsPanel();

    mount(panel, [
      h('div.qd-pick-head', {}, h('h2', {}, title), colsBtn),
      colsPanel,
      itemFilters(f, (nf) => { Object.assign(f, nf); load(); }, {
        withWarehousePicker: true,
        withAttributes: true,
        withCustomFields: true,
        onPending: pending,
        onReset: resetFilters,
      }),
      h('div.qd-pick-bulk', {},
        allBtn,
        expandAllBtn,
        withQty ? h('label.qd-pick-allq', {}, 'كمية للكل ', allQty) : null,
        count),
      tableBox,
      h('div.qd-modal-actions.qd-pick-foot', {},
        h('span.qd-muted', {}, 'انقر ▸ بجانب الصنف متعدد المتغيرات لاختيار متغيرات محددة.'),
        h('div.qd-pick-foot-btns', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: () => close([]) } }, 'إلغاء'),
          submitBtn)),
    ]);
    paintCount();
    load();
  });

  if (!picked?.length) return [];

  // قراءة بطاقة كل صنف مختار مرة واحدة بالتوازي للحصول على الوحدات والحقول المخصصة الكاملة
  const distinctIds = [...new Set(picked.map((x) => x.productId))];
  const itemMap = new Map();
  await Promise.all(distinctIds.map(async (pid) => {
    try {
      const full = await list(`${base()}/items/${pid}`);
      itemMap.set(pid, full);
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }));

  const out = [];
  for (const p of picked) {
    const item = itemMap.get(p.productId);
    if (!item) continue;
    const variant = (item.variants || []).find((v) => v.id === p.variantId);
    if (variant) out.push({ item, variant, qty: withQty ? (Number.isFinite(p.qty) && p.qty > 0 ? p.qty : 1) : null });
  }
  return out;
}
