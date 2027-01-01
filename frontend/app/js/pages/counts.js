// المخزون ← الجرد الاحترافي (R6-2 الجزء ب + الترحيل 0134):
// جلسة جرد لمخزن (شامل / أعمى / دوري بالتصنيف / فوري)، بالتجميد أو حيّاً،
// مع شريط مسح باركود تراكمي (+1) فوري، فلاتر ذكية، رموز أسباب الفروق،
// طلب إعادة العدّ (Dual-Control Recount)، الأثر المالي IAS 2، ومحضر جرد A4 قابل للطباعة بـ QR محلي + تصدير CSV.
import { h, mount, skeleton } from '../dom.js';
import { list, command } from '../api.js';
import { hasAny } from '../state.js';
import { registerPage } from '../router.js';
import { renderTable } from '../components/table.js';
import { openDialog } from '../components/dialog.js';
import { journalSourceButton } from '../components/journal-link.js';
import { toast } from '../components/toast.js';
import { errorBox, unknownOutcomeNotice } from '../components/form.js';
import { pickItems } from '../components/item-picker.js';
import { scanDialog, reasonDialog, fromItem } from '../components/doc-lines.js';
import { openCameraScanner } from '../components/camera-scanner.js';
import { printSheetA4 } from '../print.js';
import { qrSvg } from '../qr-svg.js';
import { base, loadAll, loadWarehouses, qty, num, trackingChip, STATUS_WORDS } from './inventory-common.js';

const POLICY = { freeze: 'بالتجميد', live: 'حيّ' };
const SCOPE = { warehouse: 'كل المخزن', lines: 'أصناف مختارة', category: 'تصنيف محدد' };
const MODE_LABELS = { standard: 'جرد شامل', blind: 'جرد أعمى', cycle: 'جرد دوري', spot: 'جرد فوري' };
const REASONS = [
  ['', '— سبب الفرق —'],
  ['damage', 'تلف'],
  ['expired', 'منتهي الصلاحية'],
  ['theft', 'فقدان / سرقة'],
  ['data_entry', 'خطأ إدخال'],
  ['supplier_shortage', 'نقص مورد'],
  ['found', 'صنف فائض'],
  ['other', 'أخرى'],
];
const REASON_MAP = Object.fromEntries(REASONS.filter(([k]) => k));
const TONE = { open: 'qd-chip-warn', approved: 'qd-chip-success', cancelled: '' };
const chip = (s) => h(`span.qd-chip${TONE[s] ? `.${TONE[s]}` : ''}`, {}, STATUS_WORDS[s] || s);
const number = (o) => (o.no ? `${o.year}-${String(o.no).padStart(5, '0')}` : '—');
const money = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 }));
const normScan = (s) => String(s || '').trim().toLowerCase();

/** رسالة خطأ الجرد: القطعة المجهولة أو التي في مكان آخر تُسمّى برقمها. */
function countError(e, whName) {
  const d = e?.details || {};
  if (d.reason === 'SERIAL_UNKNOWN') return `القطعة ${d.serial} غير معروفة في النظام.`;
  if (d.reason === 'SERIAL_ELSEWHERE') return d.warehouse === 'transit' ? `القطعة ${d.serial} في الطريق ضمن مناقلة، فلا تُعدّ هنا.` : `القطعة ${d.serial} مسجلة في ${whName(d.warehouse)}، لا في هذا المخزن.`;
  if (d.reason === 'TRACKED_COUNT_NEEDS_FREEZE') return 'الصنف المتتبع (دفعة أو سيريال) يُجرد بالتجميد فقط.';
  if (d.reason === 'COUNT_OPEN') return 'توجد جلسة جرد مفتوحة بالفعل لهذا المخزن.';
  if (e?.code === 'VALIDATION' && e.field === 'units') return 'في القطع تكرار، أو قطعة من صنف آخر.';
  if (e?.code === 'VALIDATION' && e.field === 'lots') return 'راجع الدفعات: رقم مكرر، أو دفعة جديدة بلا تاريخ انتهاء، أو كمية غير صحيحة.';
  return e?.message || 'تعذّر إتمام العملية.';
}

