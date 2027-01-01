// المحاسبة ← الأوراق المالية والشيكات (المرحلة 3):
// إدخال ورقة قبض/دفع مفردة أو توليد سلسلة شيكات متسلسلة دفعة واحدة،
// مع إجراءات مباشرة (إيداع بالبنك، تحصيل/صرف، ارتجاع، تظهير، فك تظهير، إلغاء) وترحيل قيود متوازنة،
// ونافذة تقارير شيكات موحّدة تضم 15+ تقريراً فورياً مع تصدير CSV وطباعة A4.
import { h, mount, skeleton } from '../dom.js';
import { list, command } from '../api.js';
import { getState, hasAny } from '../state.js';
import { registerPage } from '../router.js';
import { openDialog } from '../components/dialog.js';
import { withSecondFactor } from '../components/second-factor.js';
import { journalSourceButton } from '../components/journal-link.js';
import { toast } from '../components/toast.js';
import { errorBox } from '../components/form.js';
import { accountingError } from '../labels.js';
import { money } from '../format.js';
import { today, branchOptions, accountOptions, filterChips } from './accounting-common.js';
import { base, day, loadAll, loadTreasuries, loadParties, treasuryOptions, partyOptions, field } from './finance-common.js';
import { companyName, downloadCsv, printReport, addDays } from './report-common.js';

const KIND_LBL = { receivable: 'ورقة قبض', payable: 'ورقة دفع' };
const PORT_LBL = {
  in_hand: 'باليد / المحفظة',
  under_collection: 'برسم التحصيل',
  collected: 'محصّلة',
  returned: 'مرتدة / مرتجعة',
  endorsed: 'مظهّرة',
  paid: 'مسددة',
  cancelled: 'ملغاة',
};
const STATUS_CHIP = {
  open: ['مفتوحة', 'qd-chip-info'],
  deposited: ['مودعة بالبنك', 'qd-chip-warn'],
  collected: ['محصّلة', 'qd-chip-success'],
  paid: ['مسددة', 'qd-chip-success'],
  returned: ['مرتدة', 'qd-chip-danger'],
  endorsed: ['مظهّرة', 'qd-chip-info'],
  cancelled: ['ملغاة', 'qd-chip-danger'],
};

const REPORT_PRESETS = [
  ['all', 'كل الأوراق المالية', {}],
  ['rec_all', 'كل أوراق القبض', { kind: 'receivable' }],
  ['rec_hand', 'أوراق قبض باليد', { kind: 'receivable', portfolio: 'in_hand' }],
  ['rec_bank', 'أوراق قبض برسم التحصيل', { kind: 'receivable', portfolio: 'under_collection' }],
  ['rec_collected', 'أوراق قبض محصّلة', { kind: 'receivable', status: 'collected' }],
  ['rec_returned', 'أوراق قبض مرتدة', { kind: 'receivable', status: 'returned' }],
  ['rec_endorsed', 'أوراق قبض مظهّرة', { kind: 'receivable', status: 'endorsed' }],
  ['rec_overdue', 'أوراق قبض مستحقة / متأخرة', { kind: 'receivable', status: 'open', due_to: () => today() }],
  ['pay_all', 'كل أوراق الدفع', { kind: 'payable' }],
  ['pay_open', 'أوراق دفع مفتوحة', { kind: 'payable', status: 'open' }],
  ['pay_paid', 'أوراق دفع مسددة', { kind: 'payable', status: 'paid' }],
  ['pay_returned', 'أوراق دفع مرتدة', { kind: 'payable', status: 'returned' }],
  ['pay_overdue', 'أوراق دفع مستحقة / متأخرة', { kind: 'payable', status: 'open', due_to: () => today() }],
  ['upcoming_30', 'تدفق الاستحقاقات (30 يوماً)', { due_from: () => today(), due_to: () => addDays(today(), 30) }],
  ['cancelled', 'الأوراق الملغاة', { status: 'cancelled' }],
];

