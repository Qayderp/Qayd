// التقارير المحاسبية الاحترافية (المرحلتان 3 و 4.5):
// يومية الصندوق بعمودين (3 أوضاع + الحساب المقابل)، الأستاذ العام المعزز (مع تصفير الافتتاحي وتجميع السطور المكررة)،
// أستاذ مراكز التكلفة، ميزان المراجعة الشهري (12 شهراً)، كشف حساب عميل/مورد، القوائم الكلاسيكية T-Form + إيضاحات تلقائية،
// التدفقات النقدية وتدفقات الشيكات، الموازنة مقابل الفعلي، المراجعة الداخلية والاستعادة،
// دفتر اليومية المخصّص، والمركز المالي المقارن (سنتان).
// جميع الجداول تدعم التحكم بإظهار/إخفاء الأعمدة + النقر المزدوج (Drill-Down) لفتح أصل القيد + CSV و A4.
import { h, mount, skeleton } from '../dom.js';
import { get, command } from '../api.js';
import { openDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { accountingError } from '../labels.js';
import { money } from '../format.js';
import { base, day, today, loadAll, filterChips } from './accounting-common.js';
import { companyName, downloadCsv, num, printReport, amt } from './report-common.js';

const SOURCE_TYPE_AR = {
  manual: 'قيد يدوي',
  sales_invoice: 'فاتورة مبيعات',
  sale: 'فاتورة مبيعات',
  pos_sale: 'مبيعات نقطة بيع',
  sales_return: 'مرتجع مبيعات',
  purchase_invoice: 'فاتورة مشتريات',
  purchase: 'فاتورة مشتريات',
  purchase_return: 'مرتجع مشتريات',
  payment: 'سند مالي',
  receipt: 'سند قبض',
  disbursement: 'سند صرف',
  cheque: 'ورقة مالية',
  cheque_action: 'حركة شيك',
  reversal: 'قيد عكسي',
  opening: 'رصيد افتتاحي',
  closing: 'قيد إقفال',
  stock_adjustment: 'تسوية مخزون',
  inventory_count: 'جرد مخزني',
  stock_transfer: 'مناقلة مخزنية',
  production: 'تصنيع وتجميع',
  bom: 'تصنيع وتجميع',
  treasury_transfer: 'تحويل خزينة',
  expense: 'مصروف',
  payroll: 'رواتب',
};
const srcAr = (k) => SOURCE_TYPE_AR[k] || k || 'قيد يدوي';

/** فتح أصل القيد المحاسبي في نافذة منبثقة عند النقر المزدوج (Drill-Down) */
export async function openJournalDrillDown(entryId) {
  if (!entryId) return;
  try {
    const entry = await get(`${base()}/journal/${entryId}`);
    openDialog((panel, close) => {
      const lines = entry.lines || [];
      mount(panel, [
        h('h2', {}, `أصل القيد المحاسبي #${entry.number || entry.no || ''}`),
        h('p.qd-muted', {}, `التاريخ: ${day(entry.entry_date)} · النوع: ${srcAr(entry.kind)}${entry.description ? ` · ${entry.description}` : ''}`),
        h('div.qd-table-wrap', {},
          h('table.qd-table', {},
            h('thead', {}, h('tr', {}, h('th', {}, 'الحساب'), h('th.qd-num', {}, 'مدين'), h('th.qd-num', {}, 'دائن'), h('th', {}, 'البيان'))),
            h('tbody', {}, ...lines.map((l) => {
              const v = Number(l.amount || 0);
              return h('tr', {},
                h('td', {}, h('span.qd-code', { dir: 'ltr' }, `${l.account_code || ''} `), l.account_name || l.account_id),
                h('td.qd-num', {}, v > 0 ? money(v) : ''),
                h('td.qd-num', {}, v < 0 ? money(-v) : ''),
                h('td', {}, l.memo || ''),
              );
            })),
          )),
        h('div.qd-modal-actions', {}, h('button.qd-btn-primary', { type: 'button', on: { click: () => close(true) } }, 'إغلاق')),
      ]);
    });
  } catch (err) {
    toast(accountingError(err) || 'تعذّر فتح أصل القيد.', { kind: 'error' });
  }
}

/** أداة التحكم بإظهار/إخفاء الأعمدة لأي تقرير */
export function columnTogglePanel(cols, hiddenSet, onToggle) {
  return h('div.qd-col-panel', {},
    h('span.qd-muted', {}, 'الأعمدة:'),
    ...cols.map((c) => h('label', {},
      h('input', {
        type: 'checkbox',
        checked: !hiddenSet.has(c.key),
        on: { change: () => { if (hiddenSet.has(c.key)) hiddenSet.delete(c.key); else hiddenSet.add(c.key); onToggle(); } },
      }),
      c.label,
    )),
  );
}

/** 1) يومية الصندوق والبنك بعمودين (وارد / صادر) — 3 أوضاع عرض + فلتر الحساب المقابل + Drill-Down */
export async function renderDailyTreasury(ctx) {
  const { page, back, head, select, dateInput, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'يومية الصندوق والبنك (بعمودين)';
  mount(page, [back(), head(title), skeleton(4)]);
  let treasuries = [];
  let accounts = [];
  try {
    [treasuries, accounts] = await Promise.all([
      loadAll(`${base()}/treasuries`),
      loadAll(`${base()}/accounts`),
    ]);
  } catch (err) { if (my === getSeq()) failed(title, err); return; }
  if (my !== getSeq()) return;

  if (!st.cash.treasury && treasuries.length) st.cash.treasury = treasuries[0].id;
  const bar = h('div.qd-card.qd-rep-bar', {},
    select('الخزينة / البنك', treasuries.map((t) => [t.id, t.name]), st.cash.treasury, (v) => { st.cash.treasury = v; render(); }),
    select('وضع العرض', [
      ['detailed', '1 · تفصيلي (وارد مقابل صادر)'],
      ['open_move', '2 · رصيد افتتاحي + حركة'],
      ['daily', '3 · إجماليات يومية'],
    ], st.cash.mode, (v) => { st.cash.mode = v; render(); }),
    select('الحساب المقابل', [['', 'كل الحسابات'], ...accounts.filter((a) => a.is_posting).map((a) => [a.id, `${a.code} — ${a.name}`])], st.cash.counter, (v) => { st.cash.counter = v; render(); }),
    dateInput('من', st.f.from, (v) => { st.f.from = v; render(); }),
    dateInput('إلى', st.f.to, (v) => { st.f.to = v; render(); }),
  );
  if (!st.cash.treasury) {
    mount(page, [back(), head(title), bar, h('p.qd-muted', {}, 'لا توجد خزائن أو بنوك مسجّلة بعد.')]);
    return;
  }

  let rows = [];
  try {
    const qs = new URLSearchParams({ treasury: st.cash.treasury, from: st.f.from, to: st.f.to });
    if (st.cash.counter) qs.set('counter_account', st.cash.counter);
    rows = await loadAll(`${base()}/reports/treasury-daily?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  const opening = rows.length ? Number(rows[0].opening || 0) : 0;
  const totalIn = rows.reduce((s, r) => s + Number(r.debit || 0), 0);
  const totalOut = rows.reduce((s, r) => s + Number(r.credit || 0), 0);
  const closing = opening + totalIn - totalOut;
  const inRows = rows.filter((r) => Number(r.debit) > 0);
  const outRows = rows.filter((r) => Number(r.credit) > 0);

  const kpis = h('div.qd-kpi-strip', {},
    h('div.qd-kpi-box', {}, h('small', {}, 'الرصيد الافتتاحي'), h('strong', { dir: 'ltr' }, money(opening))),
    h('div.qd-kpi-box', {}, h('small', {}, 'إجمالي الوارد (المقبوضات)'), h('strong', { dir: 'ltr' }, money(totalIn))),
    h('div.qd-kpi-box', {}, h('small', {}, 'إجمالي الصادر (المدفوعات)'), h('strong', { dir: 'ltr' }, money(totalOut))),
    h('div.qd-kpi-box', {}, h('small', {}, 'الرصيد الختامي'), h('strong', { dir: 'ltr' }, money(closing))),
  );

  let bodyEl;
  if (st.cash.mode === 'detailed') {
    const sideTable = (sideTitle, listRows, key, totalVal) => h('div.qd-tform-side', {},
      h('div.qd-tform-head', {}, h('span', {}, sideTitle), h('span', { dir: 'ltr' }, money(totalVal))),
      h('div.qd-table-wrap', {},
        h('table.qd-table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'التاريخ'), h('th', {}, 'القيد'), h('th', {}, 'الحساب المقابل'), h('th', {}, 'البيان'), h('th.qd-num', {}, 'المبلغ'))),
          h('tbody', {}, ...(listRows.length ? listRows.map((r) => h('tr.qd-drill-row', {
            title: 'انقر مرتين لفتح أصل القيد',
            on: { dblclick: () => openJournalDrillDown(r.entry_id) },
          },
            h('td', { dir: 'ltr' }, day(r.entry_date)),
            h('td', { dir: 'ltr' }, `#${r.entry_no}`),
            h('td', {}, r.counter_name ? `${r.counter_code} ${r.counter_name}` : '—'),
            h('td', {}, r.description || ''),
            h('td.qd-num', {}, money(r[key])),
          )) : [h('tr', {}, h('td', { colspan: 5 }, h('span.qd-muted', {}, 'لا توجد حركات')))])),
        )),
      h('div.qd-tform-foot', {}, h('span', {}, 'الإجمالي'), h('span', { dir: 'ltr' }, money(totalVal))),
    );
    bodyEl = h('div.qd-tform-grid', {},
      sideTable('الوارد (المقبوضات)', inRows, 'debit', totalIn),
      sideTable('الصادر (المدفوعات)', outRows, 'credit', totalOut),
    );
  } else if (st.cash.mode === 'daily') {
    const byDay = new Map();
    rows.forEach((r) => {
      const d = day(r.entry_date);
      const cur = byDay.get(d) || { date: d, deb: 0, cred: 0, count: 0 };
      cur.deb += Number(r.debit || 0);
      cur.cred += Number(r.credit || 0);
      cur.count += 1;
      byDay.set(d, cur);
    });
    let runBal = opening;
    bodyEl = h('table.qd-table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'التاريخ'), h('th.qd-num', {}, 'عدد الحركات'), h('th.qd-num', {}, 'الوارد'), h('th.qd-num', {}, 'الصادر'), h('th.qd-num', {}, 'الرصيد التراكمي'))),
      h('tbody', {}, ...Array.from(byDay.values()).map((d) => {
        runBal += d.deb - d.cred;
        return h('tr', {}, h('td', { dir: 'ltr' }, d.date), h('td.qd-num', {}, String(d.count)), h('td.qd-num', {}, money(d.deb)), h('td.qd-num', {}, money(d.cred)), h('td.qd-num', {}, money(runBal)));
      })),
    );
  } else {
    let runBal = opening;
    bodyEl = h('table.qd-table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'التاريخ'), h('th', {}, 'القيد'), h('th', {}, 'الحساب المقابل'), h('th', {}, 'البيان'), h('th.qd-num', {}, 'وارد'), h('th.qd-num', {}, 'صادر'), h('th.qd-num', {}, 'الرصيد'))),
      h('tbody', {},
        h('tr.qd-rep-total', {}, h('td', { colspan: 6 }, 'الرصيد الافتتاحي'), h('td.qd-num', {}, money(opening))),
        ...rows.map((r) => {
          runBal += Number(r.debit || 0) - Number(r.credit || 0);
          return h('tr.qd-drill-row', { on: { dblclick: () => openJournalDrillDown(r.entry_id) } },
            h('td', { dir: 'ltr' }, day(r.entry_date)), h('td', { dir: 'ltr' }, `#${r.entry_no}`),
            h('td', {}, r.counter_name || '—'), h('td', {}, r.description || ''),
            h('td.qd-num', {}, amt(r.debit, { blankZero: true })), h('td.qd-num', {}, amt(r.credit, { blankZero: true })),
            h('td.qd-num', {}, money(runBal)));
        })),
    );
  }

  mount(page, [
    back(), head(title), bar, kpis,
    sheet(title, `من ${st.f.from} إلى ${st.f.to}`, bodyEl, {
      onCsv: () => downloadCsv(`يومية-الصندوق_${st.f.from}.csv`, [companyName(), title, `من ${st.f.from} إلى ${st.f.to}`, ''],
        ['التاريخ', 'القيد', 'الحساب المقابل', 'البيان', 'وارد', 'صادر'],
        rows.map((r) => [day(r.entry_date), `#${r.entry_no}`, r.counter_name || '', r.description || '', num(r.debit), num(r.credit)])),
      onPrint: () => printReport({ title, period: `من ${st.f.from} إلى ${st.f.to}`, scope: 'الشركة', table: bodyEl.cloneNode(true), wide: true }),
    }),
    h('p.qd-muted.qd-inv-note', {}, 'تلميح: انقر مرتين على أي حركة لفتح أصل القيد المحاسبي.'),
  ]);
}

