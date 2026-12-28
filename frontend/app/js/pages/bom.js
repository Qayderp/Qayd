// المخزون ← التجميع والتفكيك (BOM) — المرحلة 4:
// إدارة وصفات التجميع (منتج تام + مكونات بكمياتها) وتنفيذ أوامر التجميع والتفكيك
// بترحيل مخزني فعلي متوازن وحفظ تكلفة المتوسط المتحرك (IAS 2).
import { h, mount, skeleton } from '../dom.js';
import { list, command } from '../api.js';
import { getState, hasAny } from '../state.js';
import { registerPage } from '../router.js';
import { openDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { errorBox } from '../components/form.js';
import { money } from '../format.js';
import { base, loadWarehouses, loadAll, today, qty, num } from './inventory-common.js';
import { branchOptions } from './accounting-common.js';
import { companyName, downloadCsv, printReport } from './report-common.js';

const MODE_LBL = { assemble: 'تجميع (تركيب)', disassemble: 'تفكيك (فك)' };

async function loadAllVariants() {
  const items = await loadAll('/items').catch(() => []);
  const out = [];
  const multi = [];
  for (const it of items) {
    if (it.variant_id && Number(it.variants_count || 1) <= 1) {
      out.push({ id: it.variant_id, label: it.name + (it.sku ? ` (${it.sku})` : '') });
    } else if (it.id) {
      multi.push(it);
    }
  }
  const details = await Promise.all(multi.slice(0, 60).map((it) => list(`${base()}/items/${it.id}`).catch(() => null)));
  for (const d of details) {
    const prod = d?.item || d;
    if (!prod) continue;
    for (const v of prod.variants || []) {
      const lbl = v.label ? `${prod.name} — ${v.label}` : prod.name;
      out.push({ id: v.id, label: lbl + (v.sku ? ` (${v.sku})` : '') });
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

registerPage('bom', (container) => {
  const page = h('div.qd-page');
  mount(container, page);
  const canAdjust = hasAny(['inventory.adjust']);

  let tab = 'recipes'; // recipes | orders
  let warehouseFilter = '';
  let recipes = [];
  let orders = [];
  let warehouses = [];
  let branches = [];
  let variants = [];

  async function ensureLookups() {
    if (!warehouses.length) warehouses = await loadWarehouses().catch(() => []);
    if (!branches.length) branches = await loadAll('/branches').catch(() => []);
    if (!variants.length) variants = await loadAllVariants().catch(() => []);
  }

  async function refresh() {
    mount(page, [header(), tabsBar(), h('div', {}, skeleton(4))]);
    await ensureLookups();
    const [recRes, ordRes] = await Promise.all([
      list(`${base()}/bom/recipes`).catch(() => ({ items: [] })),
      list(`${base()}/bom/orders${warehouseFilter ? `?warehouse=${warehouseFilter}` : ''}`).catch(() => ({ items: [] })),
    ]);
    recipes = recRes?.items || [];
    orders = ordRes?.items || [];
    render();
  }

  function header() {
    return h('div.qd-inv-head', {},
      h('div', {},
        h('h1', {}, 'التجميع والتفكيك (BOM)'),
        h('p.qd-muted', {}, 'تعريف وصفات التركيب (منتج تام ومكوناته) وتنفيذ أوامر التجميع والتفكيك بترحيل مخزني فعلي وفق IAS 2.'),
      ),
      h('div.qd-row-actions', {},
        canAdjust ? h('button.qd-btn-primary', { type: 'button', on: { click: () => openRecipeDialog() } }, '+ وصفة تجميع جديدة') : null,
        tab === 'orders' && orders.length ? h('button.qd-btn-ghost', { type: 'button', on: { click: exportOrdersCsv } }, 'تصدير CSV') : null,
        tab === 'orders' && orders.length ? h('button.qd-btn-ghost', { type: 'button', on: { click: printOrders } }, 'طباعة A4') : null,
      ),
    );
  }

  function tabsBar() {
    return h('div.qd-inv-filters', {},
      ...[
        ['recipes', `وصفات التجميع (${recipes.length})`],
        ['orders', `سجل أوامر التجميع والتفكيك (${orders.length})`],
      ].map(([k, lbl]) => h(`button.qd-inv-fchip${tab === k ? '.qd-on' : ''}`, {
        type: 'button',
        on: { click: () => { tab = k; render(); } },
      }, lbl)),
    );
  }

  function render() {
    const body = tab === 'recipes' ? renderRecipes() : renderOrders();
    mount(page, [header(), tabsBar(), body]);
  }

  function renderRecipes() {
    if (!recipes.length) {
      return h('div.qd-card', {},
        h('p.qd-muted', {}, 'لا توجد وصفات تجميع مسجّلة بعد. أضف وصفة لتجميع عدة أصناف خام في منتج تام أو تفكيك طقم إلى مكوناته.'),
      );
    }
    return h('div.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'اسم الوصفة'),
          h('th', {}, 'المنتج التام'),
          h('th', {}, 'كمية الإنتاج'),
          h('th', {}, 'المكونات'),
          h('th', {}, 'الإجراء'),
        )),
        h('tbody', {}, ...recipes.map((r) => {
          const comps = Array.isArray(r.components) ? r.components : [];
          return h('tr', {},
            h('td', {}, h('strong', {}, r.name), r.notes ? h('div.qd-muted', {}, r.notes) : null),
            h('td', {}, r.finished_name || '—'),
            h('td', { dir: 'ltr' }, qty(r.output_qty)),
            h('td', {}, ...comps.map((c) => h('span.qd-chip', { style: 'margin-inline-end:4px;margin-bottom:4px' }, `${c.name} × ${qty(c.qty)}`))),
            h('td', {}, canAdjust ? h('div.qd-row-actions', {},
              h('button.qd-btn-primary', { type: 'button', on: { click: () => openExecuteDialog(r, 'assemble') } }, 'تجميع'),
              h('button.qd-btn-ghost', { type: 'button', on: { click: () => openExecuteDialog(r, 'disassemble') } }, 'تفكيك'),
            ) : h('span.qd-muted', {}, 'عرض فقط')),
          );
        })),
      ),
    );
  }

  function renderOrders() {
    const whSel = h('select', { on: { change: (e) => { warehouseFilter = e.target.value; refresh(); } } },
      h('option', { value: '' }, 'كل المخازن'),
      ...warehouses.map((w) => h('option', { value: w.id, selected: warehouseFilter === w.id }, w.name)),
    );
    const bar = h('div.qd-filters-row', {}, h('label.qd-field', {}, h('span', {}, 'المخزن'), whSel));

    if (!orders.length) {
      return h('div', {}, bar, h('div.qd-card', {}, h('p.qd-muted', {}, 'لم تُنفّذ أي أوامر تجميع أو تفكيك بعد.')));
    }
    return h('div', {}, bar, h('div.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'التاريخ'),
          h('th', {}, 'الوصفة'),
          h('th', {}, 'المخزن'),
          h('th', {}, 'العملية'),
          h('th', {}, 'الكمية'),
          h('th', {}, 'التكلفة المرحّلة (IAS 2)'),
          h('th', {}, 'ملاحظات'),
        )),
        h('tbody', {}, ...orders.map((o) => h('tr', {},
          h('td', { dir: 'ltr' }, String(o.doc_date || '').slice(0, 10)),
          h('td', {}, h('strong', {}, o.recipe_name)),
          h('td', {}, o.warehouse_name),
          h('td', {}, h(`span.qd-chip.${o.mode === 'assemble' ? 'qd-chip-success' : 'qd-chip-warn'}`, {}, MODE_LBL[o.mode] || o.mode)),
          h('td', { dir: 'ltr' }, qty(o.qty)),
          h('td', { dir: 'ltr' }, money(o.total_cost)),
          h('td', {}, o.notes || '—'),
        ))),
      ),
    ));
  }

  function openRecipeDialog() {
    const errEl = h('div');
    const nameIn = h('input', { type: 'text', placeholder: 'مثال: طقم ضيافة فاخر (قطعتان)' });
    const finSel = h('select', {}, ...variants.map((v) => h('option', { value: v.id }, v.label)));
    const outIn = h('input', { type: 'number', step: '0.001', min: '0.001', value: '1' });
    const notesIn = h('input', { type: 'text', placeholder: 'ملاحظات اختيارية' });

    const compLines = [{ variant: variants[0]?.id || '', qty: '1' }];
    const compsBox = h('div');

    function renderCompRows() {
      mount(compsBox, [
        ...compLines.map((line, idx) => {
          const vs = h('select', { on: { change: (e) => { line.variant = e.target.value; } } },
            ...variants.map((v) => h('option', { value: v.id, selected: line.variant === v.id }, v.label)),
          );
          const qi = h('input', { type: 'number', step: '0.001', min: '0.001', value: line.qty, on: { input: (e) => { line.qty = e.target.value; } } });
          return h('div.qd-filters-row', { style: 'margin-bottom:8px;align-items:flex-end' },
            h('label.qd-field', { style: 'flex:2' }, h('span', {}, `المكوّن ${idx + 1}`), vs),
            h('label.qd-field', { style: 'flex:1' }, h('span', {}, 'الكمية'), qi),
            compLines.length > 1
              ? h('button.qd-btn-ghost', { type: 'button', on: { click: () => { compLines.splice(idx, 1); renderCompRows(); } } }, 'حذف')
              : null,
          );
        }),
        h('button.qd-btn-ghost', { type: 'button', on: { click: () => { compLines.push({ variant: variants[Math.min(compLines.length, variants.length - 1)]?.id || '', qty: '1' }); renderCompRows(); } } }, '+ إضافة مكوّن'),
      ]);
    }
    renderCompRows();

    showModal({
      title: 'وصفة تجميع جديدة (BOM)',
      body: h('div', {},
        errEl,
        h('label.qd-field', {}, h('span', {}, 'اسم الوصفة *'), nameIn),
        h('div.qd-filters-row', {},
          h('label.qd-field', { style: 'flex:2' }, h('span', {}, 'المنتج التام *'), finSel),
          h('label.qd-field', { style: 'flex:1' }, h('span', {}, 'كمية الإنتاج'), outIn),
        ),
        h('h3', { style: 'margin:12px 0 8px' }, 'المكونات المطلوبة'),
        compsBox,
        h('label.qd-field', { style: 'margin-top:10px' }, h('span', {}, 'ملاحظات'), notesIn),
      ),
      actions: (close) => [
        h('button.qd-btn-ghost', { type: 'button', on: { click: () => close() } }, 'إلغاء'),
        h('button.qd-btn-primary', {
          type: 'button',
          on: {
            click: async () => {
              mount(errEl, []);
              try {
                const components = compLines.map((l) => ({ variant: l.variant, qty: num(l.qty) }));
                await runCmd('bom.save_recipe', {
                  finished_variant: finSel.value,
                  name: nameIn.value.trim(),
                  output_qty: num(outIn.value) || 1,
                  components,
                  ...(notesIn.value.trim() ? { notes: notesIn.value.trim() } : {}),
                });
                close();
                toast('تم حفظ وصفة التجميع بنجاح', 'success');
                await refresh();
              } catch (e) {
                mount(errEl, errorBox(e));
              }
            },
          },
        }, 'حفظ الوصفة'),
      ],
    });
  }

  function openExecuteDialog(recipe, defaultMode) {
    const errEl = h('div');
    const brSel = h('select', {}, ...branches.map((b) => h('option', { value: b.id }, b.name)));
    const whSel = h('select', {}, ...warehouses.map((w) => h('option', { value: w.id }, w.name)));
    const modeSel = h('select', {},
      h('option', { value: 'assemble', selected: defaultMode === 'assemble' }, 'تجميع (خصم المكونات ← إضافة المنتج التام)'),
      h('option', { value: 'disassemble', selected: defaultMode === 'disassemble' }, 'تفكيك (خصم المنتج التام ← إرجاع المكونات)'),
    );
    const qtyIn = h('input', { type: 'number', step: '0.001', min: '0.001', value: '1' });
    const dateIn = h('input', { type: 'date', value: today() });
    const notesIn = h('input', { type: 'text', placeholder: 'سبب أو مرجع الأمر' });

    showModal({
      title: `تنفيذ أمر: ${recipe.name}`,
      body: h('div', {},
        errEl,
        h('div.qd-filters-row', {},
          h('label.qd-field', {}, h('span', {}, 'الفرع *'), brSel),
          h('label.qd-field', {}, h('span', {}, 'المخزن *'), whSel),
        ),
        h('label.qd-field', {}, h('span', {}, 'نوع العملية *'), modeSel),
        h('div.qd-filters-row', {},
          h('label.qd-field', {}, h('span', {}, 'عدد الدفعات / الكمية *'), qtyIn),
          h('label.qd-field', {}, h('span', {}, 'التاريخ'), dateIn),
        ),
        h('label.qd-field', {}, h('span', {}, 'ملاحظات'), notesIn),
      ),
      actions: (close) => [
        h('button.qd-btn-ghost', { type: 'button', on: { click: () => close() } }, 'إلغاء'),
        h('button.qd-btn-primary', {
          type: 'button',
          on: {
            click: async () => {
              mount(errEl, []);
              try {
                const res = await runCmd('bom.execute', {
                  branch: brSel.value || branches[0]?.id,
                  warehouse: whSel.value,
                  recipe: recipe.id,
                  mode: modeSel.value,
                  qty: num(qtyIn.value),
                  date: dateIn.value || today(),
                  ...(notesIn.value.trim() ? { notes: notesIn.value.trim() } : {}),
                });
                close();
                const costTxt = res?.total_cost != null ? ` — التكلفة المرحّلة: ${money(res.total_cost)}` : '';
                toast(`تم تنفيذ أمر ${MODE_LBL[modeSel.value]} بنجاح${costTxt}`, 'success');
                tab = 'orders';
                await refresh();
              } catch (e) {
                mount(errEl, errorBox(e));
              }
            },
          },
        }, 'تنفيذ وترحيل المخزون'),
      ],
    });
  }

  function exportOrdersCsv() {
    downloadCsv('bom-orders.csv',
      ['التاريخ', 'الوصفة', 'المخزن', 'العملية', 'الكمية', 'التكلفة المرحّلة', 'ملاحظات'],
      orders.map((o) => [String(o.doc_date || '').slice(0, 10), o.recipe_name, o.warehouse_name, MODE_LBL[o.mode] || o.mode, qty(o.qty), o.total_cost, o.notes || '']),
    );
  }

  function printOrders() {
    printReport({
      title: 'سجل أوامر التجميع والتفكيك (BOM)',
      company: companyName(),
      columns: ['التاريخ', 'الوصفة', 'المخزن', 'العملية', 'الكمية', 'التكلفة المرحّلة'],
      rows: orders.map((o) => [String(o.doc_date || '').slice(0, 10), o.recipe_name, o.warehouse_name, MODE_LBL[o.mode] || o.mode, qty(o.qty), money(o.total_cost)]),
    });
  }

  refresh();
});