registerPage('cheques', (container) => {
  const page = h('div.qd-page');
  mount(container, page);
  const canWrite = hasAny(['payments.collect', 'payments.disburse']);

  let tab = 'register'; // register | reports
  let presetKey = 'all';
  let filters = { kind: '', status: '', from: '', to: '', due_from: '', due_to: '', party: '', account: '' };
  let rows = [];
  let lk = { treasuries: [], parties: [], accounts: [] };

  async function ensureLookups() {
    if (lk.accounts.length) return;
    const [treasuries, parties, accounts] = await Promise.all([
      loadTreasuries().catch(() => []),
      loadParties().catch(() => []),
      loadAll(`${base()}/accounts`).catch(() => []),
    ]);
    lk = { treasuries, parties, accounts: accounts.filter((a) => a.is_posting && a.status === 'active' && !a.control_kind) };
  }

  function buildQuery() {
    const p = new URLSearchParams();
    const active = tab === 'reports'
      ? (REPORT_PRESETS.find((x) => x[0] === presetKey)?.[2] || {})
      : {};
    const merged = { ...filters };
    for (const [k, v] of Object.entries(active)) {
      merged[k] = typeof v === 'function' ? v() : v;
    }
    for (const [k, v] of Object.entries(merged)) {
      if (v) p.set(k, v);
    }
    const qs = p.toString();
    return `${base()}/cheques${qs ? `?${qs}` : ''}`;
  }

  async function loadRows() {
    const url = buildQuery();
    const all = [];
    let after = null;
    for (let i = 0; i < 20; i += 1) {
      const res = await list(url, after ? { after } : {});
      all.push(...(res.items || []));
      if (!res.next || res.next === after) break;
      after = res.next;
    }
    rows = all;
  }

  function statusChip(st) {
    const [lbl, cls] = STATUS_CHIP[st] || [st, 'qd-chip'];
    return h(`span.qd-chip.${cls}`, {}, lbl);
  }

  function kpiSummary() {
    const recOpen = rows.filter((r) => r.kind === 'receivable' && ['open', 'deposited'].includes(r.status)).reduce((s, r) => s + Number(r.amount || 0), 0);
    const payOpen = rows.filter((r) => r.kind === 'payable' && ['open', 'deposited'].includes(r.status)).reduce((s, r) => s + Number(r.amount || 0), 0);
    const collected = rows.filter((r) => ['collected', 'paid'].includes(r.status)).reduce((s, r) => s + Number(r.amount || 0), 0);
    const returned = rows.filter((r) => r.status === 'returned').reduce((s, r) => s + Number(r.amount || 0), 0);
    return h('div.qd-kpi-strip', {},
      h('div.qd-kpi-box', {}, h('small', {}, 'أوراق قبض مفتوحة'), h('strong', { dir: 'ltr' }, money(recOpen))),
      h('div.qd-kpi-box', {}, h('small', {}, 'أوراق دفع مفتوحة'), h('strong', { dir: 'ltr' }, money(payOpen))),
      h('div.qd-kpi-box', {}, h('small', {}, 'محصّلة / مسددة'), h('strong', { dir: 'ltr' }, money(collected))),
      h('div.qd-kpi-box', {}, h('small', {}, 'مرتدة / مرتجعة'), h('strong', { dir: 'ltr' }, money(returned))),
    );
  }

  function actionButtons(ch) {
    const jeBtn = journalSourceButton({ type: 'cheque', id: ch.id, label: 'القيد', cls: 'qd-chq-btn' });
    if (!canWrite) return jeBtn ? h('div.qd-chq-actions', {}, jeBtn) : '—';
    const btns = jeBtn ? [jeBtn] : [];
    const mk = (lbl, act, cls = '') => h(`button.qd-chq-btn${cls ? `.${cls}` : ''}`, {
      type: 'button',
      on: { click: () => openActionDialog(ch, act) },
    }, lbl);
    if (ch.status === 'open' || ch.status === 'returned') {
      if (ch.kind === 'receivable') btns.push(mk('إيداع', 'deposit'));
    }
    if (ch.status === 'open' || ch.status === 'deposited') {
      btns.push(mk(ch.kind === 'receivable' ? 'تحصيل' : 'صرف', 'collect'));
      btns.push(mk('ارتجاع', 'return', 'qd-danger'));
    }
    if (ch.kind === 'receivable' && (ch.status === 'open' || ch.status === 'returned')) {
      btns.push(mk('تظهير', 'endorse'));
    }
    if (ch.status === 'endorsed') {
      btns.push(mk('فك تظهير', 'unendorse'));
    }
    if (!['collected', 'paid', 'cancelled'].includes(ch.status)) {
      btns.push(mk('إلغاء', 'cancel', 'qd-danger'));
    }
    return h('div.qd-chq-actions', {}, ...btns);
  }

  function buildTable(showActions) {
    const heads = [
      ['رقم الورقة', false],
      ['النوع', false],
      ['التحرير', false],
      ['الاستحقاق', false],
      ['الجهة / الحساب المقابل', false],
      ['المحفظة', false],
      ['المبلغ', true],
      ['الحالة', false],
    ];
    if (showActions) heads.push(['الإجراءات', false]);
    const curAr = (c) => (c === 'LYD' ? 'د.ل' : (c || ''));
    return h('table.qd-table.qd-table-compact', {},
      h('thead', {}, h('tr', {}, ...heads.map(([t, isNum]) => h(isNum ? 'th.qd-num' : 'th', {}, t)))),
      h('tbody', {}, ...(rows.length ? rows.map((r) => h('tr', {},
        h('td', { dir: 'ltr' }, h('b', {}, r.cheque_no)),
        h('td.qd-nowrap', {}, KIND_LBL[r.kind] || r.kind),
        h('td', { dir: 'ltr' }, day(r.issue_date)),
        h('td', { dir: 'ltr' }, day(r.due_date)),
        h('td', {}, h('div', {}, r.party_name || `${r.counter_code} — ${r.counter_name}`), r.description ? h('small.qd-muted', {}, r.description) : null),
        h('td.qd-nowrap', {}, PORT_LBL[r.portfolio] || r.portfolio),
        h('td.qd-num', {}, `${money(r.amount)} ${curAr(r.currency)}`),
        h('td.qd-nowrap', {}, statusChip(r.status)),
        showActions ? h('td.qd-nowrap', {}, actionButtons(r)) : null,
      )) : [h('tr', {}, h('td', { colspan: heads.length }, h('p.qd-muted', {}, 'لا توجد أوراق مالية مطابقة للتصفية الحالية.')))])),
    );
  }

  function exportCurrentCsv() {
    const title = tab === 'reports' ? (REPORT_PRESETS.find((x) => x[0] === presetKey)?.[1] || 'تقارير الشيكات') : 'سجل الأوراق المالية والشيكات';
    downloadCsv(`cheques-${today()}.csv`, [companyName(), title, `التاريخ: ${today()}`, `عدد الأوراق: ${rows.length}`],
      ['رقم الورقة', 'النوع', 'تاريخ التحرير', 'تاريخ الاستحقاق', 'الجهة', 'الحساب المقابل', 'المحفظة', 'المبلغ', 'العملة', 'الحالة', 'الشرح'],
      rows.map((r) => [r.cheque_no, KIND_LBL[r.kind] || r.kind, day(r.issue_date), day(r.due_date), r.party_name || '', `${r.counter_code} ${r.counter_name}`, PORT_LBL[r.portfolio] || r.portfolio, Number(r.amount), r.currency, STATUS_CHIP[r.status]?.[0] || r.status, r.description || '']));
  }

  function openCreateDialog() {
    const st = getState();
    const defBranch = st.branchId || (st.branches || [])[0]?.id || '';
    openDialog((panel, close) => {
      const f = {
        branch: defBranch, kind: 'receivable', cheque_no: '', description: '',
        counter_account: lk.accounts[0]?.id || '', party: '', currency: 'LYD',
        treasury: lk.treasuries[0]?.id || '', issue_date: today(), due_date: addDays(today(), 30),
        amount: '', count: '1', interval_days: '30', notes: '',
      };
      const msg = h('div');
      const save = h('button.qd-btn-primary', { type: 'submit' }, 'حفظ الورقة / السلسلة');
      const inp = (key, attrs = {}) => h('input', { value: f[key], ...attrs, on: { input: (e) => { f[key] = e.target.value; } } });
      const sel = (key, opts) => h('select', { on: { change: (e) => { f[key] = e.target.value; } } },
        ...opts.map((o) => (Array.isArray(o) ? h('option', { value: o[0], selected: o[0] === f[key] }, o[1]) : o)));

      mount(panel, h('form', { on: { submit: async (e) => {
        e.preventDefault();
        const amt = Number(f.amount);
        const cnt = Math.max(1, Math.min(24, Number(f.count) || 1));
        const step = Math.max(1, Math.min(365, Number(f.interval_days) || 30));
        if (!f.cheque_no.trim() || !f.counter_account || !Number.isFinite(amt) || amt <= 0) {
          mount(msg, errorBox('يرجى إدخال رقم الورقة والحساب المقابل والمبلغ الصحيح.'));
          return;
        }
        save.disabled = true;
        const payload = {
          branch: f.branch, kind: f.kind, cheque_no: f.cheque_no.trim(),
          counter_account: f.counter_account, issue_date: f.issue_date, due_date: f.due_date,
          amount: amt, currency: f.currency, count: cnt, interval_days: step,
          ...(f.description.trim() ? { description: f.description.trim() } : {}),
          ...(f.party ? { party: f.party } : {}),
          ...(f.treasury ? { treasury: f.treasury } : {}),
          ...(f.notes.trim() ? { notes: f.notes.trim() } : {}),
        };
        const r = await command(`${base()}/commands/cheques.create`, payload, { intent: `cheques.create:${f.cheque_no}:${cnt}` });
        if (r.ok) {
          toast(cnt > 1 ? `تم توليد ${cnt} شيكات متسلسلة بنجاح.` : 'تم تسجيل الورقة المالية بنجاح.', { kind: 'success' });
          close(true);
          render();
        } else {
          mount(msg, errorBox(accountingError(r.error) || 'تعذّر حفظ الشيك.'));
          save.disabled = false;
        }
      } } },
        h('h2', {}, 'إضافة ورقة مالية / توليد سلسلة شيكات'),
        field('الفرع', sel('branch', branchOptions(f.branch))),
        field('نوع الورقة', sel('kind', [['receivable', 'ورقة قبض (من زبون)'], ['payable', 'ورقة دفع (لمورد)']])),
        field('رقم الورقة / بداية التسلسل', inp('cheque_no', { placeholder: 'مثلاً: CHQ-1001', dir: 'ltr', required: true })),
        field('الشرح', inp('description', { placeholder: 'مثلاً: دفعة فاتورة مبيعات' })),
        field('الحساب المقابل', sel('counter_account', accountOptions(lk.accounts, f.counter_account))),
        field('الجهة (اختياري)', sel('party', partyOptions(lk.parties, f.party, '— بدون جهة محددة —'))),
        field('الخزينة / البنك للتحصيل', sel('treasury', treasuryOptions(lk.treasuries, f.treasury, { placeholder: '— يُحدد عند التحصيل —' }))),
        field('العملة', sel('currency', [...new Set(['LYD', 'USD', 'EUR', ...(lk.treasuries || []).map((t) => t.currency).filter(Boolean)])].map((c) => [c, c]))),
        field('تاريخ التحرير', inp('issue_date', { type: 'date' })),
        field('تاريخ الاستحقاق (للورقة الأولى)', inp('due_date', { type: 'date' })),
        field('مبلغ الورقة الواحدة', inp('amount', { type: 'number', step: '0.001', min: '0.001', dir: 'ltr', placeholder: '0.000', required: true })),
        h('fieldset.qd-coa-fieldset', {},
          h('legend', {}, 'توليد عدة شيكات متسلسلة دفعة واحدة (اختياري)'),
          field('عدد الأوراق (1 إلى 24)', inp('count', { type: 'number', min: '1', max: '24', dir: 'ltr' })),
          field('الفاصل الزمني بالأيام بين كل شيك', inp('interval_days', { type: 'number', min: '1', max: '365', dir: 'ltr' })),
        ),
        msg,
        h('div.qd-modal-actions', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: () => close(false) } }, 'إلغاء'),
          save),
      ));
    });
  }

  function openActionDialog(ch, act) {
    const ACT_TITLES = {
      deposit: `إيداع الشيك ${ch.cheque_no} برسم التحصيل بالبنك`,
      collect: `${ch.kind === 'receivable' ? 'تحصيل' : 'صرف'} الشيك ${ch.cheque_no} وترحيل القيد`,
      return: `تسجيل ارتجاع / رد الشيك ${ch.cheque_no}`,
      endorse: `تظهير الشيك ${ch.cheque_no} لصالح حساب آخر`,
      unendorse: `فك تظهير الشيك ${ch.cheque_no} وإعادته للمحفظة`,
      cancel: `إلغاء الشيك ${ch.cheque_no} (قابل للاستعادة من تقرير المراجعة)`,
    };
    openDialog((panel, close) => {
      const f = {
        date: today(),
        treasury: ch.treasury_id || lk.treasuries[0]?.id || '',
        endorsed_account: lk.accounts[0]?.id || '',
        reason: ACT_TITLES[act],
      };
      const msg = h('div');
      const ok = h('button.qd-btn-primary', { type: 'submit' }, 'تنفيذ الإجراء');
      const sel = (key, opts) => h('select', { on: { change: (e) => { f[key] = e.target.value; } } },
        ...opts.map((o) => (Array.isArray(o) ? h('option', { value: o[0], selected: o[0] === f[key] }, o[1]) : o)));
      mount(panel, h('form', { on: { submit: async (e) => {
        e.preventDefault();
        ok.disabled = true;
        const payload = {
          cheque: ch.id, action: act, date: f.date,
          ...((act === 'collect' || act === 'deposit') && f.treasury ? { treasury: f.treasury } : {}),
          ...(act === 'endorse' && f.endorsed_account ? { endorsed_account: f.endorsed_account } : {}),
          ...(f.reason.trim() ? { reason: f.reason.trim() } : {}),
        };
        const r = await withSecondFactor(() => command(`${base()}/commands/cheques.action`, payload, { intent: `cheques.action:${ch.id}:${act}` }));
        if (r.cancelled) { ok.disabled = false; return; }
        if (r.ok) {
          toast('تم تنفيذ الإجراء على الورقة المالية بنجاح.', { kind: 'success' });
          close(true);
          render();
        } else {
          mount(msg, errorBox(accountingError(r.error) || 'تعذّر تنفيذ الإجراء.'));
          ok.disabled = false;
        }
      } } },
        h('h2', {}, ACT_TITLES[act]),
        h('p.qd-muted', {}, `المبلغ: ${money(ch.amount)} ${ch.currency} · الاستحقاق: ${day(ch.due_date)}`),
        field('تاريخ الإجراء', h('input', { type: 'date', value: f.date, on: { change: (e) => { f.date = e.target.value; } } })),
        (act === 'collect' || act === 'deposit') ? field('الخزينة / البنك', sel('treasury', treasuryOptions(lk.treasuries, f.treasury))) : null,
        act === 'endorse' ? field('الحساب المُظهَّر إليه', sel('endorsed_account', accountOptions(lk.accounts, f.endorsed_account))) : null,
        field('البيان / السبب', h('input', { value: f.reason, maxlength: 300, on: { input: (e) => { f.reason = e.target.value; } } })),
        msg,
        h('div.qd-modal-actions', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: () => close(false) } }, 'إلغاء'),
          ok),
      ));
    });
  }

  async function render() {
    mount(page, skeleton(5));
    try {
      await ensureLookups();
      await loadRows();
      const head = h('div.qd-inv-head', {},
        h('h1', {}, 'الأوراق المالية والشيكات'),
        canWrite ? h('button.qd-btn-primary', { type: 'button', on: { click: openCreateDialog } }, '+ ورقة مالية / سلسلة شيكات') : null,
        h('button.qd-btn-secondary', { type: 'button', on: { click: exportCurrentCsv } }, 'تصدير إكسل'),
        h('button.qd-btn-secondary', { type: 'button', on: { click: () => printReport({ title: 'الأوراق المالية والشيكات', period: `حتى ${today()}`, scope: 'الشركة', table: buildTable(false), wide: true }) } }, 'طباعة'),
      );
      const tabs = filterChips([
        ['register', 'سجل الشيكات والإجراءات المباشرة'],
        ['reports', 'تقارير الشيكات الموحّدة (15 تقريراً)'],
      ], tab, (k) => { tab = k; render(); });

      const filterBar = tab === 'reports'
        ? h('div.qd-card', {},
            h('p.qd-muted', {}, 'اختر أي تقرير جاهز للتصفية الفورية:'),
            filterChips(REPORT_PRESETS.map(([k, l]) => [k, l]), presetKey, (k) => { presetKey = k; render(); }),
          )
        : h('div.qd-card.qd-rep-bar', {},
            field('النوع', h('select', { on: { change: (e) => { filters.kind = e.target.value; render(); } } },
              h('option', { value: '', selected: !filters.kind }, 'الكل'),
              h('option', { value: 'receivable', selected: filters.kind === 'receivable' }, 'أوراق قبض'),
              h('option', { value: 'payable', selected: filters.kind === 'payable' }, 'أوراق دفع'))),
            field('الحالة', h('select', { on: { change: (e) => { filters.status = e.target.value; render(); } } },
              h('option', { value: '', selected: !filters.status }, 'الكل'),
              ...Object.entries(STATUS_CHIP).map(([k, [l]]) => h('option', { value: k, selected: filters.status === k }, l)))),
            field('الجهة', h('select', { on: { change: (e) => { filters.party = e.target.value; render(); } } },
              h('option', { value: '', selected: !filters.party }, 'كل الجهات'),
              ...lk.parties.map((p) => h('option', { value: p.id, selected: filters.party === p.id }, p.name)))),
            field('تحرير من', h('input', { type: 'date', value: filters.from, on: { change: (e) => { filters.from = e.target.value; render(); } } })),
            field('تحرير إلى', h('input', { type: 'date', value: filters.to, on: { change: (e) => { filters.to = e.target.value; render(); } } })),
            field('استحقاق من', h('input', { type: 'date', value: filters.due_from, on: { change: (e) => { filters.due_from = e.target.value; render(); } } })),
            field('استحقاق إلى', h('input', { type: 'date', value: filters.due_to, on: { change: (e) => { filters.due_to = e.target.value; render(); } } })),
            h('div.qd-inv-field', {}, h('span', {}, 'سريع'), h('div', {},
              h('button.qd-btn-secondary', { type: 'button', on: { click: () => { const t = today(); filters.from = t; filters.to = t; render(); } } }, 'اليوم'), ' ',
              h('button.qd-link-btn', { type: 'button', on: { click: () => { filters = { kind: '', status: '', from: '', to: '', due_from: '', due_to: '', party: '', account: '' }; render(); } } }, 'مسح'))),
          );

      mount(page, [
        head,
        tabs,
        kpiSummary(),
        filterBar,
        h('div.qd-card.qd-table-wrap', {}, buildTable(tab === 'register')),
      ]);
    } catch (err) {
      mount(page, errorBox(accountingError(err) || err.message));
    }
  }

  render();
});