/** 2) دفتر الأستاذ العام المعزز (رئيسي/فرعي/عمليات + الحساب المقابل + بحث الشرح + غير المرحّل + تصفير الافتتاحي + تجميع المكرر + إخفاء الأعمدة) */
export async function renderEnhancedLedger(ctx) {
  const { page, back, head, select, dateInput, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'دفتر الأستاذ العام المعزز';
  mount(page, [back(), head(title), skeleton(4)]);
  let accounts = [];
  let centers = [];
  try {
    [accounts, centers] = await Promise.all([
      loadAll(`${base()}/accounts`),
      loadAll(`${base()}/cost-centers`).catch(() => []),
    ]);
  } catch (err) { if (my === getSeq()) failed(title, err); return; }
  if (my !== getSeq()) return;

  if (!st.el.account && accounts.length) st.el.account = (accounts.find((a) => a.is_posting) || accounts[0]).id;
  const bar = h('div.qd-card.qd-rep-bar', {},
    select('الحساب (رئيسي / فرعي / عمليات)', accounts.map((a) => [a.id, `${a.code} — ${a.name}${a.is_posting ? '' : ' (تجميعي)'}`]), st.el.account, (v) => { st.el.account = v; render(); }),
    select('الحساب المقابل', [['', 'كل الحسابات'], ...accounts.filter((a) => a.is_posting).map((a) => [a.id, `${a.code} — ${a.name}`])], st.el.counter, (v) => { st.el.counter = v; render(); }),
    select('مركز التكلفة', [['', 'الكل'], ...centers.map((c) => [c.id, `${c.code} — ${c.name}`])], st.el.cc, (v) => { st.el.cc = v; render(); }),
    h('label.qd-inv-field', {}, h('span', {}, 'بحث في الشرح'), h('input', {
      type: 'search', value: st.el.q, placeholder: 'كلمة من البيان...',
      on: { change: (e) => { st.el.q = e.target.value; render(); } },
    })),
    dateInput('من', st.f.from, (v) => { st.f.from = v; render(); }),
    dateInput('إلى', st.f.to, (v) => { st.f.to = v; render(); }),
    h('label.qd-rep-check', {}, h('input', { type: 'checkbox', checked: st.el.unposted, on: { change: (e) => { st.el.unposted = e.target.checked; render(); } } }), 'تضمين المسودات غير المرحّلة'),
    h('label.qd-rep-check', {}, h('input', { type: 'checkbox', checked: st.el.hideOpen, on: { change: (e) => { st.el.hideOpen = e.target.checked; render(); } } }), 'تصفير رصيد بداية المدة'),
    h('label.qd-rep-check', {}, h('input', { type: 'checkbox', checked: Boolean(st.el.groupDup), on: { change: (e) => { st.el.groupDup = e.target.checked; render(); } } }), 'تجميع الحسابات المكررة في نفس السند'),
  );

  let rawRows = [];
  try {
    const qs = new URLSearchParams({ from: st.f.from, to: st.f.to });
    if (st.f.branch) qs.set('branch', st.f.branch);
    if (st.el.cc) qs.set('cost_center', st.el.cc);
    if (st.el.counter) qs.set('counter_account', st.el.counter);
    if (st.el.q.trim()) qs.set('q', st.el.q.trim());
    if (st.el.unposted) qs.set('include_unposted', 'true');
    rawRows = await loadAll(`${base()}/reports/ledger-enhanced/${st.el.account}?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  const opening = st.el.hideOpen ? 0 : (rawRows.length ? Number(rawRows[0].opening || 0) : 0);
  let rows = rawRows;
  if (st.el.groupDup && rawRows.length) {
    const grouped = new Map();
    for (const r of rawRows) {
      const k = `${r.entry_id || r.entry_no}::${r.account_code}`;
      const ex = grouped.get(k);
      if (ex) {
        ex.debit += Number(r.debit || 0);
        ex.credit += Number(r.credit || 0);
        if (r.description && !ex.description.includes(r.description)) ex.description = `${ex.description} / ${r.description}`;
      } else {
        grouped.set(k, { ...r, debit: Number(r.debit || 0), credit: Number(r.credit || 0), description: r.description || '' });
      }
    }
    let run = opening;
    rows = Array.from(grouped.values()).map((r) => {
      run += r.debit - r.credit;
      return { ...r, running: run, opening };
    });
  }

  const COLS = [
    { key: 'date', label: 'التاريخ' },
    { key: 'no', label: 'القيد' },
    { key: 'account', label: 'الحساب' },
    { key: 'counter', label: 'الحساب المقابل' },
    { key: 'desc', label: 'الشرح / البيان' },
    { key: 'debit', label: 'مدين', num: true },
    { key: 'credit', label: 'دائن', num: true },
    { key: 'running', label: 'الرصيد الجاري', num: true },
  ];
  const visible = COLS.filter((c) => !st.el.hiddenCols.has(c.key));

  const buildTable = () => h('table.qd-table.qd-rep-table', {},
    h('thead', {}, h('tr', {}, ...visible.map((c) => h(`th${c.num ? '.qd-num' : ''}`, {}, c.label)))),
    h('tbody', {},
      st.el.hideOpen ? null : h('tr.qd-rep-total', {}, h('td', { colspan: Math.max(1, visible.length - 1) }, 'الرصيد الافتتاحي'), h('td.qd-num', {}, money(opening))),
      ...(rows.length ? rows.map((r) => {
        const vals = {
          date: day(r.entry_date),
          no: r.is_posted ? `#${r.entry_no}` : 'مسودة',
          account: `${r.account_code} ${r.account_name}`,
          counter: r.counter_name || '—',
          desc: r.description || '',
          debit: amt(r.debit, { blankZero: true }),
          credit: amt(r.credit, { blankZero: true }),
          running: money(st.el.hideOpen && !st.el.groupDup ? (Number(r.running) - Number(r.opening || 0)) : r.running),
        };
        return h('tr.qd-drill-row', {
          title: r.is_posted ? 'انقر مرتين لفتح أصل القيد' : 'مسودة غير مرحّلة',
          on: { dblclick: () => { if (r.is_posted) openJournalDrillDown(r.entry_id); } },
        }, ...visible.map((c) => h(`td${c.num ? '.qd-num' : ''}`, {}, vals[c.key])));
      }) : [h('tr', {}, h('td', { colspan: visible.length }, h('span.qd-muted', {}, 'لا توجد حركات في هذه الفترة.')))]),
    ),
  );

  mount(page, [
    back(), head(title), bar,
    columnTogglePanel(COLS, st.el.hiddenCols, render),
    sheet(title, `من ${st.f.from} إلى ${st.f.to}`, buildTable(), {
      onCsv: () => downloadCsv(`دفتر-الأستاذ_${st.f.from}.csv`, [companyName(), title, `من ${st.f.from} إلى ${st.f.to}`, ''],
        visible.map((c) => c.label),
        rows.map((r) => visible.map((c) => ({ date: day(r.entry_date), no: r.is_posted ? `#${r.entry_no}` : 'مسودة', account: `${r.account_code} ${r.account_name}`, counter: r.counter_name || '', desc: r.description || '', debit: num(r.debit), credit: num(r.credit), running: num(r.running) }[c.key])))),
      onPrint: () => printReport({ title, period: `من ${st.f.from} إلى ${st.f.to}`, scope: 'الشركة', table: buildTable(), wide: true }),
    }),
  ]);
}

