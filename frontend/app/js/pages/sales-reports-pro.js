// المبيعات ← تقارير المبيعات المتقدمة وضوابط الفواتير — المرحلتان 4 و 4.5:
// 1) ربحية الفواتير والمبيعات (إيراد، تكلفة COGS، مجمل الربح، هامش % + إظهار/إخفاء الأعمدة)
// 2) ربحية الأصناف والأصناف الأكثر/الأقل حركة (مع النقر المزدوج لحركة الصنف + إظهار/إخفاء الأعمدة)
// 3) كشف حساب العميل / المورد بالأصناف (مبيعات ومشتريات تفصيلية بالأصناف)
// 4) الحركة التفصيلية للفواتير والتحصيلات والمتأخرات (مسدّدة / جزئية / غير مسدّدة / متأخرة)
// 5) المبيعات الشهرية (12 شهراً) مع مقارنة التكلفة والربح
// 6) أهداف وعمولات المناديب (تعيين هدف شهري ونسبة عمولة + حساب الإنجاز والعمولة المستحقة)
// 7) سياسة ضوابط الفواتير (منع البيع أقل من التكلفة، المخزون السالب، تعدد المخازن، سداد النقدي).
import { h, mount, skeleton } from '../dom.js';
import { list, command } from '../api.js';
import { getState, hasAny } from '../state.js';
import { registerPage } from '../router.js';
import { openDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { errorBox } from '../components/form.js';
import { money } from '../format.js';
import { base, loadAll, today, qty, num } from './inventory-common.js';
import { loadParties, partyOptions } from './finance-common.js';
import { companyName, downloadCsv, printReport } from './report-common.js';
import { columnTogglePanel } from './reports-pro.js';

const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

const PAY_STATUS_AR = {
  paid: ['مسدّدة بالكامل', 'qd-chip-success'],
  partial: ['سداد جزئي', 'qd-chip-info'],
  unpaid: ['غير مسدّدة', 'qd-chip-warn'],
  overdue: ['متأخرة السداد', 'qd-chip-danger'],
};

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

registerPage('sales-reports', (container) => {
  const page = h('div.qd-page');
  mount(container, page);
  const canPost = hasAny(['sales.post']);
  const canSettings = hasAny(['settings.manage']);

  const curYear = Number(today().slice(0, 4)) || 2026;
  const curMonth = Number(today().slice(5, 7)) || 1;

  let tab = 'profitability'; // profitability | item_profit | party_items | invoice_details | monthly | reps | controls
  let fromDate = `${curYear}-01-01`;
  let toDate = today();
  let yearFilter = curYear;
  let monthFilter = curMonth;
  let branchFilter = '';
  let sortFilter = 'profit_desc';
  let partyFilter = '';
  let payStatusFilter = '';

  let profitRows = [];
  let itemProfitRows = [];
  let partyItemRows = [];
  let invDetailRows = [];
  let monthlyRows = [];
  let repRows = [];
  let controls = { prevent_below_cost: true, allow_negative_stock: false, allow_line_warehouse: true, require_payment_on_cash: true };
  let members = [];
  let branches = [];
  let parties = [];

  const hiddenProfitCols = new Set();
  const hiddenItemCols = new Set();

  async function fetchAllReportRows(url) {
    const all = [];
    let after = null;
    for (let i = 0; i < 20; i += 1) {
      const res = await list(url, after ? { after } : {});
      all.push(...(res?.items || []));
      if (!res?.next || res.next === after) break;
      after = res.next;
    }
    return all;
  }

  async function refresh() {
    mount(page, [header(), tabsBar(), h('div', {}, skeleton(4))]);
    if (!branches.length) branches = await loadAll('/branches').catch(() => []);
    if ((tab === 'party_items' || tab === 'invoice_details') && !parties.length) {
      parties = await loadParties().catch(() => []);
    }
    try {
      if (tab === 'profitability') {
        const p = new URLSearchParams({ from: fromDate, to: toDate });
        if (branchFilter) p.set('branch', branchFilter);
        profitRows = await fetchAllReportRows(`${base()}/sales-reports/profitability?${p}`);
      } else if (tab === 'item_profit') {
        const p = new URLSearchParams({ from: fromDate, to: toDate, sort: sortFilter });
        if (branchFilter) p.set('branch', branchFilter);
        itemProfitRows = await fetchAllReportRows(`${base()}/sales-reports/item-profitability?${p}`);
      } else if (tab === 'party_items') {
        const p = new URLSearchParams({ from: fromDate, to: toDate });
        if (partyFilter) p.set('party', partyFilter);
        partyItemRows = await fetchAllReportRows(`${base()}/sales-reports/party-items?${p}`);
      } else if (tab === 'invoice_details') {
        const p = new URLSearchParams({ from: fromDate, to: toDate });
        if (branchFilter) p.set('branch', branchFilter);
        if (partyFilter) p.set('customer', partyFilter);
        if (payStatusFilter) p.set('pay_status', payStatusFilter);
        invDetailRows = await fetchAllReportRows(`${base()}/sales-reports/invoice-details?${p}`);
      } else if (tab === 'monthly') {
        const p = new URLSearchParams({ year: String(yearFilter) });
        if (branchFilter) p.set('branch', branchFilter);
        monthlyRows = await fetchAllReportRows(`${base()}/sales-reports/monthly?${p}`);
      } else if (tab === 'reps') {
        const p = new URLSearchParams({ year: String(yearFilter), month: String(monthFilter) });
        repRows = await fetchAllReportRows(`${base()}/sales-reports/rep-commissions?${p}`);
      } else if (tab === 'controls') {
        const res = await list(`${base()}/settings/invoice-controls`);
        const item = res?.item || res?.items?.[0] || res;
        if (item && typeof item.prevent_below_cost === 'boolean') controls = { ...item };
      }
    } catch (err) {
      toast(err?.message || 'تعذر تحميل بيانات التقرير.', { kind: 'error' });
    }
    render();
  }

  function header() {
    return h('div.qd-inv-head', {},
      h('div', {},
        h('h1', {}, 'تقارير المبيعات وضوابط الفواتير'),
        h('p.qd-muted', {}, 'تحليل ربحية الفواتير والأصناف، كشف الجهات بالأصناف، متابعة التحصيلات والمتأخرات، المبيعات الشهرية، أهداف المناديب، وضوابط الفوترة.'),
      ),
      h('div.qd-row-actions', {},
        tab === 'reps' && canPost ? h('button.qd-btn-primary', { type: 'button', on: { click: openRepTargetDialog } }, '+ تعيين هدف مندوب') : null,
        tab !== 'controls' ? h('button.qd-btn-ghost', { type: 'button', on: { click: exportCsv } }, 'تصدير إكسل') : null,
        tab !== 'controls' ? h('button.qd-btn-ghost', { type: 'button', on: { click: printCurrent } }, 'طباعة') : null,
      ),
    );
  }

  function tabsBar() {
    return h('div.qd-inv-filters', {},
      ...[
        ['profitability', 'ربحية الفواتير'],
        ['item_profit', 'ربحية الأصناف والحركة'],
        ['party_items', 'كشف حساب الجهة بالأصناف'],
        ['invoice_details', 'تفاصيل الفواتير والتحصيلات'],
        ['monthly', 'المبيعات الشهرية (12 شهراً)'],
        ['reps', 'أهداف وعمولات المناديب'],
        ['controls', 'ضوابط الفواتير والرقابة'],
      ].map(([k, lbl]) => h(`button.qd-inv-fchip${tab === k ? '.qd-on' : ''}`, {
        type: 'button', 'data-tab': k, on: { click: () => { tab = k; refresh(); } },
      }, lbl)),
    );
  }

  function render() {
    let body;
    if (tab === 'profitability') body = renderProfitability();
    else if (tab === 'item_profit') body = renderItemProfitability();
    else if (tab === 'party_items') body = renderPartyItems();
    else if (tab === 'invoice_details') body = renderInvoiceDetails();
    else if (tab === 'monthly') body = renderMonthly();
    else if (tab === 'reps') body = renderReps();
    else body = renderControls();
    mount(page, [header(), tabsBar(), body]);
  }

  function renderProfitability() {
    const fFrom = h('input', { type: 'date', value: fromDate, on: { change: (e) => { fromDate = e.target.value; refresh(); } } });
    const fTo = h('input', { type: 'date', value: toDate, on: { change: (e) => { toDate = e.target.value; refresh(); } } });
    const fBr = h('select', { on: { change: (e) => { branchFilter = e.target.value; refresh(); } } },
      h('option', { value: '' }, 'كل الفروع'), ...branches.map((b) => h('option', { value: b.id, selected: branchFilter === b.id }, b.name)));
    const bar = h('div.qd-card.qd-filters-row', {},
      h('label.qd-field', {}, h('span', {}, 'من تاريخ'), fFrom),
      h('label.qd-field', {}, h('span', {}, 'إلى تاريخ'), fTo),
      h('label.qd-field', {}, h('span', {}, 'الفرع'), fBr),
    );

    const totSales = profitRows.reduce((a, r) => a + Number(r.total_sales || 0), 0);
    const totCost = profitRows.reduce((a, r) => a + Number(r.total_cost || 0), 0);
    const totProfit = profitRows.reduce((a, r) => a + Number(r.gross_profit || 0), 0);
    const marginPct = totSales > 0 ? ((totProfit / totSales) * 100).toFixed(2) : '0.00';

    const kpis = h('div.qd-kpi-strip', {},
      h('div.qd-kpi-box', {}, h('small', {}, 'إجمالي المبيعات'), h('strong', { dir: 'ltr' }, money(totSales))),
      h('div.qd-kpi-box', {}, h('small', {}, 'تكلفة المبيعات'), h('strong', { dir: 'ltr' }, money(totCost))),
      h('div.qd-kpi-box', {}, h('small', {}, 'مجمل الربح'), h('strong', { dir: 'ltr' }, money(totProfit))),
      h('div.qd-kpi-box', {}, h('small', {}, 'نسبة هامش الربح'), h('strong', { dir: 'ltr' }, `${marginPct}%`)),
    );

    const COLS = [
      { key: 'invoice_no', label: 'رقم الفاتورة' },
      { key: 'doc_date', label: 'التاريخ' },
      { key: 'customer_name', label: 'الزبون' },
      { key: 'channel', label: 'القناة' },
      { key: 'total_sales', label: 'المبيعات', num: true },
      { key: 'total_cost', label: 'التكلفة', num: true },
      { key: 'gross_profit', label: 'مجمل الربح', num: true },
      { key: 'margin_pct', label: 'الهامش %', num: true },
    ];
    const vis = COLS.filter((c) => !hiddenProfitCols.has(c.key));
    const colPanel = columnTogglePanel(COLS, hiddenProfitCols, render);

    if (!profitRows.length) {
      return h('div', {}, bar, kpis, colPanel, h('div.qd-card', {}, h('p.qd-muted', {}, 'لا توجد فواتير مبيعات مرحّلة ضمن الفترة المحددة.')));
    }
    return h('div', {}, bar, kpis, colPanel, h('div.qd-card.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {}, ...vis.map((c) => h(c.num ? 'th.qd-num' : 'th', {}, c.label)))),
        h('tbody', {}, ...profitRows.map((r) => h('tr', {}, ...vis.map((c) => {
          if (c.key === 'invoice_no') return h('td', { dir: 'ltr' }, h('strong', {}, r.invoice_no));
          if (c.key === 'doc_date') return h('td', { dir: 'ltr' }, String(r.doc_date || '').slice(0, 10));
          if (c.key === 'customer_name') return h('td', {}, r.customer_name);
          if (c.key === 'channel') return h('td', {}, r.channel === 'pos' ? 'نقطة بيع' : 'مبيعات');
          if (c.key === 'total_sales') return h('td.qd-num', {}, money(r.total_sales));
          if (c.key === 'total_cost') return h('td.qd-num', {}, money(r.total_cost));
          if (c.key === 'gross_profit') return h('td.qd-num', {}, h('strong', {}, money(r.gross_profit)));
          return h('td.qd-num', {}, h(`span.qd-chip.${Number(r.margin_pct) >= 0 ? 'qd-chip-success' : 'qd-chip-danger'}`, {}, `${r.margin_pct}%`));
        })))),
      ),
    ));
  }

  function renderItemProfitability() {
    const fFrom = h('input', { type: 'date', value: fromDate, on: { change: (e) => { fromDate = e.target.value; refresh(); } } });
    const fTo = h('input', { type: 'date', value: toDate, on: { change: (e) => { toDate = e.target.value; refresh(); } } });
    const fBr = h('select', { on: { change: (e) => { branchFilter = e.target.value; refresh(); } } },
      h('option', { value: '' }, 'كل الفروع'), ...branches.map((b) => h('option', { value: b.id, selected: branchFilter === b.id }, b.name)));
    const fSort = h('select', { on: { change: (e) => { sortFilter = e.target.value; refresh(); } } },
      h('option', { value: 'profit_desc', selected: sortFilter === 'profit_desc' }, 'الأعلى ربحية'),
      h('option', { value: 'profit_asc', selected: sortFilter === 'profit_asc' }, 'الأقل ربحية'),
      h('option', { value: 'qty_desc', selected: sortFilter === 'qty_desc' }, 'الأكثر حركة (كمية)'),
      h('option', { value: 'qty_asc', selected: sortFilter === 'qty_asc' }, 'الأقل حركة (كمية)'),
    );
    const bar = h('div.qd-card.qd-filters-row', {},
      h('label.qd-field', {}, h('span', {}, 'من تاريخ'), fFrom),
      h('label.qd-field', {}, h('span', {}, 'إلى تاريخ'), fTo),
      h('label.qd-field', {}, h('span', {}, 'الفرع'), fBr),
      h('label.qd-field', {}, h('span', {}, 'الترتيب حسب'), fSort),
    );

    const COLS = [
      { key: 'product', label: 'الصنف / المتغير' },
      { key: 'sku', label: 'رمز الصنف' },
      { key: 'qty_sold', label: 'الكمية المباعة', num: true },
      { key: 'invoice_count', label: 'الفواتير', num: true },
      { key: 'total_sales', label: 'صافي المبيعات', num: true },
      { key: 'total_cost', label: 'التكلفة', num: true },
      { key: 'gross_profit', label: 'مجمل الربح', num: true },
      { key: 'margin_pct', label: 'الهامش %', num: true },
    ];
    const vis = COLS.filter((c) => !hiddenItemCols.has(c.key));
    const colPanel = columnTogglePanel(COLS, hiddenItemCols, render);

    if (!itemProfitRows.length) {
      return h('div', {}, bar, colPanel, h('div.qd-card', {}, h('p.qd-muted', {}, 'لا توجد مبيعات أصناف مرحّلة في الفترة المحددة.')));
    }
    return h('div', {}, bar, colPanel,
      h('div.qd-card.qd-table-wrap', {},
        h('table.qd-table', {},
          h('thead', {}, h('tr', {}, ...vis.map((c) => h(c.num ? 'th.qd-num' : 'th', {}, c.label)))),
          h('tbody', {}, ...itemProfitRows.map((r) => h('tr.qd-drill-row', {
            title: 'انقر مرتين لفتح حركة هذا الصنف في المخزون',
            on: { dblclick: () => { if (r.variant_id) window.location.hash = `#/inventory/movements?variant=${r.variant_id}`; } },
          }, ...vis.map((c) => {
            if (c.key === 'product') return h('td', {}, h('strong', {}, r.product_name), r.variant_label ? h('span.qd-muted', {}, ` — ${r.variant_label}`) : null);
            if (c.key === 'sku') return h('td', { dir: 'ltr' }, r.sku || '—');
            if (c.key === 'qty_sold') return h('td.qd-num', {}, qty(r.qty_sold));
            if (c.key === 'invoice_count') return h('td.qd-num', {}, String(r.invoice_count || 0));
            if (c.key === 'total_sales') return h('td.qd-num', {}, money(r.total_sales));
            if (c.key === 'total_cost') return h('td.qd-num', {}, money(r.total_cost));
            if (c.key === 'gross_profit') return h('td.qd-num', {}, h('strong', {}, money(r.gross_profit)));
            return h('td.qd-num', {}, h(`span.qd-chip.${Number(r.margin_pct) >= 0 ? 'qd-chip-success' : 'qd-chip-danger'}`, {}, `${r.margin_pct}%`));
          })))),
        ),
      ),
      h('p.qd-muted.qd-inv-note', {}, 'تلميح: انقر مرتين على أي صنف للانتقال مباشرة إلى بطاقة حركاته المخزنية.'),
    );
  }

  function renderPartyItems() {
    const fParty = h('select', { on: { change: (e) => { partyFilter = e.target.value; refresh(); } } },
      h('option', { value: '' }, 'كل الزبائن والمورّدين'),
      ...partyOptions(parties).map((opt) => { if (opt.value === partyFilter) opt.selected = true; return opt; }),
    );
    const fFrom = h('input', { type: 'date', value: fromDate, on: { change: (e) => { fromDate = e.target.value; refresh(); } } });
    const fTo = h('input', { type: 'date', value: toDate, on: { change: (e) => { toDate = e.target.value; refresh(); } } });
    const bar = h('div.qd-card.qd-filters-row', {},
      h('label.qd-field', {}, h('span', {}, 'الزبون / المورّد'), fParty),
      h('label.qd-field', {}, h('span', {}, 'من تاريخ'), fFrom),
      h('label.qd-field', {}, h('span', {}, 'إلى تاريخ'), fTo),
    );

    const totAmt = partyItemRows.reduce((a, r) => a + Number(r.line_total || 0), 0);
    const totQty = partyItemRows.reduce((a, r) => a + Number(r.qty || 0), 0);
    const kpis = h('div.qd-kpi-strip', {},
      h('div.qd-kpi-box', {}, h('small', {}, 'عدد البنود'), h('strong', { dir: 'ltr' }, String(partyItemRows.length))),
      h('div.qd-kpi-box', {}, h('small', {}, 'إجمالي الكميات'), h('strong', { dir: 'ltr' }, qty(totQty))),
      h('div.qd-kpi-box', {}, h('small', {}, 'إجمالي القيمة'), h('strong', { dir: 'ltr' }, money(totAmt))),
    );

    if (!partyItemRows.length) {
      return h('div', {}, bar, kpis, h('div.qd-card', {}, h('p.qd-muted', {}, 'لا توجد حركات أصناف مسجّلة لهذه الجهة في الفترة المحددة.')));
    }
    return h('div', {}, bar, kpis, h('div.qd-card.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'النوع'),
          h('th', {}, 'رقم المستند'),
          h('th', {}, 'التاريخ'),
          h('th', {}, 'الصنف / المتغير'),
          h('th.qd-num', {}, 'الكمية'),
          h('th.qd-num', {}, 'السعر'),
          h('th.qd-num', {}, 'الإجمالي'),
        )),
        h('tbody', {}, ...partyItemRows.map((r) => h('tr', {},
          h('td', {}, h(`span.qd-chip.${r.doc_kind === 'sale' ? 'qd-chip-success' : 'qd-chip-info'}`, {}, r.doc_kind === 'sale' ? 'مبيعات' : 'مشتريات')),
          h('td', { dir: 'ltr' }, h('strong', {}, r.doc_no)),
          h('td', { dir: 'ltr' }, String(r.doc_date || '').slice(0, 10)),
          h('td', {}, r.product_name, r.variant_label ? h('span.qd-muted', {}, ` — ${r.variant_label}`) : null),
          h('td.qd-num', {}, qty(r.qty)),
          h('td.qd-num', {}, money(r.unit_price)),
          h('td.qd-num', {}, h('strong', {}, money(r.line_total))),
        ))),
      ),
    ));
  }

  function renderInvoiceDetails() {
    const fFrom = h('input', { type: 'date', value: fromDate, on: { change: (e) => { fromDate = e.target.value; refresh(); } } });
    const fTo = h('input', { type: 'date', value: toDate, on: { change: (e) => { toDate = e.target.value; refresh(); } } });
    const fBr = h('select', { on: { change: (e) => { branchFilter = e.target.value; refresh(); } } },
      h('option', { value: '' }, 'كل الفروع'), ...branches.map((b) => h('option', { value: b.id, selected: branchFilter === b.id }, b.name)));
    const fPay = h('select', { on: { change: (e) => { payStatusFilter = e.target.value; refresh(); } } },
      h('option', { value: '' }, 'كل حالات السداد'),
      h('option', { value: 'paid', selected: payStatusFilter === 'paid' }, 'مسدّدة بالكامل'),
      h('option', { value: 'partial', selected: payStatusFilter === 'partial' }, 'سداد جزئي'),
      h('option', { value: 'unpaid', selected: payStatusFilter === 'unpaid' }, 'غير مسدّدة'),
      h('option', { value: 'overdue', selected: payStatusFilter === 'overdue' }, 'متأخرة السداد'),
    );
    const bar = h('div.qd-card.qd-filters-row', {},
      h('label.qd-field', {}, h('span', {}, 'من تاريخ'), fFrom),
      h('label.qd-field', {}, h('span', {}, 'إلى تاريخ'), fTo),
      h('label.qd-field', {}, h('span', {}, 'الفرع'), fBr),
      h('label.qd-field', {}, h('span', {}, 'حالة السداد'), fPay),
    );

    const totAll = invDetailRows.reduce((a, r) => a + Number(r.total || 0), 0);
    const totPaid = invDetailRows.reduce((a, r) => a + Number(r.paid_amount || 0), 0);
    const totRem = invDetailRows.reduce((a, r) => a + Number(r.remaining_amount || 0), 0);
    const kpis = h('div.qd-kpi-strip', {},
      h('div.qd-kpi-box', {}, h('small', {}, 'إجمالي الفواتير'), h('strong', { dir: 'ltr' }, money(totAll))),
      h('div.qd-kpi-box', {}, h('small', {}, 'المحصّل (المدفوع)'), h('strong', { dir: 'ltr' }, money(totPaid))),
      h('div.qd-kpi-box', {}, h('small', {}, 'المتبقي للتحصيل'), h('strong', { dir: 'ltr' }, money(totRem))),
    );

    if (!invDetailRows.length) {
      return h('div', {}, bar, kpis, h('div.qd-card', {}, h('p.qd-muted', {}, 'لا توجد فواتير مطابقة للفلتر المحدد.')));
    }
    return h('div', {}, bar, kpis, h('div.qd-card.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'رقم الفاتورة'),
          h('th', {}, 'التاريخ'),
          h('th', {}, 'الاستحقاق'),
          h('th', {}, 'الزبون'),
          h('th.qd-num', {}, 'الإجمالي'),
          h('th.qd-num', {}, 'المدفوع'),
          h('th.qd-num', {}, 'المتبقي'),
          h('th', {}, 'حالة السداد'),
        )),
        h('tbody', {}, ...invDetailRows.map((r) => {
          const [lbl, cls] = PAY_STATUS_AR[r.payment_status] || [r.payment_status, ''];
          return h('tr', {},
            h('td', { dir: 'ltr' }, h('strong', {}, r.invoice_no)),
            h('td', { dir: 'ltr' }, String(r.doc_date || '').slice(0, 10)),
            h('td', { dir: 'ltr' }, r.due_date ? String(r.due_date).slice(0, 10) : '—'),
            h('td', {}, r.customer_name),
            h('td.qd-num', {}, money(r.total)),
            h('td.qd-num', {}, money(r.paid_amount)),
            h('td.qd-num', {}, h('strong', {}, money(r.remaining_amount))),
            h('td', {}, h(`span.qd-chip.${cls}`, {}, r.days_overdue > 0 ? `${lbl} (${r.days_overdue} يوم)` : lbl)),
          );
        })),
      ),
    ));
  }

  function renderMonthly() {
    const yrIn = h('input', { type: 'number', min: '2000', max: '2199', value: String(yearFilter), on: { change: (e) => { yearFilter = Number(e.target.value) || curYear; refresh(); } } });
    const fBr = h('select', { on: { change: (e) => { branchFilter = e.target.value; refresh(); } } },
      h('option', { value: '' }, 'كل الفروع'), ...branches.map((b) => h('option', { value: b.id, selected: branchFilter === b.id }, b.name)));
    const bar = h('div.qd-card.qd-filters-row', {},
      h('label.qd-field', {}, h('span', {}, 'السنة'), yrIn),
      h('label.qd-field', {}, h('span', {}, 'الفرع'), fBr),
    );
    const maxSales = Math.max(1, ...monthlyRows.map((r) => Number(r.total_sales || 0)));
    return h('div', {}, bar, h('div.qd-card.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'الشهر'),
          h('th.qd-num', {}, 'عدد الفواتير'),
          h('th.qd-num', {}, 'المبيعات'),
          h('th.qd-num', {}, 'التكلفة'),
          h('th.qd-num', {}, 'مجمل الربح'),
          h('th', {}, 'المؤشر'),
        )),
        h('tbody', {}, ...monthlyRows.map((r) => {
          const pct = Math.min(100, Math.round((Number(r.total_sales || 0) / maxSales) * 100));
          return h('tr', {},
            h('td', {}, h('strong', {}, MONTHS_AR[(r.month_no || 1) - 1] || String(r.month_no))),
            h('td.qd-num', {}, String(r.invoice_count || 0)),
            h('td.qd-num', {}, money(r.total_sales)),
            h('td.qd-num', {}, money(r.total_cost)),
            h('td.qd-num', {}, h('strong', {}, money(r.gross_profit))),
            h('td.qd-meter-cell', {}, h('div.qd-meter-track', {},
              h('div.qd-meter-fill', { style: `width:${pct}%` }))),
          );
        })),
      ),
    ));
  }

  function renderReps() {
    const yrIn = h('input', { type: 'number', min: '2000', max: '2199', value: String(yearFilter), on: { change: (e) => { yearFilter = Number(e.target.value) || curYear; refresh(); } } });
    const moSel = h('select', { on: { change: (e) => { monthFilter = Number(e.target.value) || 1; refresh(); } } },
      ...MONTHS_AR.map((m, i) => h('option', { value: String(i + 1), selected: monthFilter === i + 1 }, `${i + 1} — ${m}`)));
    const bar = h('div.qd-card.qd-filters-row', {},
      h('label.qd-field', {}, h('span', {}, 'السنة'), yrIn),
      h('label.qd-field', {}, h('span', {}, 'الشهر'), moSel),
    );
    if (!repRows.length) {
      return h('div', {}, bar, h('div.qd-card', {}, h('p.qd-muted', {}, 'لم تُعيَّن أهداف مناديب لهذا الشهر بعد. استخدم زر «+ تعيين هدف مندوب» لإضافة هدف ونسبة عمولة.')));
    }
    return h('div', {}, bar, h('div.qd-card.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'المندوب'),
          h('th.qd-num', {}, 'الهدف الشهري'),
          h('th.qd-num', {}, 'المبيعات الفعلية'),
          h('th.qd-num', {}, 'نسبة الإنجاز'),
          h('th.qd-num', {}, 'نسبة العمولة %'),
          h('th.qd-num', {}, 'العمولة المستحقة'),
        )),
        h('tbody', {}, ...repRows.map((r) => h('tr', {},
          h('td', {}, h('strong', {}, r.rep_name)),
          h('td.qd-num', {}, money(r.target_amount)),
          h('td.qd-num', {}, money(r.actual_sales)),
          h('td.qd-num', {}, h(`span.qd-chip.${Number(r.achievement_pct) >= 100 ? 'qd-chip-success' : 'qd-chip-info'}`, {}, `${r.achievement_pct}%`)),
          h('td.qd-num', {}, `${r.commission_pct}%`),
          h('td.qd-num', {}, h('strong', {}, money(r.commission_amount))),
        ))),
      ),
    ));
  }

  function renderControls() {
    const state = { ...controls };
    const mkToggle = (key, title, desc) => {
      const cb = h('input', { type: 'checkbox', checked: Boolean(state[key]), on: { change: (e) => { state[key] = e.target.checked; } } });
      return h('label.qd-card.qd-toggle-card', {},
        cb,
        h('div', {}, h('strong', {}, title), h('div.qd-muted', {}, desc)),
      );
    };

    const errEl = h('div');
    return h('div', {},
      errEl,
      h('div.qd-cards', { style: 'margin-bottom:14px' },
        mkToggle('prevent_below_cost', 'منع البيع بأقل من التكلفة', 'يمنع النظام تلقائياً ترحيل أي فاتورة بيع يقل إجماليها عن متوسط تكلفة الأصناف.'),
        mkToggle('allow_negative_stock', 'السماح بالمخزون السالب', 'السماح بترحيل فواتير البيع حتى عند عدم كفاية الرصيد المخزني (لا يُنصح به افتراضياً).'),
        mkToggle('allow_line_warehouse', 'تعدد المخازن على سطر الفاتورة', 'تمكين اختيار مخزن مستقل لكل بند داخل فاتورة البيع أو الشراء الواحدة.'),
        mkToggle('require_payment_on_cash', 'إلزام السداد في الفاتورة النقدية', 'اشتراط تحديد الخزينة والمبلغ المدفوع عند ترحيل الفواتير النقدية.'),
      ),
      canSettings
        ? h('button.qd-btn-primary', {
            type: 'button',
            on: {
              click: async () => {
                mount(errEl, []);
                try {
                  await runCmd('settings.set_invoice_controls', state);
                  controls = { ...state };
                  toast('تم حفظ ضوابط وسياسات الفواتير بنجاح', 'success');
                } catch (e) {
                  mount(errEl, errorBox(e));
                }
              },
            },
          }, 'حفظ ضوابط الفواتير')
        : h('p.qd-muted', {}, 'تعديل ضوابط الفواتير يتطلب صلاحية إدارة الإعدادات.'),
    );
  }

  async function openRepTargetDialog() {
    if (!members.length) {
      const res = await list(`${base()}/members`).catch(() => ({ items: [] }));
      members = res?.items || [];
    }
    const me = getState().user;
    const opts = members.length
      ? members.map((m) => [m.user_id || m.id, m.display_name || m.name || m.email])
      : (me?.id ? [[me.id, me.display_name || me.email || 'المستخدم الحالي']] : []);

    const errEl = h('div');
    const userSel = h('select', {}, ...opts.map(([id, lbl]) => h('option', { value: id }, lbl)));
    const yrIn = h('input', { type: 'number', min: '2000', max: '2199', value: String(yearFilter) });
    const moSel = h('select', {}, ...MONTHS_AR.map((m, i) => h('option', { value: String(i + 1), selected: monthFilter === i + 1 }, `${i + 1} — ${m}`)));
    const tgtIn = h('input', { type: 'number', step: '0.001', min: '0', value: '10000' });
    const pctIn = h('input', { type: 'number', step: '0.1', min: '0', max: '100', value: '2.5' });
    const notesIn = h('input', { type: 'text', placeholder: 'ملاحظات اختيارية' });

    showModal({
      title: 'تعيين هدف وعمولة مندوب مبيعات',
      body: h('div', {},
        errEl,
        h('label.qd-field', {}, h('span', {}, 'المندوب *'), userSel),
        h('div.qd-filters-row', {},
          h('label.qd-field', {}, h('span', {}, 'السنة *'), yrIn),
          h('label.qd-field', {}, h('span', {}, 'الشهر *'), moSel),
        ),
        h('div.qd-filters-row', {},
          h('label.qd-field', {}, h('span', {}, 'الهدف الشهري *'), tgtIn),
          h('label.qd-field', {}, h('span', {}, 'نسبة العمولة %'), pctIn),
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
                await runCmd('sales.set_rep_target', {
                  user_id: userSel.value,
                  fiscal_year: Number(yrIn.value) || curYear,
                  month: Number(moSel.value) || curMonth,
                  target_amount: num(tgtIn.value) || 0,
                  commission_pct: num(pctIn.value) || 0,
                  ...(notesIn.value.trim() ? { notes: notesIn.value.trim() } : {}),
                });
                close();
                toast('تم حفظ هدف وعمولة المندوب بنجاح', 'success');
                yearFilter = Number(yrIn.value) || curYear;
                monthFilter = Number(moSel.value) || curMonth;
                await refresh();
              } catch (e) {
                mount(errEl, errorBox(e));
              }
            },
          },
        }, 'حفظ الهدف'),
      ],
    });
  }

  function exportCsv() {
    if (tab === 'profitability') {
      downloadCsv('sales-profitability.csv', [companyName(), 'ربحية الفواتير', `${fromDate} — ${toDate}`],
        ['رقم الفاتورة', 'التاريخ', 'الزبون', 'القناة', 'المبيعات', 'التكلفة', 'مجمل الربح', 'الهامش %'],
        profitRows.map((r) => [r.invoice_no, String(r.doc_date || '').slice(0, 10), r.customer_name, r.channel, r.total_sales, r.total_cost, r.gross_profit, r.margin_pct]));
    } else if (tab === 'item_profit') {
      downloadCsv('item-profitability.csv', [companyName(), 'ربحية الأصناف والحركة', `${fromDate} — ${toDate}`],
        ['الصنف', 'المتغير', 'رمز الصنف', 'الكمية', 'الفواتير', 'المبيعات', 'التكلفة', 'الربح', 'الهامش %'],
        itemProfitRows.map((r) => [r.product_name, r.variant_label, r.sku, r.qty_sold, r.invoice_count, r.total_sales, r.total_cost, r.gross_profit, r.margin_pct]));
    } else if (tab === 'party_items') {
      downloadCsv('party-items-statement.csv', [companyName(), 'كشف حساب الجهة بالأصناف', `${fromDate} — ${toDate}`],
        ['النوع', 'المستند', 'التاريخ', 'الصنف', 'المتغير', 'الكمية', 'السعر', 'الإجمالي'],
        partyItemRows.map((r) => [r.doc_kind === 'sale' ? 'مبيعات' : 'مشتريات', r.doc_no, String(r.doc_date || '').slice(0, 10), r.product_name, r.variant_label, r.qty, r.unit_price, r.line_total]));
    } else if (tab === 'invoice_details') {
      downloadCsv('invoice-details-collections.csv', [companyName(), 'تفاصيل الفواتير والتحصيلات', `${fromDate} — ${toDate}`],
        ['الفاتورة', 'التاريخ', 'الاستحقاق', 'الزبون', 'الإجمالي', 'المدفوع', 'المتبقي', 'الحالة', 'أيام التأخير'],
        invDetailRows.map((r) => [r.invoice_no, String(r.doc_date || '').slice(0, 10), r.due_date || '', r.customer_name, r.total, r.paid_amount, r.remaining_amount, PAY_STATUS_AR[r.payment_status]?.[0] || r.payment_status, r.days_overdue]));
    } else if (tab === 'monthly') {
      downloadCsv(`sales-monthly-${yearFilter}.csv`, [companyName(), `المبيعات الشهرية ${yearFilter}`],
        ['الشهر', 'عدد الفواتير', 'المبيعات', 'التكلفة', 'مجمل الربح'],
        monthlyRows.map((r) => [MONTHS_AR[(r.month_no || 1) - 1], r.invoice_count, r.total_sales, r.total_cost, r.gross_profit]));
    } else if (tab === 'reps') {
      downloadCsv(`rep-commissions-${yearFilter}-${monthFilter}.csv`, [companyName(), `أهداف المناديب ${yearFilter}-${monthFilter}`],
        ['المندوب', 'الهدف', 'المبيعات الفعلية', 'الإنجاز %', 'العمولة %', 'العمولة المستحقة'],
        repRows.map((r) => [r.rep_name, r.target_amount, r.actual_sales, r.achievement_pct, r.commission_pct, r.commission_amount]));
    }
  }

  function printCurrent() {
    const tbl = page.querySelector('table.qd-table');
    if (!tbl) return;
    const titles = {
      profitability: 'تقرير ربحية الفواتير والمبيعات',
      item_profit: 'تقرير ربحية الأصناف والأكثر/الأقل حركة',
      party_items: 'كشف حساب الجهة بالأصناف',
      invoice_details: 'الحركة التفصيلية للفواتير والتحصيلات',
      monthly: `تقرير المبيعات الشهرية — ${yearFilter}`,
      reps: `تقرير أهداف وعمولات المناديب — ${MONTHS_AR[monthFilter - 1]} ${yearFilter}`,
    };
    printReport({
      title: titles[tab] || 'تقرير المبيعات',
      period: `${fromDate} — ${toDate}`,
      scope: companyName(),
      table: tbl.cloneNode(true),
      wide: true,
    });
  }

  refresh();
});
