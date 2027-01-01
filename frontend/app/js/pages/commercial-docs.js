// المبيعات ← عروض الأسعار وطلبات الشراء وأنماط المستندات المخصصة — المرحلتان 4 و 4.5:
// إنشاء وإدارة عروض الأسعار (Quotations)، طلبات الشراء (Purchase Requisitions)،
// والأنماط المخصصة، مع دورة الاعتماد والتحويل الحقيقي لفاتورة بيع مسودة (sales.save) أو أمر شراء مسودة (po.save).
import { h, mount, skeleton } from '../dom.js';
import { list, command } from '../api.js';
import { hasAny } from '../state.js';
import { registerPage } from '../router.js';
import { openDialog, confirmDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { errorBox } from '../components/form.js';
import { money } from '../format.js';
import { base, loadWarehouses, loadAll, today, qty, num } from './inventory-common.js';
import { loadParties, partyOptions } from './finance-common.js';
import { companyName, downloadCsv, printReport, addDays } from './report-common.js';

const TYPE_LBL = {
  quotation: 'عرض سعر',
  purchase_requisition: 'طلب شراء',
  custom: 'نمط مخصص',
};
const STATUS_CHIP = {
  draft: ['مسودة', 'qd-chip-warn'],
  approved: ['معتمد', 'qd-chip-info'],
  converted: ['محوّل لفاتورة', 'qd-chip-success'],
  cancelled: ['ملغى', 'qd-chip-danger'],
};

async function runCmd(type, payload) {
  const r = await command(`${base()}/commands/${type}`, payload);
  if (!r.ok) throw r.error || new Error('تعذّر تنفيذ العملية');
  return r.result?.result || r.result || r;
}

async function loadVariantsLite() {
  const items = await loadAll('/items').catch(() => []);
  const out = [];
  const multi = [];
  for (const it of items) {
    if (it.variant_id && Number(it.variants_count || 1) <= 1) {
      out.push({ id: it.variant_id, label: it.name + (it.sku ? ` (${it.sku})` : ''), price: Number(it.price || 0) });
    } else if (it.id) multi.push(it);
  }
  const details = await Promise.all(multi.slice(0, 60).map((it) => list(`${base()}/items/${it.id}`).catch(() => null)));
  for (const d of details) {
    const prod = d?.item || d;
    if (!prod) continue;
    for (const v of prod.variants || []) {
      out.push({ id: v.id, label: `${prod.name}${v.label ? ` — ${v.label}` : ''}${v.sku ? ` (${v.sku})` : ''}`, price: Number(v.price || prod.price || 0) });
    }
  }
  return out;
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

registerPage('commercial-docs', (container) => {
  const page = h('div.qd-page');
  mount(container, page);
  const canWrite = hasAny(['sales.create', 'procurement.order']);

  let typeFilter = '';
  let statusFilter = '';
  let docs = [];
  let warehouses = [];
  let branches = [];
  let parties = [];
  let variants = [];

  async function ensureLookups() {
    if (!warehouses.length) warehouses = await loadWarehouses().catch(() => []);
    if (!branches.length) branches = await loadAll('/branches').catch(() => []);
    if (!parties.length) parties = await loadParties().catch(() => []);
  }

  async function refresh() {
    mount(page, [header(), filtersBar(), h('div', {}, skeleton(4))]);
    await ensureLookups();
    const p = new URLSearchParams();
    if (typeFilter) p.set('doc_type', typeFilter);
    if (statusFilter) p.set('status', statusFilter);
    const qs = p.toString();
    const res = await list(`${base()}/commercial-docs${qs ? `?${qs}` : ''}`).catch(() => ({ items: [] }));
    docs = res?.items || [];
    render();
  }

  function header() {
    return h('div.qd-inv-head', {},
      h('div', {},
        h('h1', {}, 'عروض الأسعار وطلبات الشراء'),
        h('p.qd-muted', {}, 'إدارة دورة المستندات التجارية قبل الفوترة: عروض الأسعار، طلبات الشراء، وأنماط المستندات المخصصة مع التحويل الفعلي لفواتير وأوامر شراء.'),
      ),
      h('div.qd-row-actions', {},
        canWrite ? h('button.qd-btn-primary', { type: 'button', on: { click: () => openCreateDialog('quotation') } }, '+ عرض سعر / مستند جديد') : null,
        docs.length ? h('button.qd-btn-ghost', { type: 'button', on: { click: exportCsv } }, 'تصدير إكسل') : null,
      ),
    );
  }

  function filtersBar() {
    return h('div.qd-inv-filters', {},
      ...[
        ['', 'كل الأنواع'],
        ['quotation', 'عروض الأسعار'],
        ['purchase_requisition', 'طلبات الشراء'],
        ['custom', 'أنماط مخصصة'],
      ].map(([k, lbl]) => h(`button.qd-inv-fchip${typeFilter === k ? '.qd-on' : ''}`, {
        type: 'button', on: { click: () => { typeFilter = k; refresh(); } },
      }, lbl)),
      h('select', {
        style: 'margin-inline-start:auto;max-width:160px',
        on: { change: (e) => { statusFilter = e.target.value; refresh(); } },
      },
        h('option', { value: '' }, 'كل الحالات'),
        h('option', { value: 'draft', selected: statusFilter === 'draft' }, 'مسودة'),
        h('option', { value: 'approved', selected: statusFilter === 'approved' }, 'معتمد'),
        h('option', { value: 'converted', selected: statusFilter === 'converted' }, 'محوّل'),
        h('option', { value: 'cancelled', selected: statusFilter === 'cancelled' }, 'ملغى'),
      ),
    );
  }

  function render() {
    if (!docs.length) {
      mount(page, [header(), filtersBar(), h('div.qd-card', {}, h('p.qd-muted', {}, 'لا توجد مستندات مطابقة للفلتر الحالي.'))]);
      return;
    }
    const table = h('div.qd-card.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'رقم المستند'),
          h('th', {}, 'النوع والنمط'),
          h('th', {}, 'الجهة'),
          h('th', {}, 'التاريخ'),
          h('th', {}, 'صالح حتى'),
          h('th.qd-num', {}, 'الإجمالي'),
          h('th', {}, 'الحالة'),
          h('th', {}, 'إجراءات'),
        )),
        h('tbody', {}, ...docs.map((d) => {
          const [stLbl, stCls] = STATUS_CHIP[d.status] || [d.status, ''];
          const convertLabel = d.doc_type === 'purchase_requisition' ? 'تحويل لأمر شراء' : 'تحويل لفاتورة';
          return h('tr', {},
            h('td', { dir: 'ltr' }, h('strong', {}, d.doc_no)),
            h('td', {}, h('div', {}, TYPE_LBL[d.doc_type] || d.doc_type), h('div.qd-muted', {}, d.pattern_name)),
            h('td', {}, d.party_name || '—'),
            h('td', { dir: 'ltr' }, String(d.doc_date || '').slice(0, 10)),
            h('td', { dir: 'ltr' }, d.valid_until ? String(d.valid_until).slice(0, 10) : '—'),
            h('td.qd-num', {}, h('strong', {}, money(d.total))),
            h('td', {}, h(`span.qd-chip.${stCls}`, {}, stLbl)),
            h('td', {}, h('div.qd-row-actions', {},
              canWrite && d.status === 'draft'
                ? h('button.qd-btn-primary', { type: 'button', on: { click: () => changeStatus(d, 'approved') } }, 'اعتماد')
                : null,
              canWrite && d.status === 'approved'
                ? h('button.qd-btn-primary', { type: 'button', on: { click: () => convertDoc(d) } }, convertLabel)
                : null,
              canWrite && (d.status === 'draft' || d.status === 'approved')
                ? h('button.qd-btn-ghost', { type: 'button', on: { click: async () => {
                  const ok = await confirmDialog({
                    title: `إلغاء المستند ${d.doc_no}`,
                    message: 'سيتم وسم المستند كملغى ولن يمكن تحويله لاحقاً. هل تريد المتابعة؟',
                    confirmLabel: 'تأكيد الإلغاء',
                    danger: true,
                  });
                  if (ok) changeStatus(d, 'cancelled');
                } } }, 'إلغاء')
                : null,
              h('button.qd-btn-ghost', { type: 'button', on: { click: () => printDoc(d) } }, 'طباعة'),
            )),
          );
        })),
      ),
    );
    mount(page, [header(), filtersBar(), table]);
  }

  async function changeStatus(d, nextStatus) {
    try {
      await runCmd('docs.set_status', { doc: d.id, status: nextStatus });
      toast(`تم تحديث حالة ${d.doc_no} إلى: ${STATUS_CHIP[nextStatus]?.[0] || nextStatus}`, 'success');
      await refresh();
    } catch (e) {
      toast(e?.message || 'تعذّر تحديث الحالة', 'error');
    }
  }

  /** تحويل حقيقي: ينشئ مسودة فاتورة بيع (sales.save) أو أمر شراء (po.save) ثم يوسم المستند كمُحوَّل */
  async function convertDoc(d) {
    const ls = Array.isArray(d.lines) ? d.lines : [];
    const variantLines = ls.filter((l) => l && l.variant);
    const branchId = d.branch_id || branches[0]?.id;
    const whId = d.warehouse_id || warehouses[0]?.id;
    const needsTarget = d.doc_type === 'quotation' || d.doc_type === 'purchase_requisition';
    if (needsTarget && (!variantLines.length || !branchId || !whId)) {
      toast('لا يمكن التحويل: يجب أن يحتوي المستند على أصناف مرتبطة بالكتالوج وفرع ومخزن صالحين.', { kind: 'error' });
      return;
    }
    const targetName = d.doc_type === 'purchase_requisition' ? 'مسودة أمر شراء' : d.doc_type === 'quotation' ? 'مسودة فاتورة بيع' : 'مستند محوّل';
    const ok = await confirmDialog({
      title: `تحويل ${d.doc_no}`,
      message: `سيتم إنشاء ${targetName} وتحديث حالة المستند إلى «محوّل». متابعة؟`,
      confirmLabel: 'تحويل',
    });
    if (!ok) return;

    let createdTarget = false;
    let createdMsg = '';
    try {
      if (d.doc_type === 'quotation') {
        await runCmd('sales.save', {
          branch: branchId,
          warehouse: whId,
          ...(d.party_id ? { customer: d.party_id } : {}),
          date: today(),
          note: `محوّل من عرض السعر ${d.doc_no}`,
          lines: variantLines.map((l) => ({
            variant: l.variant,
            qty: Math.max(0.001, Number(l.qty) || 1),
            ...(Number(l.price) > 0 ? { price: Number(l.price) } : {}),
          })),
        });
        createdTarget = true;
        createdMsg = 'وتم إنشاء مسودة فاتورة بيع حقيقية في المبيعات';
      } else if (d.doc_type === 'purchase_requisition') {
        await runCmd('po.save', {
          branch: branchId,
          warehouse: whId,
          ...(d.party_id ? { supplier: d.party_id } : {}),
          date: today(),
          note: `محوّل من طلب الشراء ${d.doc_no}`,
          lines: variantLines.map((l) => ({
            variant: l.variant,
            qty: Math.max(0.001, Number(l.qty) || 1),
            ...(Number(l.price) > 0 ? { price: Number(l.price) } : {}),
          })),
        });
        createdTarget = true;
        createdMsg = 'وتم إنشاء مسودة أمر شراء حقيقي في المشتريات';
      }

      await runCmd('docs.set_status', { doc: d.id, status: 'converted' });
      toast(`تم تحويل ${d.doc_no} بنجاح ${createdMsg}`.trim(), 'success');
      await refresh();
    } catch (e) {
      toast(createdTarget
        ? `تم إنشاء ${targetName} ولكن تعذّر تحديث حالة ${d.doc_no}؛ لا تكرر التحويل وتأكد من المسودة.`
        : (e?.message || 'تعذّر تحويل المستند'), 'error');
    }
  }

  async function openCreateDialog(defaultType) {
    if (!variants.length) variants = await loadVariantsLite().catch(() => []);
    const errEl = h('div');
    const typeSel = h('select', {},
      h('option', { value: 'quotation', selected: defaultType === 'quotation' }, 'عرض سعر'),
      h('option', { value: 'purchase_requisition', selected: defaultType === 'purchase_requisition' }, 'طلب شراء'),
      h('option', { value: 'custom', selected: defaultType === 'custom' }, 'نمط مستند مخصص'),
    );
    const patIn = h('input', { type: 'text', value: 'عرض سعر تجاري', placeholder: 'اسم النمط' });
    const brSel = h('select', {}, ...branches.map((b) => h('option', { value: b.id }, b.name)));
    const whSel = h('select', {}, h('option', { value: '' }, 'بدون مخزن محدد'), ...warehouses.map((w) => h('option', { value: w.id }, w.name)));
    const partySel = h('select', {}, h('option', { value: '' }, 'بدون جهة محددة'), ...partyOptions(parties));
    const dateIn = h('input', { type: 'date', value: today() });
    const validIn = h('input', { type: 'date', value: addDays(today(), 14) });
    const discIn = h('input', { type: 'number', step: '0.001', min: '0', value: '0' });
    const notesIn = h('input', { type: 'text', placeholder: 'شروط الدفع والتسليم أو ملاحظات' });

    const lines = [{ variant: '', description: '', qty: '1', price: '0' }];
    const linesBox = h('div');

    function renderLines() {
      mount(linesBox, [
        ...lines.map((l, idx) => h('div.qd-filters-row', { style: 'margin-bottom:8px;align-items:flex-end' },
          h('label.qd-field', { style: 'flex:2' }, h('span', {}, `صنف من القائمة ${idx + 1}`),
            h('select', {
              on: {
                change: (e) => {
                  l.variant = e.target.value;
                  const found = variants.find((v) => v.id === l.variant);
                  if (found) {
                    if (!l.description) l.description = found.label;
                    if (!Number(l.price) && found.price > 0) l.price = String(found.price);
                    renderLines();
                  }
                },
              },
            },
              h('option', { value: '' }, '— بند حر / اختياري —'),
              ...variants.map((v) => h('option', { value: v.id, selected: l.variant === v.id }, v.label)),
            )),
          h('label.qd-field', { style: 'flex:2' }, h('span', {}, 'الوصف'),
            h('input', { type: 'text', value: l.description, placeholder: 'وصف الصنف أو الخدمة', on: { input: (e) => { l.description = e.target.value; } } })),
          h('label.qd-field', { style: 'flex:1' }, h('span', {}, 'الكمية'),
            h('input', { type: 'number', step: '0.001', min: '0.001', value: l.qty, on: { input: (e) => { l.qty = e.target.value; } } })),
          h('label.qd-field', { style: 'flex:1' }, h('span', {}, 'السعر'),
            h('input', { type: 'number', step: '0.001', min: '0', value: l.price, on: { input: (e) => { l.price = e.target.value; } } })),
          lines.length > 1
            ? h('button.qd-btn-ghost', { type: 'button', on: { click: () => { lines.splice(idx, 1); renderLines(); } } }, 'حذف')
            : null,
        )),
        h('button.qd-btn-ghost', { type: 'button', on: { click: () => { lines.push({ variant: '', description: '', qty: '1', price: '0' }); renderLines(); } } }, '+ إضافة بند'),
      ]);
    }
    renderLines();

    showModal({
      title: 'إنشاء مستند تجاري جديد',
      body: h('div', {},
        errEl,
        h('div.qd-filters-row', {},
          h('label.qd-field', {}, h('span', {}, 'نوع المستند *'), typeSel),
          h('label.qd-field', {}, h('span', {}, 'اسم النمط'), patIn),
        ),
        h('div.qd-filters-row', {},
          h('label.qd-field', {}, h('span', {}, 'الفرع *'), brSel),
          h('label.qd-field', {}, h('span', {}, 'المخزن'), whSel),
        ),
        h('div.qd-filters-row', {},
          h('label.qd-field', {}, h('span', {}, 'الزبون / المورّد'), partySel),
          h('label.qd-field', {}, h('span', {}, 'الخصم'), discIn),
        ),
        h('div.qd-filters-row', {},
          h('label.qd-field', {}, h('span', {}, 'تاريخ المستند *'), dateIn),
          h('label.qd-field', {}, h('span', {}, 'صالح حتى'), validIn),
        ),
        h('h3', { style: 'margin:12px 0 8px' }, 'بنود المستند'),
        linesBox,
        h('label.qd-field', { style: 'margin-top:10px' }, h('span', {}, 'ملاحظات وشروط'), notesIn),
      ),
      actions: (close) => [
        h('button.qd-btn-ghost', { type: 'button', on: { click: () => close() } }, 'إلغاء'),
        h('button.qd-btn-primary', {
          type: 'button',
          on: {
            click: async () => {
              mount(errEl, []);
              try {
                const payloadLines = lines.map((l) => ({
                  ...(l.variant ? { variant: l.variant } : {}),
                  description: l.description.trim(),
                  qty: num(l.qty),
                  price: num(l.price) || 0,
                }));
                const res = await runCmd('docs.save_commercial', {
                  doc_type: typeSel.value,
                  pattern_name: patIn.value.trim() || 'قياسي',
                  branch: brSel.value || branches[0]?.id,
                  ...(whSel.value ? { warehouse: whSel.value } : {}),
                  ...(partySel.value ? { party: partySel.value } : {}),
                  doc_date: dateIn.value || today(),
                  ...(validIn.value ? { valid_until: validIn.value } : {}),
                  lines: payloadLines,
                  discount: num(discIn.value) || 0,
                  ...(notesIn.value.trim() ? { notes: notesIn.value.trim() } : {}),
                });
                close();
                toast(`تم حفظ المستند ${res?.doc_no || ''} بنجاح`, 'success');
                await refresh();
              } catch (e) {
                mount(errEl, errorBox(e));
              }
            },
          },
        }, 'حفظ المستند'),
      ],
    });
  }

  function printDoc(d) {
    const ls = Array.isArray(d.lines) ? d.lines : [];
    const tbl = h('table.qd-table', {},
      h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'البند'), h('th.qd-num', {}, 'الكمية'), h('th.qd-num', {}, 'السعر'), h('th.qd-num', {}, 'الإجمالي'))),
      h('tbody', {},
        ...ls.map((l, i) => h('tr', {}, h('td', {}, String(i + 1)), h('td', {}, l.description || '—'), h('td.qd-num', {}, qty(l.qty)), h('td.qd-num', {}, money(l.price)), h('td.qd-num', {}, money((Number(l.qty) || 0) * (Number(l.price) || 0))))),
        h('tr.qd-rep-total', {}, h('td', { colspan: 4 }, 'الإجمالي بعد الخصم'), h('td.qd-num', {}, money(d.total))),
      ),
    );
    printReport({
      title: `${TYPE_LBL[d.doc_type] || d.doc_type} — ${d.doc_no}`,
      period: String(d.doc_date || '').slice(0, 10),
      scope: `${companyName()} · ${d.party_name || '—'}`,
      table: tbl,
    });
  }

  function exportCsv() {
    downloadCsv('commercial-docs.csv', [companyName(), 'المستندات التجارية'],
      ['رقم المستند', 'النوع', 'النمط', 'الجهة', 'التاريخ', 'صالح حتى', 'الإجمالي', 'الحالة'],
      docs.map((d) => [d.doc_no, TYPE_LBL[d.doc_type] || d.doc_type, d.pattern_name, d.party_name || '', String(d.doc_date || '').slice(0, 10), d.valid_until ? String(d.valid_until).slice(0, 10) : '', d.total, STATUS_CHIP[d.status]?.[0] || d.status]),
    );
  }

  refresh();
});