registerPage('counts', (container) => {
  const canCount = hasAny(['audit.count']);
  const canApprove = hasAny(['audit.approve']);
  const page = h('div.qd-page');
  const msg = h('div');
  let warehouses = [];
  let categories = [];
  let whFilter = '';
  let ses = null;
  let busy = false;
  // حالة شريط المسح والفلاتر داخل الجلسة
  let filterTab = 'all';
  let searchQ = '';
  let scanMode = 'add'; // 'add' (+1 فوري) | 'focus' (انتقال للسطر)
  let selfBlind = false; // إخفاء المتوقع اختيارياً للمدير أثناء العدّ
  let lastScannedId = null;

  mount(container, page);
  const whName = (id) => warehouses.find((w) => w.id === id)?.name || 'مخزن آخر';

  async function showList() {
    ses = null;
    if (!warehouses.length) warehouses = (await loadWarehouses().catch(() => [])).filter((w) => w.status === 'active' && w.kind !== 'transit');
    const tableBox = h('div');
    mount(page, [
      h('div.qd-inv-head', {}, h('h1', {}, 'جرد المخزون'), canCount ? h('button.qd-btn-primary', { type: 'button', on: { click: start } }, '+ جرد جديد') : null),
      h('div.qd-inv-filters', {}, h('label.qd-inv-field', {}, h('span', {}, 'المخزن'),
        h('select', { 'aria-label': 'تصفية حسب المخزن', on: { change: (e) => { whFilter = e.target.value; showList(); } } },
          h('option', { value: '' }, 'كل المخازن'),
          ...warehouses.map((w) => h('option', { value: w.id, selected: whFilter === w.id }, w.name))))),
      tableBox,
      h('p.qd-muted.qd-inv-note', {}, 'جلسة مفتوحة واحدة لكل مخزن. يدعم الجرد الشامل، الجرد الدوري بالتصنيف، الجرد الأعمى، والمسح التراكمي بالباركود.'),
    ]);
    const table = renderTable(tableBox, {
      columns: [
        { key: 'no', label: 'الجرد', render: (o) => h('div', {},
          h('span.qd-code', { dir: 'ltr' }, number(o)),
          o.title ? h('div.qd-inv-sub', {}, o.title) : null,
          o.zone_label ? h('span.qd-chip.qd-cnt-zone', {}, o.zone_label) : null) },
        { key: 'warehouse_id', label: 'المخزن', render: (o) => whName(o.warehouse_id) },
        { key: 'audit_mode', label: 'النوع والطريقة', render: (o) => h('div', {},
          h('span.qd-chip', {}, MODE_LABELS[o.audit_mode] || 'جرد شامل'),
          h('div.qd-muted.qd-inv-sub', {}, `${POLICY[o.policy] || o.policy} · ${SCOPE[o.scope] || o.scope}`)) },
        { key: 'progress', label: 'التقدّم', render: (o) => {
          const tot = Number(o.total_lines || 0);
          const cnt = Number(o.counted_lines || 0);
          const pct = tot > 0 ? Math.round((cnt / tot) * 100) : 0;
          const rec = Number(o.recount_lines || 0);
          const vr = o.variance_lines == null ? null : Number(o.variance_lines);
          return h('div.qd-cnt-list-prog', {},
            h('progress.qd-cnt-prog', { value: cnt, max: Math.max(tot, 1) }),
            h('div.qd-muted.qd-inv-sub', {}, `${cnt} / ${tot} (${pct}%)`,
              vr ? h('span.qd-cnt-badge-var', {}, ` · ${vr} فرق`) : null,
              rec ? h('span.qd-cnt-badge-rec', {}, ` · ${rec} إعادة عدّ`) : null));
        } },
        { key: 'created_at', label: 'التاريخ', render: (o) => h('span', { dir: 'ltr' }, String(o.created_at || '').slice(0, 10)) },
        { key: 'status', label: 'الحالة', render: (o) => chip(o.status) },
      ],
      fetchPage: (after) => list(`${base()}/counts${whFilter ? `?warehouse=${whFilter}` : ''}`, { after }),
      emptyTitle: 'لا جلسات جرد بعد',
    });
    tableBox.addEventListener('click', (e) => {
      const tr = e.target.closest('tbody tr');
      if (!tr) return;
      const row = table.getRows()[Array.from(tr.parentNode.children).indexOf(tr)];
      if (row) openSession(row.id, row);
    });
  }

  async function start() {
    if (!categories.length) {
      categories = (await loadAll('/categories').catch(() => [])).filter((c) => c.status !== 'inactive');
    }
    const got = await openDialog((panel, close) => {
      const st = {
        warehouse: whFilter || warehouses[0]?.id || '',
        policy: 'freeze',
        scope: 'warehouse',
        audit_mode: 'standard',
        category: categories[0]?.id || '',
        title: '',
        zone_label: '',
        picked: [],
      };
      const pickedTxt = h('span.qd-muted');
      const catWrap = h('label.qd-inv-field', { hidden: true },
        h('span', {}, 'التصنيف (للجرد الدوري)'),
        h('select', { 'aria-label': 'التصنيف', on: { change: (e) => { st.category = e.target.value; } } },
          ...(categories.length
            ? categories.map((c) => h('option', { value: c.id, selected: st.category === c.id }, c.name))
            : [h('option', { value: '' }, 'لا توجد تصنيفات')])));
      const pickBtn = h('button.qd-btn-secondary', { type: 'button', hidden: true, on: { click: async () => {
        const g = await pickItems({ title: 'أصناف الجرد', warehouse: st.warehouse, withQty: false });
        st.picked = g.map((x) => x.variant.id); pickedTxt.textContent = `${st.picked.length} صنفاً`;
      } } }, 'اختيار الأصناف');
      const syncScope = () => {
        pickBtn.hidden = st.scope !== 'lines';
        pickedTxt.hidden = st.scope !== 'lines';
        catWrap.hidden = st.scope !== 'category';
      };
      const radio = (name, value, label, on) => h('label.qd-inv-radio', {},
        h('input', { type: 'radio', name, value, checked: st[name] === value, on: { change: () => { st[name] = value; on?.(); } } }),
        ` ${label}`);

      mount(panel, [
        h('h2', {}, 'جلسة جرد جديدة'),
        h('div.qd-cnt-form-grid', {},
          h('label.qd-inv-field', {}, h('span', {}, 'المخزن'),
            h('select', { 'aria-label': 'المخزن', on: { change: (e) => { st.warehouse = e.target.value; } } },
              ...warehouses.map((w) => h('option', { value: w.id, selected: st.warehouse === w.id }, w.name)))),
          h('label.qd-inv-field', {}, h('span', {}, 'نوع الجرد'),
            h('select', { 'aria-label': 'نوع الجرد', on: { change: (e) => { st.audit_mode = e.target.value; } } },
              ...Object.entries(MODE_LABELS).map(([k, v]) => h('option', { value: k, selected: st.audit_mode === k }, v)))),
          h('label.qd-inv-field', {}, h('span', {}, 'عنوان الجلسة (اختياري)'),
            h('input', { placeholder: 'مثلاً: جرد نهاية الشهر — الألبان', maxlength: 120, 'aria-label': 'عنوان الجلسة', on: { input: (e) => { st.title = e.target.value.trim(); } } })),
          h('label.qd-inv-field', {}, h('span', {}, 'المنطقة / الرف (اختياري)'),
            h('input', { placeholder: 'مثلاً: ممر A — رف 2', maxlength: 60, 'aria-label': 'المنطقة أو الرف', on: { input: (e) => { st.zone_label = e.target.value.trim(); } } })),
        ),
        h('fieldset.qd-inv-fs', {}, h('legend', {}, 'طريقة التجميد'),
          radio('policy', 'freeze', 'بالتجميد (يوقف حركة الأصناف حتى الاعتماد، ولازم للدفعات والسيريال)'),
          radio('policy', 'live', 'حيّ (البيع مستمر، والفرق يُحسب على الحركة)')),
        h('fieldset.qd-inv-fs', {}, h('legend', {}, 'نطاق الأصناف'),
          radio('scope', 'warehouse', 'كل أصناف المخزن', syncScope),
          radio('scope', 'category', 'تصنيف محدد (جرد دوري Cycle Count)', syncScope),
          radio('scope', 'lines', 'أصناف مختارة يدوياً', syncScope),
          catWrap, pickBtn, pickedTxt),
        h('div.qd-modal-actions', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: () => close(undefined) } }, 'إلغاء'),
          h('button.qd-btn-primary', { type: 'button', on: { click: () => close(st) } }, 'بدء الجرد')),
      ]);
    });
    if (!got || !got.warehouse) return;
    if (got.scope === 'lines' && !got.picked.length) { toast('اختر أصنافاً للجرد.', { kind: 'error' }); return; }
    if (got.scope === 'category' && !got.category) { toast('اختر تصنيفاً للجرد الدوري.', { kind: 'error' }); return; }
    const payload = {
      warehouse: got.warehouse,
      policy: got.policy,
      scope: got.scope,
      audit_mode: got.audit_mode,
      ...(got.title ? { title: got.title } : {}),
      ...(got.zone_label ? { zone_label: got.zone_label } : {}),
      ...(got.scope === 'lines' ? { variants: got.picked } : {}),
      ...(got.scope === 'category' ? { category: got.category } : {}),
    };
    const r = await command(`${base()}/commands/counts.start`, payload, { intent: `counts.start:${got.warehouse}` });
    if (r.ok) {
      toast('بدأت جلسة الجرد بنجاح.', { kind: 'success' });
      const res = r.result?.result || r.result;
      openSession(res.id);
      return;
    }
    toast(r.unknown ? 'لم تتأكد النتيجة. افتح القائمة للتحقق.' : countError(r.error, whName), { kind: 'error' });
  }

  async function openSession(id, head = null) {
    mount(page, skeleton(5));
    mount(msg, []);
    try {
      let rows = [];
      let after = null;
      do {
        // eslint-disable-next-line no-await-in-loop
        const p = await list(`${base()}/counts/${id}`, { after });
        rows = rows.concat(p.items || []);
        after = p.next || null;
      } while (after);
      if (!head) head = (await loadAll('/counts').catch(() => [])).find((x) => x.id === id) || null;
      const f = rows[0] || {};
      const hd = head || {};
      const auditMode = f.audit_mode || hd.audit_mode || 'standard';
      ses = {
        id,
        head: hd,
        warehouse: f.warehouse_id || hd.warehouse_id,
        policy: f.policy || hd.policy,
        scope: f.scope || hd.scope,
        status: f.status || hd.status,
        title: f.title || hd.title || '',
        audit_mode: auditMode,
        zone_label: f.zone_label || hd.zone_label || '',
        blind: rows.length > 0 ? rows.every((r) => r.expected_qty == null && r.snapshot_qty == null) : !canApprove,
        lines: rows.map((r) => {
          const it = r.item || {};
          return {
            variant: r.id,
            name: it.name || '—',
            code: it.code || '',
            sku: r.sku || '',
            barcodes: Array.isArray(r.barcodes) ? r.barcodes : [],
            label: it.label || '',
            baseUnit: it.baseUnit || '',
            tracking: it.tracking || 'none',
            expiry: Boolean(it.expiry),
            counted: r.counted_qty == null ? null : Number(r.counted_qty),
            expected: r.expected_qty == null ? (r.snapshot_qty == null ? null : Number(r.snapshot_qty)) : Number(r.expected_qty),
            delta: r.delta == null ? null : Number(r.delta),
            unit_cost: r.unit_cost == null ? null : Number(r.unit_cost),
            delta_value: r.delta_value == null ? null : Number(r.delta_value),
            reason_code: r.reason_code || '',
            line_note: r.line_note || '',
            recount_requested: Boolean(r.recount_requested),
            recount_count: Number(r.recount_count || 0),
            lots: r.counted_lots || null,
            units: r.counted_units || null,
            expLots: r.expected_lots,
            expUnits: r.expected_units,
            edit: null,
          };
        }),
      };
      selfBlind = !ses.blind && auditMode === 'blind' && ses.status === 'open';
      filterTab = 'all';
      searchQ = '';
      lastScannedId = null;
    } catch (err) { mount(page, [back(), errorBox(err.message)]); return; }
    paint();
  }

  function back() { return h('button.qd-link-btn.qd-inv-back', { type: 'button', on: { click: () => showList() } }, '‹ جلسات الجرد'); }

  let tools = { save: null, approve: null };
  function syncTools() {
    const n = ses.lines.filter((l) => l.edit).length;
    if (tools.save) { tools.save.disabled = busy || !n; tools.save.textContent = `حفظ العدّ${n ? ` (${n})` : ''}`; }
    if (tools.approve) tools.approve.disabled = busy || n > 0;
  }

  function lineStats() {
    const total = ses.lines.length;
    let counted = 0;
    let overCount = 0;
    let shortCount = 0;
    let overVal = 0;
    let shortVal = 0;
    let recounts = 0;
    for (const l of ses.lines) {
      if (l.counted != null) counted += 1;
      if (l.recount_requested) recounts += 1;
      const d = l.delta;
      const dv = l.delta_value != null ? l.delta_value : (d != null && l.unit_cost != null ? d * l.unit_cost : 0);
      if (d != null && d > 0) { overCount += 1; overVal += dv; }
      if (d != null && d < 0) { shortCount += 1; shortVal += dv; }
    }
    return { total, counted, pct: total ? Math.round((counted / total) * 100) : 0, overCount, shortCount, overVal, shortVal, netVal: overVal + shortVal, recounts };
  }

  function visibleLines(showExp) {
    const q = normScan(searchQ);
    return ses.lines.filter((l) => {
      if (filterTab === 'uncounted' && l.counted != null) return false;
      if (filterTab === 'counted' && l.counted == null) return false;
      if (filterTab === 'variance' && (!showExp || !l.delta)) return false;
      if (filterTab === 'recount' && !l.recount_requested) return false;
      if (!q) return true;
      return normScan(l.name).includes(q)
        || normScan(l.code).includes(q)
        || normScan(l.sku).includes(q)
        || l.barcodes.some((bc) => normScan(bc).includes(q));
    });
  }

  /** المسح الفوري بالباركود: يبحث في السطور الحالية أولاً ثم في الكتالوج عند نطاق كل المخزن. */
  async function handleScan(rawCode, scanInput) {
    const code = normScan(rawCode);
    if (!code || busy) return;
    let line = ses.lines.find((l) =>
      l.barcodes.some((b) => normScan(b) === code)
      || (l.sku && normScan(l.sku) === code)
      || (l.code && normScan(l.code) === code));

    if (!line && ses.scope === 'warehouse') {
      try {
        const res = await list(`${base()}/items?q=${encodeURIComponent(rawCode.trim())}`);
        for (const item of (res.items || [])) {
          const v = (item.variants || []).find((x) =>
            (x.barcodes || []).some((b) => normScan(b) === code)
            || (x.sku && normScan(x.sku) === code)
            || normScan(item.code) === code);
          if (v) {
            const fx = fromItem(item, v);
            line = {
              variant: fx.variant, name: fx.name, code: fx.code, sku: v.sku || '', barcodes: v.barcodes || [],
              label: fx.label, baseUnit: fx.baseUnit, tracking: fx.tracking, expiry: fx.expiry,
              counted: null, expected: 0, delta: null, unit_cost: 0, delta_value: 0,
              reason_code: 'found', line_note: '', recount_requested: false, recount_count: 0,
              lots: null, units: null, expLots: null, expUnits: null, edit: null, added: true,
            };
            ses.lines.unshift(line);
            break;
          }
        }
      } catch { /* ignore */ }
    }

    if (!line) {
      toast(`الرمز «${rawCode.trim()}» غير موجود في هذه الجلسة.`, { kind: 'error' });
      scanInput?.select?.();
      return;
    }

    lastScannedId = line.variant;
    if (line.tracking !== 'none') {
      toast(`الصنف «${line.name}» متتبع (${line.tracking === 'serial' ? 'سيريال' : 'دفعات'}) — أدخله من زر السطر.`, { kind: 'warn' });
      searchQ = rawCode.trim();
      paint();
      return;
    }

    if (scanMode === 'add') {
      busy = true;
      const r = await command(`${base()}/commands/counts.record`, {
        session: ses.id,
        lines: [{ variant: line.variant, qty: 1, mode: 'add', ...(line.added ? { reason_code: 'found' } : {}) }],
      }, { intent: `counts.scan:${ses.id}:${line.variant}:${Date.now()}` });
      busy = false;
      if (r.ok) {
        const nextQty = (line.counted || 0) + 1;
        line.counted = nextQty;
        if (line.expected != null) {
          line.delta = nextQty - line.expected;
          if (line.unit_cost != null) line.delta_value = Number((line.delta * line.unit_cost).toFixed(3));
        }
        line.recount_requested = false;
        line.edit = null;
        toast(`✓ ${line.name} — المعدود الآن: ${qty(nextQty)}`, { kind: 'success' });
        if (scanInput) scanInput.value = '';
        paint();
        const nextScan = page.querySelector('.qd-cnt-scan-in');
        if (nextScan) nextScan.focus();
      } else {
        toast(countError(r.error, whName), { kind: 'error' });
      }
    } else {
      filterTab = 'all';
      searchQ = '';
      paint();
      const target = page.querySelector(`input[data-variant="${line.variant}"]`);
      if (target) { target.focus(); target.select(); }
    }
  }

  function paint() {
    const open = ses.status === 'open';
    const edits = ses.lines.filter((l) => l.edit);
    const st = lineStats();
    const showExp = !ses.blind && !selfBlind;
    const shown = visibleLines(showExp);
    const b = (label, fn, { primary = false, danger = false, disabled = false } = {}) =>
      h(`button.${primary ? 'qd-btn-primary' : danger ? 'qd-btn-danger' : 'qd-btn-secondary'}`, { type: 'button', disabled: busy || disabled, on: { click: fn } }, label);

    tools = {
      save: open && canCount ? b(`حفظ العدّ${edits.length ? ` (${edits.length})` : ''}`, record, { disabled: !edits.length }) : null,
      approve: open && canApprove ? b('اعتماد الجرد', approve, { primary: true, disabled: edits.length > 0 }) : null,
    };

    const scanInput = h('input.qd-cnt-scan-in', {
      type: 'search',
      dir: 'ltr',
      placeholder: 'امسح الباركود أو اكتب رمز الصنف واضغط Enter...',
      'aria-label': 'مسح الباركود للجرد الفوري',
      on: { keydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); handleScan(e.target.value, e.target); } } },
    });

    const rows = shown.map((l, i) => {
      const trCls = [
        l.recount_requested ? 'qd-cnt-row-recount' : '',
        lastScannedId === l.variant ? 'qd-cnt-row-flash' : '',
      ].filter(Boolean).join('.');
      return h(`tr${trCls ? `.${trCls}` : ''}`, {},
        h('td.qd-muted', {}, String(i + 1)),
        h('td', {},
          h('div.qd-inv-name', {}, l.label ? `${l.name} — ${l.label}` : l.name),
          h('div.qd-muted.qd-inv-sub', {},
            h('span.qd-code', { dir: 'ltr' }, l.barcodes[0] || l.sku || l.code || ''),
            ' ',
            l.tracking !== 'none' ? trackingChip(l.tracking, { expiry: l.expiry }) : null,
            l.recount_requested ? h('span.qd-chip.qd-chip-danger', {}, 'مطلوب إعادة عدّ') : null,
            l.recount_count > 0 ? h('span.qd-chip', {}, `إعادة ×${l.recount_count}`) : null),
          l.line_note ? h('div.qd-cnt-note', {}, `ملاحظة: ${l.line_note}`) : null),
        h('td', {}, countCell(l, open && canCount)),
        h('td', {}, reasonCell(l, open && canCount)),
        showExp ? h('td', { dir: 'ltr' }, l.expected == null ? '—' : qty(l.expected)) : null,
        showExp ? h('td', { dir: 'ltr' }, l.delta == null ? '—' : h(`b${l.delta < 0 ? '.qd-neg' : (l.delta > 0 ? '.qd-pos' : '')}`, {}, `${l.delta > 0 ? '+' : ''}${qty(l.delta)}`)) : null,
        showExp ? h('td', { dir: 'ltr' }, l.delta_value == null ? '—' : h(`span${l.delta_value < 0 ? '.qd-neg' : (l.delta_value > 0 ? '.qd-pos' : '')}`, {}, `${l.delta_value > 0 ? '+' : ''}${money(l.delta_value)}`)) : null,
        showExp && open && canApprove ? h('td', {},
          h('button.qd-link-btn', { type: 'button', disabled: busy, on: { click: () => requestRecount(l) } }, l.recount_requested ? 'تم الطلب' : 'إعادة عدّ')) : null,
      );
    });

    const filterBtn = (key, label, count) => h(`button.qd-cnt-tab${filterTab === key ? '.qd-cnt-tab-active' : ''}`, {
      type: 'button',
      on: { click: () => { filterTab = key; paint(); } },
    }, `${label}${count != null ? ` (${count})` : ''}`);

    mount(page, [
      back(),
      h('section.qd-card.qd-inv-wb', {},
        h('div.qd-inv-wbtop', {},
          h('div.qd-inv-wbtitle', {},
            h('b', {}, ses.title || `جرد ${whName(ses.warehouse)}`),
            chip(ses.status),
            h('span.qd-chip', {}, MODE_LABELS[ses.audit_mode] || 'جرد شامل'),
            ses.zone_label ? h('span.qd-chip.qd-cnt-zone', {}, ses.zone_label) : null,
            ses.head?.no ? h('span.qd-code', { dir: 'ltr' }, number(ses.head)) : null),
          h('div.qd-inv-wbtools', {},
            !ses.blind && open ? b(selfBlind ? 'كشف المتوقع والفروق' : 'إخفاء المتوقع (عدّ أعمى)', () => { selfBlind = !selfBlind; paint(); }) : null,
            b('طباعة محضر A4', () => printAuditReport(showExp)),
            b('تصدير CSV', () => exportCsv(showExp)),
            !open && (ses.head?.document_id || ses.head?.id || ses.id) ? journalSourceButton({ type: 'stock_document', id: ses.head?.document_id || ses.head?.id || ses.id }) : null,
            ...(open ? [
              tools.save,
              canCount && ses.scope === 'warehouse' ? b('+ صنف وجدته', addFound) : null,
              canCount ? b('إلغاء الجرد', cancel, { danger: true }) : null,
              tools.approve,
            ] : []))),

        // شريط التقدّم ومؤشرات الأثر المالي IAS 2
        h('div.qd-cnt-kpis', {},
          h('div.qd-cnt-kpi', {},
            h('span.qd-muted', {}, 'تقدّم الجرد'),
            h('b', {}, `${st.counted} من ${st.total} (${st.pct}%)`),
            h('progress.qd-cnt-prog', { value: st.counted, max: Math.max(st.total, 1) })),
          showExp ? h('div.qd-cnt-kpi', {},
            h('span.qd-muted', {}, 'الزيادة'),
            h('b.qd-pos', { dir: 'ltr' }, `+${money(st.overVal)} د.ل`),
            h('span.qd-muted.qd-inv-sub', {}, `${st.overCount} صنف`)) : null,
          showExp ? h('div.qd-cnt-kpi', {},
            h('span.qd-muted', {}, 'العجز'),
            h('b.qd-neg', { dir: 'ltr' }, `${money(st.shortVal)} د.ل`),
            h('span.qd-muted.qd-inv-sub', {}, `${st.shortCount} صنف`)) : null,
          showExp ? h('div.qd-cnt-kpi', {},
            h('span.qd-muted', {}, 'صافي الأثر المالي للفروقات'),
            h(`b${st.netVal < 0 ? '.qd-neg' : (st.netVal > 0 ? '.qd-pos' : '')}`, { dir: 'ltr' }, `${st.netVal > 0 ? '+' : ''}${money(st.netVal)} د.ل`),
            h('span.qd-muted.qd-inv-sub', {}, st.recounts ? `${st.recounts} بانتظار إعادة العدّ` : `${POLICY[ses.policy] || ''} · ${SCOPE[ses.scope] || ''}`)) : null,
        ),

        // شريط المسح التراكمي بالباركود + كاميرا الجوال
        open && canCount ? h('div.qd-cnt-scanbar', {},
          scanInput,
          h('button.qd-btn-primary.qd-cam-trigger', { type: 'button', 'aria-label': 'مسح الباركود بالكاميرا', on: { click: () => openCameraScanner({ title: 'مسح باركود الجرد بالكاميرا', continuous: scanMode === 'add', onScan: (code) => handleScan(code, page.querySelector('.qd-cnt-scan-in')) }) } }, 'مسح بالكاميرا'),
          h('div.qd-cnt-scanmode', {},
            h(`button.qd-cnt-tab${scanMode === 'add' ? '.qd-cnt-tab-active' : ''}`, { type: 'button', on: { click: () => { scanMode = 'add'; paint(); } } }, 'مسح تراكمي (+1)'),
            h(`button.qd-cnt-tab${scanMode === 'focus' ? '.qd-cnt-tab-active' : ''}`, { type: 'button', on: { click: () => { scanMode = 'focus'; paint(); } } }, 'انتقال للصنف'))) : null,

        // فلاتر الحالة + بحث سريع
        h('div.qd-cnt-filters', {},
          h('div.qd-cnt-tabs', {},
            filterBtn('all', 'الكل', st.total),
            filterBtn('uncounted', 'لم يُعدّ', st.total - st.counted),
            filterBtn('counted', 'المعدود', st.counted),
            showExp ? filterBtn('variance', 'بها فروق', st.overCount + st.shortCount) : null,
            filterBtn('recount', 'إعادة عدّ', st.recounts)),
          h('input.qd-cnt-search', {
            type: 'search',
            value: searchQ,
            placeholder: 'بحث بالاسم أو الرمز أو الباركود...',
            'aria-label': 'تصفية أصناف الجلسة',
            on: { input: (e) => { searchQ = e.target.value; paint(); } },
          })),

        (ses.blind || selfBlind) && open ? h('p.qd-muted.qd-inv-note', {}, 'وضع الجرد الأعمى مفعّل: اعدد ما تراه فعلاً دون التأثر برصيد النظام.') : null,
        ses.lines.length ? null : h('p.qd-muted.qd-inv-note', {}, open && ses.scope === 'warehouse' && canCount
          ? 'لا أصناف برصيد في هذا المخزن الآن. امسح باركود أي صنف تجده أو أضفه بزر «+ صنف وجدته».'
          : 'لا أصناف في هذا الجرد.'),
        h('div.qd-table-wrap', {}, h('table.qd-table.qd-inv-lines', {},
          h('thead', {}, h('tr', {}, ...[
            'م', 'الصنف والباركود', 'المعدود', 'سبب الفرق',
            ...(showExp ? ['المتوقع', 'الفرق', 'الأثر المالي (د.ل)'] : []),
            ...(showExp && open && canApprove ? ['إجراء'] : []),
          ].map((t) => h('th', {}, t)))),
          h('tbody', {}, ...rows))),
        msg),
    ]);
  }

  function reasonCell(l, editable) {
    const cur = l.edit && 'reason_code' in l.edit ? l.edit.reason_code : (l.reason_code || '');
    if (!editable) return REASON_MAP[cur] || '—';
    return h('select.qd-cnt-reason', {
      'aria-label': `سبب الفرق لصنف ${l.name}`,
      on: { change: (e) => {
        const val = e.target.value;
        if (!l.edit) {
          if (l.tracking === 'serial' && l.units) l.edit = { units: l.units.map((u) => u.code), reason_code: val };
          else if (l.tracking === 'lot' && l.lots) l.edit = { lots: l.lots, reason_code: val };
          else if (l.counted != null) l.edit = { qty: l.counted, reason_code: val };
          else l.reason_code = val;
        } else {
          l.edit.reason_code = val;
        }
        syncTools();
      } },
    }, ...REASONS.map(([k, lbl]) => h('option', { value: k, selected: cur === k }, lbl)));
  }

  function countCell(l, editable) {
    if (l.tracking === 'serial') {
      const n = (l.edit?.units || l.units || []).length;
      const has = l.edit?.units || l.units;
      return h(`button.qd-inv-trk${has ? '.qd-good' : '.qd-bad'}`, { type: 'button', disabled: !editable && !has, on: { click: async () => {
        if (!editable) return;
        const got = await scanDialog({ title: `قطع «${l.name}» الموجودة`, initial: (l.edit?.units || (l.units || []).map((u) => u.code)), hint: 'امسح كل قطعة تجدها في المخزن. القطعة غير الممسوحة تُعدّ مفقودة عند الاعتماد.' });
        if (got) { l.edit = { ...(l.edit || {}), units: got }; paint(); }
      } } }, has ? `${n} قطعة${l.edit ? ' (لم تُحفظ)' : ''}` : 'امسح القطع');
    }
    if (l.tracking === 'lot') {
      const lots = l.edit?.lots || l.lots;
      return h(`button.qd-inv-trk${lots ? '.qd-good' : '.qd-bad'}`, { type: 'button', on: { click: () => editable && editLots(l) } },
        lots ? `${lots.length} دفعة · ${qty(lots.reduce((a, x) => a + Number(x.qty || 0), 0))}${l.edit ? ' (لم تُحفظ)' : ''}` : 'أدخل الدفعات');
    }
    if (!editable) return l.counted == null ? '—' : qty(l.counted);
    const v = l.edit && l.edit.qty != null ? l.edit.qty : l.counted;
    return h('input.qd-inv-num', {
      inputmode: 'decimal',
      dir: 'ltr',
      'data-variant': l.variant,
      value: v == null ? '' : String(v),
      'aria-label': `المعدود من ${l.name}`,
      on: { input: (e) => {
        const n = num(e.target.value);
        if (Number.isFinite(n) && n >= 0) l.edit = { ...(l.edit || {}), qty: n };
        else l.edit = null;
        syncTools();
      } },
    });
  }

  async function addFound() {
    const got = await pickItems({ title: 'أصناف وجدتها في المخزن', warehouse: ses.warehouse, withQty: false, exclude: [] });
    for (const { item, variant } of got) {
      if (ses.lines.some((l) => l.variant === variant.id)) continue;
      const x = fromItem(item, variant);
      ses.lines.push({
        variant: x.variant, name: x.name, code: x.code, sku: variant.sku || '', barcodes: variant.barcodes || [],
        label: x.label, baseUnit: x.baseUnit, tracking: x.tracking, expiry: x.expiry,
        counted: null, expected: null, delta: null, unit_cost: null, delta_value: null,
        reason_code: 'found', line_note: '', recount_requested: false, recount_count: 0,
        lots: null, units: null, expLots: null, expUnits: null, edit: null, added: true,
      });
    }
    paint();
  }

  async function editLots(l) {
    const seed = (l.edit?.lots || l.lots || (ses.blind ? null : (l.expLots || []).map((x) => ({ ...x, qty: NaN }))) || []).map((x) => ({ lot: x.lot || null, lot_no: x.lot_no || '', expiry: x.expiry || '', qty: Number.isFinite(Number(x.qty)) ? Number(x.qty) : NaN }));
    const got = await openDialog((panel, close) => {
      const rows = seed.length ? seed : [{ lot: null, lot_no: '', expiry: '', qty: NaN }];
      const box = h('div');
      const draw = () => mount(box, rows.map((x, i) => h('div.qd-inv-unit-row', {},
        h('input', { value: x.lot_no, placeholder: 'رقم الدفعة', dir: 'ltr', disabled: Boolean(x.lot), 'aria-label': 'رقم الدفعة', on: { input: (e) => { x.lot_no = e.target.value.trim(); } } }),
        l.expiry ? h('input', { type: 'date', value: x.expiry ? String(x.expiry).slice(0, 10) : '', disabled: Boolean(x.lot), 'aria-label': 'تاريخ الانتهاء', on: { change: (e) => { x.expiry = e.target.value; } } }) : null,
        h('input', { value: Number.isFinite(x.qty) ? String(x.qty) : '', inputmode: 'decimal', dir: 'ltr', placeholder: 'المعدود', 'aria-label': 'الكمية المعدودة', on: { input: (e) => { x.qty = num(e.target.value); } } }),
        h('button.qd-link-btn', { type: 'button', 'aria-label': 'حذف الدفعة', on: { click: () => { rows.splice(i, 1); draw(); } } }, '✕'))));
      draw();
      mount(panel, [h('h2', {}, `دفعات «${l.name}»`), h('p.qd-muted', {}, 'سطر لكل دفعة وجدتها. الدفعة غير المذكورة تُعدّ صفراً عند الاعتماد.'), box,
        h('button.qd-link-btn', { type: 'button', on: { click: () => { rows.push({ lot: null, lot_no: '', expiry: '', qty: NaN }); draw(); } } }, '+ دفعة'),
        h('div.qd-modal-actions', {}, h('button.qd-btn-secondary', { type: 'button', on: { click: () => close(undefined) } }, 'إلغاء'),
          h('button.qd-btn-primary', { type: 'button', on: { click: () => close(rows.filter((x) => (x.lot || x.lot_no) && Number.isFinite(x.qty))) } }, 'حفظ'))]);
    });
    if (got) { l.edit = { ...(l.edit || {}), lots: got }; paint(); }
  }

  async function requestRecount(l) {
    const note = await reasonDialog({
      title: `طلب إعادة عدّ «${l.name}»`,
      message: 'سيظهر تنبيه واضح للعادّ لإعادة التحقق من الكمية الفعلية قبل اعتماد الجرد.',
      confirmLabel: 'إرسال طلب إعادة العدّ',
    });
    if (!note) return;
    if (await run('counts.request_recount', { session: ses.id, variants: [l.variant], note })) {
      toast('تم إرسال طلب إعادة العدّ.', { kind: 'success' });
      openSession(ses.id, ses.head);
    }
  }

  function printAuditReport(showExp) {
    const st = lineStats();
    const docNo = ses.head?.no ? number(ses.head) : ses.id.slice(0, 8);
    const qrPayload = `QAYD-AUDIT|${docNo}|${whName(ses.warehouse)}|${ses.status}|${showExp ? st.netVal.toFixed(3) : 'BLIND'}`;
    const sheet = printSheetA4(
      h('div.qd-cnt-print-head', {},
        h('div', {},
          h('h1', {}, ses.title ? `محضر جرد مخزون — ${ses.title}` : 'محضر جرد مخزون رسمي'),
          h('p', {}, `رقم الجلسة: ${docNo} · المخزن: ${whName(ses.warehouse)}${ses.zone_label ? ` · المنطقة: ${ses.zone_label}` : ''}`),
          h('p', {}, `النوع: ${MODE_LABELS[ses.audit_mode] || 'جرد شامل'} · الطريقة: ${POLICY[ses.policy] || ''} · الحالة: ${STATUS_WORDS[ses.status] || ses.status}`)),
        h('div.qd-cnt-print-qr', {}, qrSvg(qrPayload, { className: 'qd-print-qr' }))),
      h('table.qd-table', {},
        h('thead', {}, h('tr', {}, ...[
          'م', 'الصنف', 'الباركود / رمز الصنف', 'المعدود', 'السبب',
          ...(showExp ? ['المتوقع', 'الفرق', 'الأثر (د.ل)'] : []),
        ].map((t) => h('th', {}, t)))),
        h('tbody', {}, ...ses.lines.map((l, i) => h('tr', {},
          h('td', {}, String(i + 1)),
          h('td', {}, l.label ? `${l.name} — ${l.label}` : l.name),
          h('td', { dir: 'ltr' }, l.barcodes[0] || l.sku || l.code || '—'),
          h('td', { dir: 'ltr' }, l.counted == null ? '—' : qty(l.counted)),
          h('td', {}, REASON_MAP[l.reason_code] || '—'),
          showExp ? h('td', { dir: 'ltr' }, l.expected == null ? '—' : qty(l.expected)) : null,
          showExp ? h('td', { dir: 'ltr' }, l.delta == null ? '—' : qty(l.delta)) : null,
          showExp ? h('td', { dir: 'ltr' }, l.delta_value == null ? '—' : money(l.delta_value)) : null)))),
      showExp ? h('p.qd-cnt-print-tot', {}, `ملخص الأثر المالي للجرد: الزيادة +${money(st.overVal)} د.ل · العجز ${money(st.shortVal)} د.ل · الصافي ${money(st.netVal)} د.ل`) : null,
      h('div.qd-cnt-sigs', {},
        h('div.qd-cnt-sig', {}, h('b', {}, 'العادّ / لجنة الجرد'), h('span', {}, 'الاسم والتوقيع: __________________')),
        h('div.qd-cnt-sig', {}, h('b', {}, 'أمين المخزن'), h('span', {}, 'الاسم والتوقيع: __________________')),
        h('div.qd-cnt-sig', {}, h('b', {}, 'المدير المعتمِد'), h('span', {}, 'الاسم والتوقيع: __________________'))),
    );
    const old = document.querySelector('.qd-cnt-print-sheet');
    if (old) old.remove();
    sheet.classList.add('qd-cnt-print-sheet');
    for (const el of document.querySelectorAll('.qd-print-sheet.qd-print-active')) el.classList.remove('qd-print-active');
    sheet.classList.add('qd-print-active');
    document.body.append(sheet);
    window.print();
  }

  function exportCsv(showExp) {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const headers = ['م', 'الصنف', 'الباركود', 'رمز الصنف', 'المعدود', 'سبب الفرق', 'إعادة عدّ', ...(showExp ? ['المتوقع', 'الفرق', 'تكلفة الوحدة', 'الأثر المالي'] : [])];
    const rows = ses.lines.map((l, i) => [
      i + 1,
      l.label ? `${l.name} — ${l.label}` : l.name,
      l.barcodes[0] || '',
      l.sku || l.code || '',
      l.counted ?? '',
      REASON_MAP[l.reason_code] || '',
      l.recount_requested ? 'نعم' : 'لا',
      ...(showExp ? [l.expected ?? '', l.delta ?? '', l.unit_cost ?? '', l.delta_value ?? ''] : []),
    ]);
    const csv = `\uFEFF${[headers, ...rows].map((r) => r.map(esc).join(',')).join('\r\n')}`;
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', { href: url, download: `qayd-count-${ses.head?.no ? number(ses.head) : ses.id.slice(0, 8)}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('تم تصدير ملف CSV.', { kind: 'success' });
  }

  async function run(type, payload) {
    busy = true; mount(msg, []); paint();
    const r = await command(`${base()}/commands/${type}`, payload, { intent: `${type}:${ses.id}` });
    busy = false;
    if (r.ok) return r.result?.result || r.result || true;
    if (r.unknown) mount(msg, unknownOutcomeNotice(r.retry, { onSuccess: () => openSession(ses.id, ses.head), onError: (e) => mount(msg, errorBox(countError(e, whName))) }));
    else mount(msg, errorBox(countError(r.error, whName)));
    paint();
    return null;
  }

  async function record() {
    const lines = ses.lines.filter((l) => l.edit).map((l) => {
      const reason = l.edit.reason_code !== undefined ? l.edit.reason_code : (l.reason_code || undefined);
      const extra = reason ? { reason_code: reason } : {};
      if (l.edit.units) return { variant: l.variant, units: l.edit.units, ...extra };
      if (l.edit.lots) return { variant: l.variant, lots: l.edit.lots.map((x) => (x.lot ? { lot: x.lot, qty: x.qty } : { lot_no: x.lot_no, ...(x.expiry ? { expiry: x.expiry } : {}), qty: x.qty })), ...extra };
      return { variant: l.variant, qty: l.edit.qty, ...extra };
    });
    if (await run('counts.record', { session: ses.id, lines })) { toast('حُفظ العدّ بنجاح.', { kind: 'success' }); openSession(ses.id, ses.head); }
  }

  async function approve() {
    const left = ses.lines.filter((l) => l.counted == null && !l.lots && !l.units).length;
    const rec = ses.lines.filter((l) => l.recount_requested).length;
    const warn = [
      rec ? `تنبيه: ${rec} صنفاً لا يزال بانتظار إعادة العدّ. ` : '',
      left ? `${left} صنفاً لم يُعدّ بعد، ويبقى رصيده كما هو. ` : '',
    ].join('');
    const why = await reasonDialog({ title: 'اعتماد الجرد', message: `${warn}تُطبَّق الفروق على المخزون بمستند واحد، والقطع الناقصة تصير مفقودة. لا رجوع عن هذا.`, confirmLabel: 'اعتماد نهائي' });
    if (!why) return;
    if (await run('counts.approve', { session: ses.id, reason: why })) { toast('اعتُمد الجرد وطُبّقت الفروق المحاسبية والمخزنية.', { kind: 'success' }); openSession(ses.id, ses.head); }
  }

  async function cancel() {
    const why = await reasonDialog({ title: 'إلغاء الجرد', message: 'يُلغى العدّ كله، ويرجع البيع والحركة على الأصناف المجمّدة.', confirmLabel: 'إلغاء الجرد', danger: true });
    if (why && await run('counts.cancel', { session: ses.id, reason: why })) { toast('أُلغي الجرد.'); showList(); }
  }

  showList();
});