/** 3) دفتر أستاذ مراكز التكلفة */
export async function renderCostCenterLedger(ctx) {
  const { page, back, head, select, dateInput, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'دفتر أستاذ مراكز التكلفة';
  mount(page, [back(), head(title), skeleton(4)]);
  let centers = [];
  let rows = [];
  try {
    centers = await loadAll(`${base()}/cost-centers`);
    const qs = new URLSearchParams({ from: st.f.from, to: st.f.to });
    if (st.cc.center) qs.set('cost_center', st.cc.center);
    rows = await loadAll(`${base()}/reports/cost-center-ledger?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err); return; }
  if (my !== getSeq()) return;

  const bar = h('div.qd-card.qd-rep-bar', {},
    select('مركز التكلفة', [['', 'كل مراكز التكلفة'], ...centers.map((c) => [c.id, `${c.code} — ${c.name}`])], st.cc.center, (v) => { st.cc.center = v; render(); }),
    dateInput('من', st.f.from, (v) => { st.f.from = v; render(); }),
    dateInput('إلى', st.f.to, (v) => { st.f.to = v; render(); }),
  );
  const totDr = rows.reduce((s, r) => s + Number(r.debit || 0), 0);
  const totCr = rows.reduce((s, r) => s + Number(r.credit || 0), 0);
  const buildTable = () => h('table.qd-table.qd-rep-table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'التاريخ'), h('th', {}, 'القيد'), h('th', {}, 'مركز التكلفة'), h('th', {}, 'الحساب'), h('th', {}, 'البيان'), h('th.qd-num', {}, 'مدين'), h('th.qd-num', {}, 'دائن'))),
    h('tbody', {},
      ...(rows.length ? rows.map((r) => h('tr.qd-drill-row', { on: { dblclick: () => openJournalDrillDown(r.entry_id) } },
        h('td', { dir: 'ltr' }, day(r.entry_date)), h('td', { dir: 'ltr' }, `#${r.entry_no}`),
        h('td', {}, `${r.cc_code} ${r.cc_name}`), h('td', {}, `${r.account_code} ${r.account_name}`),
        h('td', {}, r.description || ''), h('td.qd-num', {}, amt(r.debit, { blankZero: true })), h('td.qd-num', {}, amt(r.credit, { blankZero: true })),
      )) : [h('tr', {}, h('td', { colspan: 7 }, h('span.qd-muted', {}, 'لا توجد قيود مربوطة بمراكز تكلفة في هذه الفترة.')))]),
      h('tr.qd-rep-total', {}, h('td', { colspan: 5 }, 'الإجمالي'), h('td.qd-num', {}, money(totDr)), h('td.qd-num', {}, money(totCr))),
    ),
  );
  mount(page, [back(), head(title), bar, sheet(title, `من ${st.f.from} إلى ${st.f.to}`, buildTable(), {
    onCsv: () => downloadCsv(`أستاذ-مراكز-التكلفة_${st.f.from}.csv`, [companyName(), title, `من ${st.f.from} إلى ${st.f.to}`, ''],
      ['التاريخ', 'القيد', 'مركز التكلفة', 'الحساب', 'البيان', 'مدين', 'دائن'],
      rows.map((r) => [day(r.entry_date), `#${r.entry_no}`, r.cc_name, `${r.account_code} ${r.account_name}`, r.description || '', num(r.debit), num(r.credit)])),
    onPrint: () => printReport({ title, period: `من ${st.f.from} إلى ${st.f.to}`, scope: 'الشركة', table: buildTable(), wide: true }),
  })]);
}

/** 4) ميزان المراجعة الشهري (12 شهراً أفقياً) */
export async function renderMonthlyTrialBalance(ctx) {
  const { page, back, head, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'ميزان المراجعة الشهري (12 شهراً)';
  const bar = h('div.qd-card.qd-rep-bar', {},
    h('label.qd-inv-field', {}, h('span', {}, 'السنة المالية'), h('input', {
      type: 'number', value: String(st.tbm.year), min: 2000, max: 2199, dir: 'ltr',
      on: { change: (e) => { st.tbm.year = Number(e.target.value) || new Date().getFullYear(); render(); } },
    })),
  );
  mount(page, [back(), head(title), bar, skeleton(4)]);
  let rows = [];
  try {
    const qs = new URLSearchParams({ year: String(st.tbm.year) });
    if (st.f.branch) qs.set('branch', st.f.branch);
    rows = await loadAll(`${base()}/reports/trial-balance-monthly?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  const months = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];
  const buildTable = () => h('table.qd-table.qd-rep-table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'الحساب'), ...months.map((m) => h('th.qd-num', {}, `ش${m}`)), h('th.qd-num', {}, 'الإجمالي'))),
    h('tbody', {}, ...(rows.length ? rows.map((r) => h('tr', {},
      h('td', {}, h('span.qd-code', { dir: 'ltr' }, `${r.code} `), r.name),
      ...months.map((m) => h('td.qd-num', {}, amt(r[`m${m}`], { blankZero: true, paren: true }))),
      h('td.qd-num', {}, h('b', {}, amt(r.total, { paren: true }))),
    )) : [h('tr', {}, h('td', { colspan: 14 }, h('span.qd-muted', {}, 'لا توجد حركات في هذه السنة.')))]),
  ));
  mount(page, [back(), head(title), bar, sheet(title, `السنة المالية ${st.tbm.year}`, buildTable(), {
    onCsv: () => downloadCsv(`ميزان-شهري_${st.tbm.year}.csv`, [companyName(), title, `سنة ${st.tbm.year}`, ''],
      ['الرمز', 'الحساب', ...months.map((m) => `ش${m}`), 'الإجمالي'],
      rows.map((r) => [r.code, r.name, ...months.map((m) => num(r[`m${m}`])), num(r.total)])),
    onPrint: () => printReport({ title, period: `السنة المالية ${st.tbm.year}`, scope: 'الشركة', table: buildTable(), wide: true }),
  })]);
}

/** 5) كشف حساب عميل / مورد (D-04 — /parties/{party}/statement) */
export async function renderPartyStatement(ctx) {
  const { page, back, head, select, dateInput, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'كشف حساب زبون / مورّد';
  mount(page, [back(), head(title), skeleton(4)]);
  let parties = [];
  try {
    parties = await loadAll(`${base()}/parties`);
  } catch (err) { if (my === getSeq()) failed(title, err); return; }
  if (my !== getSeq()) return;

  if (!st.party.id && parties.length) st.party.id = parties[0].id;
  const bar = h('div.qd-card.qd-rep-bar', {},
    select('الزبون / المورّد', parties.map((p) => [p.id, `${p.name} (${p.kind === 'supplier' ? 'مورّد' : p.kind === 'both' ? 'زبون ومورّد' : 'زبون'})`]), st.party.id, (v) => { st.party.id = v; render(); }),
    dateInput('من', st.f.from, (v) => { st.f.from = v; render(); }),
    dateInput('إلى', st.f.to, (v) => { st.f.to = v; render(); }),
  );
  if (!st.party.id) { mount(page, [back(), head(title), bar, h('p.qd-muted', {}, 'لا يوجد زبائن أو مورّدون مسجّلون بعد.')]); return; }

  let rows = [];
  try {
    const qs = new URLSearchParams({ from: st.f.from, to: st.f.to });
    rows = await loadAll(`${base()}/parties/${st.party.id}/statement?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  const pObj = parties.find((p) => p.id === st.party.id);
  let run = 0;
  const buildTable = () => h('table.qd-table.qd-rep-table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'التاريخ'), h('th', {}, 'النوع / المستند'), h('th.qd-num', {}, 'مدين'), h('th.qd-num', {}, 'دائن'), h('th.qd-num', {}, 'الرصيد'))),
    h('tbody', {}, ...(rows.length ? rows.map((r) => {
      const dr = Number(r.debit || (Number(r.amount || 0) > 0 ? r.amount : 0));
      const cr = Number(r.credit || (Number(r.amount || 0) < 0 ? -r.amount : 0));
      run += dr - cr;
      return h('tr.qd-drill-row', { on: { dblclick: () => { if (r.entry_id) openJournalDrillDown(r.entry_id); } } },
        h('td', { dir: 'ltr' }, day(r.entry_date || r.doc_date)),
        h('td', {}, r.description || srcAr(r.kind || r.source_type)),
        h('td.qd-num', {}, amt(dr, { blankZero: true })),
        h('td.qd-num', {}, amt(cr, { blankZero: true })),
        h('td.qd-num', {}, money(run)),
      );
    }) : [h('tr', {}, h('td', { colspan: 5 }, h('span.qd-muted', {}, 'لا توجد حركات لهذا الطرف في الفترة المحددة.')))]),
  ));
  mount(page, [back(), head(`${title} — ${pObj?.name || ''}`), bar, sheet(`${title}: ${pObj?.name || ''}`, `من ${st.f.from} إلى ${st.f.to}`, buildTable(), {
    onCsv: () => downloadCsv(`كشف-حساب-طرف_${st.f.from}.csv`, [companyName(), pObj?.name || title, `من ${st.f.from} إلى ${st.f.to}`, ''],
      ['التاريخ', 'البيان', 'مدين', 'دائن'], rows.map((r) => [day(r.entry_date || r.doc_date), r.description || r.kind || '', num(r.debit), num(r.credit)])),
    onPrint: () => printReport({ title: `${title}: ${pObj?.name || ''}`, period: `من ${st.f.from} إلى ${st.f.to}`, scope: 'الشركة', table: buildTable() }),
  })]);
}

/** 6) القوائم المالية الكلاسيكية (حساب المتاجرة، الأرباح والخسائر، والميزانية العمومية T-Form + إيضاحات تلقائية) */
export async function renderClassicStatements(ctx) {
  const { page, back, head, dateInput, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'القوائم المالية الختامية (نموذج حرف T)';
  const bar = h('div.qd-card.qd-rep-bar', {},
    filterChips([['trading', 'حساب المتاجرة'], ['pl_t', 'الأرباح والخسائر'], ['bs_t', 'الميزانية العمومية + إيضاحات']], st.classic.sub, (k) => { st.classic.sub = k; render(); }),
    dateInput('من', st.f.from, (v) => { st.f.from = v; render(); }),
    dateInput('إلى / كما في', st.f.to, (v) => { st.f.to = v; render(); }),
  );
  mount(page, [back(), head(title), bar, skeleton(4)]);
  let tbRows = [];
  let accs = [];
  try {
    [tbRows, accs] = await Promise.all([
      loadAll(`${base()}/reports/trial-balance?from=${st.f.from}&to=${st.f.to}`),
      loadAll(`${base()}/accounts`),
    ]);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  const csMap = new Map(accs.map((a) => [a.id, a.closing_statement || (['asset', 'liability', 'equity'].includes(a.type) ? 'balance_sheet' : 'pl')]));
  const enriched = tbRows.map((r) => ({ ...r, cs: csMap.get(r.id) || 'pl', bal: Number(r.closing ?? (Number(r.debit || 0) - Number(r.credit || 0))) }));

  const tBox = (rightTitle, rightItems, leftTitle, leftItems) => {
    const rSum = rightItems.reduce((s, x) => s + x.amt, 0);
    const lSum = leftItems.reduce((s, x) => s + x.amt, 0);
    const diff = lSum - rSum;
    const renderSide = (hdr, items, totalVal) => h('div.qd-tform-side', {},
      h('div.qd-tform-head', {}, h('span', {}, hdr), h('span', { dir: 'ltr' }, money(totalVal))),
      h('table.qd-table', {},
        h('tbody', {}, ...(items.length ? items.map((x) => h('tr', {}, h('td', {}, x.label), h('td.qd-num', {}, money(x.amt)))) : [h('tr', {}, h('td', { colspan: 2 }, h('span.qd-muted', {}, 'لا توجد أرصدة')))])),
      ),
      h('div.qd-tform-foot', {}, h('span', {}, 'الإجمالي'), h('span', { dir: 'ltr' }, money(totalVal))),
    );
    return {
      el: h('div.qd-tform-grid', {}, renderSide(rightTitle, rightItems, rSum), renderSide(leftTitle, leftItems, lSum)),
      rSum, lSum, diff,
    };
  };

  let res;
  let noteText = '';
  if (st.classic.sub === 'trading') {
    const tRows = enriched.filter((r) => r.cs === 'trading');
    const drSide = tRows.filter((r) => r.bal > 0).map((r) => ({ label: `${r.code} ${r.name}`, amt: r.bal }));
    const crSide = tRows.filter((r) => r.bal < 0).map((r) => ({ label: `${r.code} ${r.name}`, amt: -r.bal }));
    res = tBox('الجانب المدين (المشتريات وتكلفة المبيعات)', drSide, 'الجانب الدائن (المبيعات)', crSide);
    noteText = `مجمل الربح / الخسارة المرحّل لحساب الأرباح والخسائر: ${money(res.diff)}`;
  } else if (st.classic.sub === 'pl_t') {
    const pRows = enriched.filter((r) => r.cs === 'pl' || r.cs === 'trading');
    const drSide = pRows.filter((r) => r.bal > 0).map((r) => ({ label: `${r.code} ${r.name}`, amt: r.bal }));
    const crSide = pRows.filter((r) => r.bal < 0).map((r) => ({ label: `${r.code} ${r.name}`, amt: -r.bal }));
    res = tBox('الجانب المدين (المصروفات والتكاليف)', drSide, 'الجانب الدائن (الإيرادات)', crSide);
    noteText = `صافي الربح / الخسارة للفترة: ${money(res.diff)}`;
  } else {
    const bRows = enriched.filter((r) => r.cs === 'balance_sheet');
    const assets = bRows.filter((r) => r.type === 'asset' && Math.abs(r.bal) > 0.0005).map((r) => ({ label: `${r.code} ${r.name}`, amt: r.bal }));
    const liabEq = bRows.filter((r) => (r.type === 'liability' || r.type === 'equity') && Math.abs(r.bal) > 0.0005).map((r) => ({ label: `${r.code} ${r.name}`, amt: -r.bal }));
    const netProfit = enriched.filter((r) => r.cs !== 'balance_sheet').reduce((s, r) => s - r.bal, 0);
    if (Math.abs(netProfit) > 0.0005) liabEq.push({ label: 'صافي ربح / خسارة الفترة الحالية', amt: netProfit });
    res = tBox('الأصول (الموجودات)', assets, 'الالتزامات وحقوق الملكية', liabEq);
    noteText = `إيضاح تلقائي: مجموع الأصول = ${money(res.rSum)} | مجموع الالتزامات وحقوق الملكية = ${money(res.lSum)} | الفرق = ${money(res.rSum - res.lSum)}`;
  }

  mount(page, [
    back(), head(title), bar,
    sheet(title, `من ${st.f.from} إلى ${st.f.to}`, h('div', {}, res.el, h('p.qd-muted.qd-inv-note', {}, noteText)), {
      onPrint: () => printReport({ title, period: `من ${st.f.from} إلى ${st.f.to}`, scope: 'الشركة', table: res.el.cloneNode(true), wide: true }),
    }),
  ]);
}

/** 7) قائمة التدفقات النقدية وتدفقات الشيكات */
export async function renderCashFlow(ctx) {
  const { page, back, head, dateInput, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'قائمة التدفقات النقدية وتدفقات الشيكات';
  const bar = h('div.qd-card.qd-rep-bar', {},
    dateInput('من', st.f.from, (v) => { st.f.from = v; render(); }),
    dateInput('إلى', st.f.to, (v) => { st.f.to = v; render(); }),
  );
  mount(page, [back(), head(title), bar, skeleton(4)]);
  let rows = [];
  try {
    const qs = new URLSearchParams({ from: st.f.from, to: st.f.to });
    if (st.f.branch) qs.set('branch', st.f.branch);
    rows = await loadAll(`${base()}/reports/cash-flow?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  const buildTable = () => h('table.qd-table.qd-rep-table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'النشاط / البند'), h('th.qd-num', {}, 'تدفقات داخلة'), h('th.qd-num', {}, 'تدفقات خارجة'), h('th.qd-num', {}, 'صافي التدفق'))),
    h('tbody', {}, ...rows.map((r) => h('tr', {},
      h('td', {}, h('b', {}, r.label)),
      h('td.qd-num', {}, money(r.inflow)),
      h('td.qd-num', {}, money(r.outflow)),
      h('td.qd-num', {}, h('b', {}, amt(r.net, { paren: true }))),
    ))),
  );
  mount(page, [back(), head(title), bar, sheet(title, `من ${st.f.from} إلى ${st.f.to}`, buildTable(), {
    onCsv: () => downloadCsv(`التدفقات-النقدية_${st.f.from}.csv`, [companyName(), title, `من ${st.f.from} إلى ${st.f.to}`, ''],
      ['النشاط', 'داخل', 'خارج', 'الصافي'], rows.map((r) => [r.label, num(r.inflow), num(r.outflow), num(r.net)])),
    onPrint: () => printReport({ title, period: `من ${st.f.from} إلى ${st.f.to}`, scope: 'الشركة', table: buildTable() }),
  })]);
}

/** 8) الموازنة التقديرية مقابل الفعلي */
export async function renderBudgetVsActual(ctx) {
  const { page, back, head, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'الموازنة التقديرية مقابل الفعلي';
  const bar = h('div.qd-card.qd-rep-bar', {},
    h('label.qd-inv-field', {}, h('span', {}, 'السنة المالية'), h('input', {
      type: 'number', value: String(st.bva.year), min: 2000, max: 2199, dir: 'ltr',
      on: { change: (e) => { st.bva.year = Number(e.target.value) || new Date().getFullYear(); render(); } },
    })),
  );
  mount(page, [back(), head(title), bar, skeleton(4)]);
  let rows = [];
  try {
    const qs = new URLSearchParams({ year: String(st.bva.year) });
    if (st.f.branch) qs.set('branch', st.f.branch);
    rows = await loadAll(`${base()}/reports/budget-vs-actual?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  const buildTable = () => h('table.qd-table.qd-rep-table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'الحساب'), h('th.qd-num', {}, 'الموازنة التقديرية'), h('th.qd-num', {}, 'الفعلي'), h('th.qd-num', {}, 'الانحراف (المتبقي)'), h('th.qd-num', {}, 'نسبة التنفيذ %'))),
    h('tbody', {}, ...(rows.length ? rows.map((r) => h('tr', {},
      h('td', {}, h('span.qd-code', { dir: 'ltr' }, `${r.code} `), r.name),
      h('td.qd-num', {}, money(r.budget_amount)),
      h('td.qd-num', {}, money(r.actual_amount)),
      h('td.qd-num', {}, amt(r.variance, { paren: true })),
      h('td.qd-num', {}, h(`span.qd-chip.${Number(r.variance_pct) > 100 ? 'qd-chip-danger' : 'qd-chip-success'}`, {}, `${Number(r.variance_pct).toFixed(1)}%`)),
    )) : [h('tr', {}, h('td', { colspan: 5 }, h('span.qd-muted', {}, 'لم يتم تعيين موازنات تقديرية لهذه السنة بعد. يمكنك تعيينها من شجرة دليل الحسابات.')))]),
  ));
  mount(page, [back(), head(title), bar, sheet(title, `السنة المالية ${st.bva.year}`, buildTable(), {
    onCsv: () => downloadCsv(`الموازنة-مقابل-الفعلي_${st.bva.year}.csv`, [companyName(), title, `سنة ${st.bva.year}`, ''],
      ['الرمز', 'الحساب', 'الموازنة', 'الفعلي', 'الانحراف', 'النسبة %'],
      rows.map((r) => [r.code, r.name, num(r.budget_amount), num(r.actual_amount), num(r.variance), Number(r.variance_pct)])),
    onPrint: () => printReport({ title, period: `السنة المالية ${st.bva.year}`, scope: 'الشركة', table: buildTable() }),
  })]);
}

/** 9) المراجعة الداخلية والرقابة والاستعادة */
export async function renderAuditControls(ctx) {
  const { page, back, head, dateInput, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'المراجعة الداخلية والرقابة واستعادة العمليات';
  const MODES = [
    ['unreviewed', 'قيود غير مراجعة'],
    ['reviewed', 'قيود مراجعة'],
    ['unposted', 'مسودات غير مرحّلة'],
    ['expenses_supported', 'مصروفات مؤيدة'],
    ['expenses_unsupported', 'مصروفات غير مؤيدة'],
    ['cancelled', 'عمليات ملغاة (قابلة للاستعادة)'],
  ];
  const bar = h('div.qd-card.qd-rep-bar', {},
    filterChips(MODES, st.audit.mode, (k) => { st.audit.mode = k; render(); }),
    dateInput('من', st.f.from, (v) => { st.f.from = v; render(); }),
    dateInput('إلى', st.f.to, (v) => { st.f.to = v; render(); }),
  );
  mount(page, [back(), head(title), bar, skeleton(4)]);
  let rows = [];
  try {
    const qs = new URLSearchParams({ mode: st.audit.mode, from: st.f.from, to: st.f.to });
    rows = await loadAll(`${base()}/reports/audit-controls?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  async function toggleReview(r, rev) {
    const res = await command(`${base()}/commands/accounting.mark_reviewed`, { entry: r.entity_id, reviewed: rev, note: rev ? 'تمت المراجعة الداخلية' : 'إلغاء المراجعة' }, { intent: `rev:${r.entity_id}:${rev}` });
    if (res.ok) { toast(rev ? 'تم وسم القيد كمُراجع.' : 'أُلغي وسم المراجعة.', { kind: 'success' }); render(); }
    else toast(accountingError(res.error), { kind: 'error' });
  }

  async function postDraft(r) {
    const res = await command(`${base()}/commands/journal.post_draft`, { draft: r.entity_id, version: r.version, reason: 'ترحيل من شاشة الرقابة والمراجعة' }, { intent: `post_draft:${r.entity_id}` });
    if (res.ok) { toast('تم ترحيل القيد بنجاح.', { kind: 'success' }); render(); }
    else toast(accountingError(res.error), { kind: 'error' });
  }

  async function restoreCancelled(r) {
    const res = await command(`${base()}/commands/accounting.restore_cancelled`, { cancellation: r.id, reason: 'استعادة من سجل العمليات الملغاة' }, { intent: `restore:${r.id}` });
    if (res.ok) { toast('تمت استعادة العملية بنجاح.', { kind: 'success' }); render(); }
    else toast(accountingError(res.error), { kind: 'error' });
  }

  const actionCell = (r) => {
    if (st.audit.mode === 'unreviewed') return h('button.qd-chq-btn', { type: 'button', on: { click: () => toggleReview(r, true) } }, '✓ اعتماد مراجعة');
    if (st.audit.mode === 'reviewed') return h('button.qd-chq-btn', { type: 'button', on: { click: () => toggleReview(r, false) } }, 'إلغاء المراجعة');
    if (st.audit.mode === 'unposted') return h('button.qd-chq-btn', { type: 'button', on: { click: () => postDraft(r) } }, 'ترحيل الآن');
    if (st.audit.mode === 'cancelled' && r.status === 'cancelled') return h('button.qd-chq-btn', { type: 'button', on: { click: () => restoreCancelled(r) } }, '↺ استعادة');
    return '—';
  };

  const buildTable = () => h('table.qd-table.qd-rep-table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'المرجع'), h('th', {}, 'التاريخ'), h('th', {}, 'البيان'), h('th.qd-num', {}, 'المبلغ'), h('th', {}, 'الحالة'), h('th', {}, 'إجراء رقابي'))),
    h('tbody', {}, ...(rows.length ? rows.map((r) => h('tr.qd-drill-row', {
      on: { dblclick: () => { if (r.record_kind === 'journal_entry') openJournalDrillDown(r.entity_id); } },
    },
      h('td', { dir: 'ltr' }, r.ref_no),
      h('td', { dir: 'ltr' }, day(r.doc_date)),
      h('td', {}, r.description),
      h('td.qd-num', {}, money(r.amount)),
      h('td', {}, h(`span.qd-chip.${r.reviewed ? 'qd-chip-success' : 'qd-chip-warn'}`, {}, r.status)),
      h('td', {}, actionCell(r)),
    )) : [h('tr', {}, h('td', { colspan: 6 }, h('span.qd-muted', {}, 'لا توجد سجلات في هذا التصنيف.')))]),
  ));
  mount(page, [back(), head(title), bar, sheet(title, `من ${st.f.from} إلى ${st.f.to}`, buildTable(), {
    onCsv: () => downloadCsv(`المراجعة-الداخلية_${st.audit.mode}_${today()}.csv`, [companyName(), title, st.audit.mode, ''],
      ['المرجع', 'التاريخ', 'البيان', 'المبلغ', 'الحالة'], rows.map((r) => [r.ref_no, day(r.doc_date), r.description, num(r.amount), r.status])),
    onPrint: () => printReport({ title, period: `من ${st.f.from} إلى ${st.f.to}`, scope: 'الشركة', table: buildTable() }),
  })]);
}

/** 10) دفتر اليومية المخصّص (المرحلة 4.5 — بحث بالبيان + الحد الأدنى للمبلغ + إخفاء الأعمدة + Drill-Down) */
export async function renderJournalBook(ctx) {
  const { page, back, head, dateInput, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'دفتر اليومية المخصّص';
  const bar = h('div.qd-card.qd-rep-bar', {},
    dateInput('من', st.f.from, (v) => { st.f.from = v; render(); }),
    dateInput('إلى', st.f.to, (v) => { st.f.to = v; render(); }),
    h('label.qd-inv-field', {}, h('span', {}, 'الحد الأدنى للمبلغ'), h('input', {
      type: 'number', min: '0', step: '0.001', value: st.jb.minAmount, placeholder: '0',
      on: { change: (e) => { st.jb.minAmount = e.target.value; render(); } },
    })),
    h('label.qd-inv-field', {}, h('span', {}, 'بحث في البيان أو الحساب'), h('input', {
      type: 'search', value: st.jb.q, placeholder: 'كلمة مفتاحية...',
      on: { change: (e) => { st.jb.q = e.target.value; render(); } },
    })),
  );
  mount(page, [back(), head(title), bar, skeleton(4)]);
  let rows = [];
  try {
    const qs = new URLSearchParams({ from: st.f.from, to: st.f.to });
    if (st.f.branch) qs.set('branch', st.f.branch);
    if (st.jb.minAmount) qs.set('min_amount', st.jb.minAmount);
    if (st.jb.q.trim()) qs.set('q', st.jb.q.trim());
    rows = await loadAll(`${base()}/reports/journal-book?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  const COLS = [
    { key: 'doc_date', label: 'التاريخ' },
    { key: 'entry_no', label: 'رقم القيد' },
    { key: 'source_type', label: 'المصدر' },
    { key: 'account', label: 'الحساب' },
    { key: 'description', label: 'البيان' },
    { key: 'cc', label: 'مركز التكلفة' },
    { key: 'debit', label: 'مدين', num: true },
    { key: 'credit', label: 'دائن', num: true },
  ];
  const visible = COLS.filter((c) => !st.jb.hiddenCols.has(c.key));
  const totDr = rows.reduce((s, r) => s + Number(r.debit || 0), 0);
  const totCr = rows.reduce((s, r) => s + Number(r.credit || 0), 0);

  const buildTable = () => h('table.qd-table.qd-rep-table', {},
    h('thead', {}, h('tr', {}, ...visible.map((c) => h(`th${c.num ? '.qd-num' : ''}`, {}, c.label)))),
    h('tbody', {},
      ...(rows.length ? rows.map((r) => {
        const vals = {
          doc_date: day(r.doc_date),
          entry_no: r.entry_no,
          source_type: srcAr(r.source_type || 'manual'),
          account: `${r.account_code} ${r.account_name}`,
          description: r.description || '',
          cc: r.cost_center_name || '—',
          debit: amt(r.debit, { blankZero: true }),
          credit: amt(r.credit, { blankZero: true }),
        };
        return h('tr.qd-drill-row', {
          title: 'انقر مرتين لفتح أصل القيد',
          on: { dblclick: () => openJournalDrillDown(r.entry_id) },
        }, ...visible.map((c) => h(`td${c.num ? '.qd-num' : ''}`, {}, vals[c.key])));
      }) : [h('tr', {}, h('td', { colspan: visible.length }, h('span.qd-muted', {}, 'لا توجد قيود مطابقة لمعايير البحث.')))]),
      h('tr.qd-rep-total', {},
        h('td', { colspan: Math.max(1, visible.length - 2) }, 'الإجمالي'),
        visible.some((c) => c.key === 'debit') ? h('td.qd-num', {}, money(totDr)) : null,
        visible.some((c) => c.key === 'credit') ? h('td.qd-num', {}, money(totCr)) : null,
      ),
    ),
  );

  mount(page, [
    back(), head(title), bar,
    columnTogglePanel(COLS, st.jb.hiddenCols, render),
    sheet(title, `من ${st.f.from} إلى ${st.f.to}`, buildTable(), {
      onCsv: () => downloadCsv(`دفتر-اليومية_${st.f.from}.csv`, [companyName(), title, `من ${st.f.from} إلى ${st.f.to}`, ''],
        visible.map((c) => c.label),
        rows.map((r) => visible.map((c) => ({ doc_date: day(r.doc_date), entry_no: r.entry_no, source_type: srcAr(r.source_type), account: `${r.account_code} ${r.account_name}`, description: r.description || '', cc: r.cost_center_name || '', debit: num(r.debit), credit: num(r.credit) }[c.key])))),
      onPrint: () => printReport({ title, period: `من ${st.f.from} إلى ${st.f.to}`, scope: 'الشركة', table: buildTable(), wide: true }),
    }),
  ]);
}

/** 11) قائمة المركز المالي المقارنة بين سنتين (المرحلة 4.5 — مع الفارق ونسبة التغيّر %) */
export async function renderComparativeBalanceSheet(ctx) {
  const { page, back, head, dateInput, sheet, failed, st, my, getSeq, render } = ctx;
  const title = 'قائمة المركز المالي المقارنة (سنتان)';
  const bar = h('div.qd-card.qd-rep-bar', {},
    dateInput('الفترة الحالية كما في', st.bsc.asOf, (v) => { st.bsc.asOf = v; render(); }),
    dateInput('فترة المقارنة كما في', st.bsc.prevAsOf, (v) => { st.bsc.prevAsOf = v; render(); }),
  );
  mount(page, [back(), head(title), bar, skeleton(4)]);
  let rows = [];
  try {
    const qs = new URLSearchParams({ as_of: st.bsc.asOf, prev_as_of: st.bsc.prevAsOf });
    rows = await loadAll(`${base()}/reports/balance-sheet-comparative?${qs.toString()}`);
  } catch (err) { if (my === getSeq()) failed(title, err, bar); return; }
  if (my !== getSeq()) return;

  const KIND_AR = { asset: 'أصول', liability: 'التزامات', equity: 'حقوق ملكية' };
  const sumKind = (k, field) => rows.filter((r) => r.kind === k).reduce((s, r) => s + Number(r[field] || 0), 0);
  const kpis = h('div.qd-kpi-strip', {},
    h('div.qd-kpi-box', {}, h('small', {}, `الأصول (${st.bsc.asOf})`), h('strong', { dir: 'ltr' }, money(sumKind('asset', 'current_balance')))),
    h('div.qd-kpi-box', {}, h('small', {}, `الأصول (${st.bsc.prevAsOf})`), h('strong', { dir: 'ltr' }, money(sumKind('asset', 'prev_balance')))),
    h('div.qd-kpi-box', {}, h('small', {}, `الالتزامات (${st.bsc.asOf})`), h('strong', { dir: 'ltr' }, money(sumKind('liability', 'current_balance')))),
    h('div.qd-kpi-box', {}, h('small', {}, `حقوق الملكية (${st.bsc.asOf})`), h('strong', { dir: 'ltr' }, money(sumKind('equity', 'current_balance')))),
  );

  const buildTable = () => h('table.qd-table.qd-rep-table', {},
    h('thead', {}, h('tr', {},
      h('th', {}, 'الحساب'),
      h('th', {}, 'التصنيف'),
      h('th.qd-num', {}, `كما في ${st.bsc.asOf}`),
      h('th.qd-num', {}, `كما في ${st.bsc.prevAsOf}`),
      h('th.qd-num', {}, 'الفارق'),
      h('th.qd-num', {}, 'التغيّر %'),
    )),
    h('tbody', {}, ...(rows.length ? rows.map((r) => h('tr', {},
      h('td', {}, h('span.qd-code', { dir: 'ltr' }, `${r.account_code} `), r.account_name),
      h('td', {}, KIND_AR[r.kind] || r.kind),
      h('td.qd-num', {}, money(r.current_balance)),
      h('td.qd-num', {}, money(r.prev_balance)),
      h('td.qd-num', {}, amt(r.variance, { paren: true })),
      h('td.qd-num', {}, h(`span.qd-chip.${Number(r.variance) >= 0 ? 'qd-chip-success' : 'qd-chip-danger'}`, {}, `${Number(r.variance_pct).toFixed(1)}%`)),
    )) : [h('tr', {}, h('td', { colspan: 6 }, h('span.qd-muted', {}, 'لا توجد أرصدة ميزانية مسجّلة حتى التواريخ المختارة.')))]),
  ));

  mount(page, [back(), head(title), bar, kpis, sheet(title, `${st.bsc.asOf} مقابل ${st.bsc.prevAsOf}`, buildTable(), {
    onCsv: () => downloadCsv(`المركز-المالي-المقارن_${st.bsc.asOf}.csv`, [companyName(), title, `${st.bsc.asOf} vs ${st.bsc.prevAsOf}`, ''],
      ['الرمز', 'الحساب', 'التصنيف', st.bsc.asOf, st.bsc.prevAsOf, 'الفارق', 'التغيّر %'],
      rows.map((r) => [r.account_code, r.account_name, KIND_AR[r.kind] || r.kind, num(r.current_balance), num(r.prev_balance), num(r.variance), Number(r.variance_pct)])),
    onPrint: () => printReport({ title, period: `${st.bsc.asOf} مقابل ${st.bsc.prevAsOf}`, scope: 'الشركة', table: buildTable(), wide: true }),
  })]);
}
