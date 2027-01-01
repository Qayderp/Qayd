// المحاسبة ← الأصول الثابتة والإهلاك الشهري (الدفعة 19 — متوافق مع معيار IAS 16 والترحيل 0164):
// سجل الأصول الثابتة، إضافة/تعديل أصل، تشغيل الإهلاك الشهري الآلي بقيود متوازنة،
// استبعاد الأصل (بيع أو تخريد)، بطاقة تفاصيل الأصل وسجل إهلاكه، وتصدير CSV وطباعة A4.
import { h, mount, skeleton } from '../dom.js';
import { get, list, command } from '../api.js';
import { getState, hasAny } from '../state.js';
import { registerPage } from '../router.js';
import { openDialog } from '../components/dialog.js';
import { journalEntryLink } from '../components/journal-link.js';
import { toast } from '../components/toast.js';
import { errorBox } from '../components/form.js';
import { accountingError } from '../labels.js';
import { money } from '../format.js';
import { today, branchOptions, branchName, filterChips, countNumber, amountNumber } from './accounting-common.js';
import { base, day, loadAll, loadTreasuries, treasuryOptions, field, info } from './finance-common.js';
import { companyName, downloadCsv, printReport, num } from './report-common.js';

export const STATUS_CHIP = {
  active: ['نشط', 'qd-chip-success'],
  fully_depreciated: ['مُهلك بالكامل', 'qd-chip-info'],
  disposed: ['مُستبعد', 'qd-chip-danger'],
};

export const METHOD_LABEL = {
  straight_line: 'القسط الثابت',
  declining_balance: 'القسط المتناقص',
};

export const DEFAULT_CATEGORIES = [
  'أراضٍ ومبانٍ',
  'معدات وآلات',
  'أثاث وتجهيزات',
  'سيارات ووسائل نقل',
  'أجهزة حاسوب وتقنية',
  'تحسينات مباني مستأجرة',
];

export function statusLabel(st) {
  return STATUS_CHIP[st]?.[0] || st || '—';
}

export function methodLabel(m) {
  return METHOD_LABEL[m] || m || '—';
}

export function summarizeAssets(rows) {
  let totalCost = 0;
  let totalAccum = 0;
  let totalNbv = 0;
  let activeCount = 0;
  for (const r of rows || []) {
    const cost = Number(r.acquisition_cost || 0);
    const accum = Number(r.accumulated_depreciation || 0);
    const nbv = r.net_book_value != null ? Number(r.net_book_value) : Math.max(0, cost - accum);
    if (r.status !== 'disposed') {
      totalCost += cost;
      totalAccum += accum;
      totalNbv += nbv;
    }
    if (r.status === 'active') activeCount += 1;
  }
  return {
    count: (rows || []).length,
    activeCount,
    totalCost: Math.round(totalCost * 1000) / 1000,
    totalAccum: Math.round(totalAccum * 1000) / 1000,
    totalNbv: Math.round(totalNbv * 1000) / 1000,
  };
}

function accountSelectOptions(accounts, selected, allowedTypes, placeholder = 'اختر الحساب') {
  const filtered = (accounts || [])
    .filter((a) => a.is_posting && a.status === 'active' && !a.control_kind && (!allowedTypes || allowedTypes.includes(a.type)))
    .sort((a, b) => String(a.code || '').localeCompare(String(b.code || ''), 'en', { numeric: true }));
  return [
    h('option', { value: '', selected: !selected }, placeholder),
    ...filtered.map((a) => h('option', { value: a.id, selected: a.id === selected }, `${a.code} — ${a.name}`)),
  ];
}

function parseHashQuery() {
  const raw = String(window.location.hash || '');
  const idx = raw.indexOf('?');
  return idx >= 0 ? new URLSearchParams(raw.slice(idx + 1)) : new URLSearchParams();
}

function statusChip(st) {
  const [lbl, cls] = STATUS_CHIP[st] || [st || '—', 'qd-chip'];
  return h(`span.qd-chip.${cls}`, {}, lbl);
}

registerPage('fixed-assets', (container) => {
  const page = h('div.qd-page');
  mount(container, page);

  const canManage = hasAny(['accounting.rules.manage']);
  const canPost = hasAny(['journal.post']);

  const qInit = parseHashQuery();
  let tab = qInit.get('tab') === 'runs' ? 'runs' : 'register';
  let statusFilter = '';
  let branchFilter = '';
  let searchText = '';
  let periodFilter = '';
  let assets = [];
  let runs = [];
  let lk = { accounts: [], treasuries: [], costCenters: [], loaded: false };

  async function ensureLookups() {
    if (lk.loaded) return;
    const [accounts, treasuries, costCenters] = await Promise.all([
      loadAll(`${base()}/accounts`).catch(() => []),
      loadTreasuries().catch(() => []),
      loadAll(`${base()}/cost-centers`).catch(() => []),
    ]);
    lk = { accounts, treasuries, costCenters, loaded: true };
  }

  async function loadAssets() {
    const p = new URLSearchParams();
    if (statusFilter) p.set('status', statusFilter);
    if (branchFilter) p.set('branch', branchFilter);
    const qs = p.toString();
    const url = `${base()}/fixed-assets${qs ? `?${qs}` : ''}`;
    const all = [];
    let after = null;
    for (let i = 0; i < 20; i += 1) {
      const res = await list(url, after ? { after } : {});
      all.push(...(res.items || []));
      if (!res.next || res.next === after) break;
      after = res.next;
    }
    assets = all;
  }

  async function loadRuns() {
    const p = new URLSearchParams();
    if (periodFilter && /^[0-9]{4}-(0[1-9]|1[0-2])$/.test(periodFilter)) p.set('period', periodFilter);
    const qs = p.toString();
    const url = `${base()}/depreciation-runs${qs ? `?${qs}` : ''}`;
    const all = [];
    let after = null;
    for (let i = 0; i < 20; i += 1) {
      const res = await list(url, after ? { after } : {});
      all.push(...(res.items || []));
      if (!res.next || res.next === after) break;
      after = res.next;
    }
    runs = all;
  }

  function filteredAssets() {
    const q = searchText.trim().toLowerCase();
    if (!q) return assets;
    return assets.filter((a) => (
      String(a.asset_code || '').toLowerCase().includes(q)
      || String(a.name || '').toLowerCase().includes(q)
      || String(a.category || '').toLowerCase().includes(q)
      || String(a.custodian || '').toLowerCase().includes(q)
      || String(a.location || '').toLowerCase().includes(q)
      || String(a.branch_name || '').toLowerCase().includes(q)
    ));
  }

  function exportCsv() {
    const rows = filteredAssets();
    const meta = [
      `الشركة: ${companyName()}`,
      'التقرير: سجل الأصول الثابتة (IAS 16)',
      `تاريخ التصدير: ${today()}`,
      `الفرع: ${branchFilter ? branchName(branchFilter) : 'كل الفروع'} · الحالة: ${statusFilter ? statusLabel(statusFilter) : 'الكل'}`,
    ];
    const head = [
      'رمز الأصل', 'اسم الأصل', 'التصنيف', 'الفرع', 'العهدة', 'الموقع',
      'تاريخ الاقتناء', 'تاريخ الجاهزية', 'طريقة الإهلاك', 'العمر (شهر)',
      'تكلفة الاقتناء', 'القيمة التخريدية', 'مجمع الإهلاك', 'صافي القيمة الدفترية', 'الحالة',
    ];
    const body = rows.map((r) => [
      r.asset_code, r.name, r.category, r.branch_name || branchName(r.branch_id), r.custodian || '', r.location || '',
      day(r.acquisition_date), day(r.ready_date), methodLabel(r.depreciation_method), Number(r.useful_life_months || 0),
      num(r.acquisition_cost), num(r.salvage_value), num(r.accumulated_depreciation), num(r.net_book_value), statusLabel(r.status),
    ]);
    downloadCsv(`fixed-assets-${today()}.csv`, meta, head, body);
  }

  function printAssetsA4() {
    const rows = filteredAssets();
    const s = summarizeAssets(rows);
    const table = h('table.qd-table', {},
      h('thead', {}, h('tr', {},
        h('th', {}, 'الرمز'),
        h('th', {}, 'اسم الأصل'),
        h('th', {}, 'التصنيف'),
        h('th', {}, 'الفرع'),
        h('th', {}, 'الاقتناء'),
        h('th', {}, 'الطريقة'),
        h('th', {}, 'التكلفة'),
        h('th', {}, 'مجمع الإهلاك'),
        h('th', {}, 'صافي الدفترية'),
        h('th', {}, 'الحالة'),
      )),
      h('tbody', {},
        ...rows.map((r) => h('tr', {},
          h('td.qd-code', { dir: 'ltr' }, r.asset_code || '—'),
          h('td', {}, r.name || '—'),
          h('td', {}, r.category || '—'),
          h('td', {}, r.branch_name || branchName(r.branch_id) || '—'),
          h('td', { dir: 'ltr' }, day(r.acquisition_date)),
          h('td', {}, methodLabel(r.depreciation_method)),
          h('td', { dir: 'ltr' }, money(r.acquisition_cost)),
          h('td', { dir: 'ltr' }, money(r.accumulated_depreciation)),
          h('td', { dir: 'ltr' }, money(r.net_book_value)),
          h('td', {}, statusLabel(r.status)),
        )),
        h('tr.qd-total-row', {},
          h('td', { colspan: '6' }, `إجمالي الأصول غير المستبعدة (${s.activeCount} نشط / ${s.count} إجمالي)`),
          h('td', { dir: 'ltr' }, money(s.totalCost)),
          h('td', { dir: 'ltr' }, money(s.totalAccum)),
          h('td', { dir: 'ltr' }, money(s.totalNbv)),
          h('td', {}, ''),
        ),
      ),
    );
    printReport({
      title: 'سجل الأصول الثابتة والإهلاك (IAS 16)',
      period: `كما في ${today()}`,
      scope: branchFilter ? `الفرع: ${branchName(branchFilter)}` : 'كل الفروع',
      table,
      wide: true,
    });
  }

  async function openAssetModal(existing = null) {
    await ensureLookups();
    const lockedFinancials = Boolean(existing && Number(existing.accumulated_depreciation || 0) > 0);
    const branches = (getState().branches || []).filter((b) => b.status !== 'inactive');
    const defBranch = existing?.branch_id || branchFilter || branches[0]?.id || '';

    openDialog((panel, close) => {
      const errSlot = h('div');
      const codeIn = h('input.qd-input', { type: 'text', value: existing?.asset_code || '', placeholder: 'مثال: FA-2027-001', dir: 'ltr', maxlength: '40', required: true });
      const nameIn = h('input.qd-input', { type: 'text', value: existing?.name || '', placeholder: 'مثال: مولّد كهربائي 50 كيلو', maxlength: '160', required: true });
      const catIn = h('input.qd-input', { type: 'text', value: existing?.category || DEFAULT_CATEGORIES[1], placeholder: 'التصنيف', maxlength: '80' });
      const branchSel = h('select.qd-input', { disabled: lockedFinancials }, ...branchOptions(defBranch));
      const ccSel = h('select.qd-input', {},
        h('option', { value: '', selected: !existing?.cost_center_id }, 'بدون مركز تكلفة'),
        ...lk.costCenters.map((cc) => h('option', { value: cc.id, selected: cc.id === existing?.cost_center_id }, `${cc.code ? `${cc.code} — ` : ''}${cc.name}`)),
      );
      const custIn = h('input.qd-input', { type: 'text', value: existing?.custodian || '', placeholder: 'اسم الموظف / العهدة', maxlength: '120' });
      const locIn = h('input.qd-input', { type: 'text', value: existing?.location || '', placeholder: 'الموقع أو الغرفة', maxlength: '160' });
      const acqDateIn = h('input.qd-input', { type: 'date', value: day(existing?.acquisition_date) || today(), disabled: lockedFinancials, required: true });
      const readyDateIn = h('input.qd-input', { type: 'date', value: day(existing?.ready_date) || day(existing?.acquisition_date) || today(), disabled: lockedFinancials });
      const costIn = h('input.qd-input', { type: 'text', value: existing ? String(existing.acquisition_cost) : '', placeholder: '0.000', dir: 'ltr', disabled: lockedFinancials, required: true });
      const salvageIn = h('input.qd-input', { type: 'text', value: existing ? String(existing.salvage_value ?? 0) : '0', placeholder: '0.000', dir: 'ltr' });
      const lifeIn = h('input.qd-input', { type: 'number', min: '1', max: '1200', step: '1', value: String(existing?.useful_life_months || 60), dir: 'ltr', required: true });
      const methodSel = h('select.qd-input', {},
        h('option', { value: 'straight_line', selected: (existing?.depreciation_method || 'straight_line') === 'straight_line' }, 'القسط الثابت (Straight-Line)'),
        h('option', { value: 'declining_balance', selected: existing?.depreciation_method === 'declining_balance' }, 'القسط المتناقص (Declining Balance)'),
      );
      const rateIn = h('input.qd-input', { type: 'text', value: existing?.declining_rate_pct != null ? String(existing.declining_rate_pct) : '', placeholder: 'مثال: 20 (اختياري للقسط المتناقص)', dir: 'ltr' });
      const assetAccSel = h('select.qd-input', { disabled: lockedFinancials, required: true }, ...accountSelectOptions(lk.accounts, existing?.asset_account_id, ['asset'], 'اختر حساب الأصل الثابت'));
      const accumAccSel = h('select.qd-input', { disabled: lockedFinancials, required: true }, ...accountSelectOptions(lk.accounts, existing?.accum_depr_account_id, ['asset'], 'اختر حساب مجمع الإهلاك'));
      const expAccSel = h('select.qd-input', { disabled: lockedFinancials, required: true }, ...accountSelectOptions(lk.accounts, existing?.depr_expense_account_id, ['expense'], 'اختر حساب مصروف الإهلاك'));
      const notesIn = h('input.qd-input', { type: 'text', value: existing?.notes || '', placeholder: 'ملاحظات إضافية (اختياري)', maxlength: '500' });

      const syncMethod = () => {
        const isDecl = methodSel.value === 'declining_balance';
        rateIn.disabled = !isDecl;
        if (!isDecl) rateIn.value = '';
      };
      methodSel.addEventListener('change', syncMethod);
      syncMethod();

      let busy = false;
      const saveBtn = h('button.qd-btn-primary', { type: 'submit' }, existing ? 'حفظ التعديلات' : 'حفظ الأصل الثابت');

      const form = h('form.qd-form', {
        on: {
          submit: async (ev) => {
            ev.preventDefault();
            if (busy) return;
            mount(errSlot, []);
            const cost = amountNumber(costIn.value);
            const salvage = countNumber(salvageIn.value);
            const life = Number.parseInt(lifeIn.value, 10);
            if (!codeIn.value.trim() || !nameIn.value.trim()) {
              mount(errSlot, errorBox('يرجى إدخال رمز الأصل واسمه.'));
              return;
            }
            if (!branchSel.value || !assetAccSel.value || !accumAccSel.value || !expAccSel.value) {
              mount(errSlot, errorBox('يرجى اختيار الفرع والحسابات المحاسبية الثلاثة للأصل.'));
              return;
            }
            if (cost === null || cost <= 0) {
              mount(errSlot, errorBox('يرجى إدخال تكلفة اقتناء صالحة أكبر من صفر.'));
              return;
            }
            if (salvage === null || salvage < 0 || salvage >= cost) {
              mount(errSlot, errorBox('القيمة التخريدية يجب أن تكون صفراً أو أكبر وأقل من تكلفة الاقتناء.'));
              return;
            }
            if (!Number.isInteger(life) || life < 1 || life > 1200) {
              mount(errSlot, errorBox('العمر الإنتاجي يجب أن يكون بين 1 و 1200 شهراً.'));
              return;
            }
            let declRate = null;
            if (methodSel.value === 'declining_balance' && rateIn.value.trim() !== '') {
              declRate = amountNumber(rateIn.value);
              if (declRate === null || declRate <= 0 || declRate > 100) {
                mount(errSlot, errorBox('نسبة القسط المتناقص السنوية يجب أن تكون بين 0.001 و 100.'));
                return;
              }
            }

            const payload = {
              ...(existing?.id ? { id: existing.id } : {}),
              asset_code: codeIn.value.trim(),
              name: nameIn.value.trim(),
              category: catIn.value.trim() || 'معدات',
              branch: branchSel.value,
              cost_center: ccSel.value || null,
              custodian: custIn.value.trim() || null,
              location: locIn.value.trim() || null,
              acquisition_date: acqDateIn.value,
              ready_date: readyDateIn.value || acqDateIn.value,
              acquisition_cost: cost,
              salvage_value: salvage,
              useful_life_months: life,
              depreciation_method: methodSel.value,
              declining_rate_pct: declRate,
              asset_account: assetAccSel.value,
              accum_depr_account: accumAccSel.value,
              depr_expense_account: expAccSel.value,
              notes: notesIn.value.trim() || null,
            };

            busy = true;
            saveBtn.disabled = true;
            try {
              const res = await command(`${base()}/commands/assets.save`, payload);
              if (!res?.ok) {
                mount(errSlot, errorBox(res?.unknown
                  ? 'تعذر التأكد من وصول العملية للخادم بسبب انقطاع الاتصال. يرجى تحديث السجل للتحقق قبل إعادة المحاولة.'
                  : (accountingError(res?.error) || res?.error?.message || 'تعذر حفظ الأصل الثابت.')));
                return;
              }
              toast(existing ? 'تم تحديث بيانات الأصل الثابت بنجاح.' : 'تم تسجيل الأصل الثابت بنجاح.', { kind: 'success' });
              close();
              await refresh();
            } catch (err) {
              mount(errSlot, errorBox(accountingError(err) || err?.message || 'تعذر حفظ الأصل الثابت.'));
            } finally {
              busy = false;
              saveBtn.disabled = false;
            }
          },
        },
      },
        errSlot,
        lockedFinancials
          ? h('div.qd-note', {}, 'بدأ إهلاك هذا الأصل سابقاً؛ تُطبَّق تعديلات العمر الإنتاجي والقيمة التخريدية وطريقة الإهلاك بأثر مستقبلي فقط وفق معيار IAS 16 (التكلفة والتواريخ والحسابات مقفلة).')
          : null,
        h('div.qd-grid-2', {},
          field('رمز الأصل *', codeIn),
          field('اسم الأصل *', nameIn),
          field('التصنيف', catIn),
          field('الفرع *', branchSel),
          field('مركز التكلفة', ccSel),
          field('العهدة / المسؤول', custIn),
          field('الموقع', locIn),
          field('تاريخ الاقتناء *', acqDateIn),
          field('تاريخ الجاهزية للاستخدام (IAS 16)', readyDateIn),
          field('تكلفة الاقتناء (د.ل) *', costIn),
          field('القيمة التخريدية (د.ل)', salvageIn),
          field('العمر الإنتاجي (بالأشهر) *', lifeIn),
          field('طريقة الإهلاك', methodSel),
          field('نسبة المتناقص السنوية %', rateIn),
          field('حساب الأصل الثابت *', assetAccSel),
          field('حساب مجمع الإهلاك *', accumAccSel),
          field('حساب مصروف الإهلاك *', expAccSel),
          field('ملاحظات', notesIn),
        ),
        h('div.qd-modal-actions', {},
          saveBtn,
          h('button.qd-btn-secondary', { type: 'button', on: { click: close } }, 'إلغاء'),
        ),
      );

      mount(panel, [
        h('h2', {}, existing ? `تعديل الأصل: ${existing.asset_code}` : 'إضافة أصل ثابت جديد'),
        form,
      ]);
    });
  }

  function openRunModal() {
    const defYm = today().slice(0, 7);
    openDialog((panel, close) => {
      const errSlot = h('div');
      const ymIn = h('input.qd-input', { type: 'month', value: defYm, dir: 'ltr', required: true });
      const brSel = h('select.qd-input', {},
        h('option', { value: '', selected: !branchFilter }, 'كل الفروع المصرح بها'),
        ...branchOptions(branchFilter),
      );
      const dateIn = h('input.qd-input', { type: 'date', value: '' });
      const reasonIn = h('input.qd-input', { type: 'text', value: `تشغيل الإهلاك الشهري للأصول الثابتة ${defYm}`, maxlength: '300' });

      ymIn.addEventListener('change', () => {
        if (ymIn.value) reasonIn.value = `تشغيل الإهلاك الشهري للأصول الثابتة ${ymIn.value}`;
      });

      let busy = false;
      const runBtn = h('button.qd-btn-primary', { type: 'submit' }, 'ترحيل قيد الإهلاك الشهري');

      const form = h('form.qd-form', {
        on: {
          submit: async (ev) => {
            ev.preventDefault();
            if (busy) return;
            mount(errSlot, []);
            const ym = String(ymIn.value || '').trim();
            if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(ym)) {
              mount(errSlot, errorBox('يرجى اختيار شهر صالح بصيغة YYYY-MM.'));
              return;
            }
            const payload = {
              period_ym: ym,
              ...(brSel.value ? { branch: brSel.value } : {}),
              ...(dateIn.value ? { date: dateIn.value } : {}),
              ...(reasonIn.value.trim().length >= 3 ? { reason: reasonIn.value.trim() } : {}),
            };
            busy = true;
            runBtn.disabled = true;
            try {
              const res = await command(`${base()}/commands/assets.run_depreciation`, payload);
              if (!res?.ok) {
                mount(errSlot, errorBox(res?.unknown
                  ? 'تعذر التأكد من وصول تشغيل الإهلاك للخادم بسبب انقطاع الاتصال. يرجى مراجعة سجل التشغيلات قبل إعادة المحاولة.'
                  : (accountingError(res?.error) || res?.error?.message || 'تعذر تشغيل الإهلاك الشهري.')));
                return;
              }
              const out = res.result?.result ?? res.result ?? {};
              const cnt = Number(out.assetsCount || 0);
              const tot = Number(out.totalAmount || 0);
              toast(cnt > 0
                ? `تم ترحيل إهلاك ${cnt} أصل بإجمالي ${money(tot)} للفترة ${ym}.`
                : `لا توجد أصول مستحقة للإهلاك في الفترة ${ym}.`, { kind: cnt > 0 ? 'success' : 'info' });
              close();
              tab = 'runs';
              await refresh();
            } catch (err) {
              mount(errSlot, errorBox(accountingError(err) || err?.message || 'تعذر تشغيل الإهلاك الشهري.'));
            } finally {
              busy = false;
              runBtn.disabled = false;
            }
          },
        },
      },
        errSlot,
        h('div.qd-note', {}, 'يتم احتساب الإهلاك الشهري لكل أصل نشط وجاهز للاستخدام مع منع ازدواجية الإهلاك في نفس الشهر تلقائياً وترحيل قيد محاسبي متوازن لكل فرع.'),
        h('div.qd-grid-2', {},
          field('فترة الإهلاك (الشهر) *', ymIn),
          field('الفرع (اختياري)', brSel),
          field('تاريخ القيد (اختياري — افتراضياً نهاية الشهر)', dateIn),
          field('البيان / السبب', reasonIn),
        ),
        h('div.qd-modal-actions', {},
          runBtn,
          h('button.qd-btn-secondary', { type: 'button', on: { click: close } }, 'إلغاء'),
        ),
      );

      mount(panel, [
        h('h2', {}, 'تشغيل الإهلاك الشهري للأصول الثابتة (IAS 16)'),
        form,
      ]);
    });
  }

  async function openDisposeModal(asset) {
    await ensureLookups();
    const nbv = Number(asset.net_book_value ?? (Number(asset.acquisition_cost || 0) - Number(asset.accumulated_depreciation || 0)));

    openDialog((panel, close) => {
      const errSlot = h('div');
      const dateIn = h('input.qd-input', { type: 'date', value: today(), required: true });
      const proceedsIn = h('input.qd-input', { type: 'text', value: '0', dir: 'ltr', placeholder: '0.000 للتخريد أو مبلغ البيع' });
      const trSel = h('select.qd-input', {}, ...treasuryOptions(lk.treasuries, '', { branch: asset.branch_id, placeholder: 'اختر الخزينة المستلمة (عند البيع)' }));
      const glSel = h('select.qd-input', {}, ...accountSelectOptions(lk.accounts, '', ['income', 'expense'], 'اختر حساب أرباح / خسائر استبعاد الأصول'));
      const reasonIn = h('input.qd-input', { type: 'text', value: `استبعاد الأصل ${asset.asset_code}`, maxlength: '300' });
      const previewEl = h('div.qd-note', {});

      const updatePreview = () => {
        const proc = countNumber(proceedsIn.value) ?? 0;
        const diff = Math.round((proc - nbv) * 1000) / 1000;
        trSel.disabled = proc <= 0;
        if (proc <= 0) trSel.value = '';
        const lbl = diff > 0
          ? `ربح استبعاد متوقع: ${money(diff)}`
          : diff < 0
            ? `خسارة استبعاد متوقعة: ${money(Math.abs(diff))}`
            : 'بدون ربح أو خسارة (متحصلات البيع تساوي صافي القيمة الدفترية)';
        previewEl.textContent = `صافي القيمة الدفترية الحالية: ${money(nbv)} · ${lbl}`;
      };
      proceedsIn.addEventListener('input', updatePreview);
      updatePreview();

      let busy = false;
      const dispBtn = h('button.qd-btn-danger', { type: 'submit' }, 'تأكيد الاستبعاد وترحيل القيد');

      const form = h('form.qd-form', {
        on: {
          submit: async (ev) => {
            ev.preventDefault();
            if (busy) return;
            mount(errSlot, []);
            const proc = countNumber(proceedsIn.value);
            if (proc === null || proc < 0) {
              mount(errSlot, errorBox('يرجى إدخال قيمة متحصلات صالحة (صفر للتخريد أو مبلغ موجب للبيع).'));
              return;
            }
            if (proc > 0 && !trSel.value) {
              mount(errSlot, errorBox('يرجى اختيار الخزينة المستلمة لمتحصلات البيع.'));
              return;
            }
            const diff = Math.round((proc - nbv) * 1000) / 1000;
            if (diff !== 0 && !glSel.value) {
              mount(errSlot, errorBox('يرجى اختيار حساب أرباح أو خسائر استبعاد الأصول.'));
              return;
            }

            const payload = {
              asset: asset.id,
              date: dateIn.value,
              proceeds: proc,
              ...(proc > 0 && trSel.value ? { treasury: trSel.value } : {}),
              ...(diff !== 0 && glSel.value ? { gain_loss_account: glSel.value } : {}),
              ...(reasonIn.value.trim().length >= 3 ? { reason: reasonIn.value.trim() } : {}),
            };
            busy = true;
            dispBtn.disabled = true;
            try {
              const res = await command(`${base()}/commands/assets.dispose`, payload);
              if (!res?.ok) {
                mount(errSlot, errorBox(res?.unknown
                  ? 'تعذر التأكد من وصول عملية الاستبعاد للخادم بسبب انقطاع الاتصال. يرجى تحديث السجل للتحقق قبل إعادة المحاولة.'
                  : (accountingError(res?.error) || res?.error?.message || 'تعذر استبعاد الأصل الثابت.')));
                return;
              }
              toast(`تم استبعاد الأصل ${asset.asset_code} وترحيل القيد المحاسبي بنجاح.`, { kind: 'success' });
              close();
              await refresh();
            } catch (err) {
              mount(errSlot, errorBox(accountingError(err) || err?.message || 'تعذر استبعاد الأصل الثابت.'));
            } finally {
              busy = false;
              dispBtn.disabled = false;
            }
          },
        },
      },
        errSlot,
        h('div.qd-grid-2', {},
          info('الأصل', `${asset.asset_code} — ${asset.name}`),
          info('تكلفة الاقتناء / المجمع', `${money(asset.acquisition_cost)} / ${money(asset.accumulated_depreciation)}`),
        ),
        previewEl,
        h('div.qd-grid-2', {},
          field('تاريخ الاستبعاد *', dateIn),
          field('متحصلات البيع (0 للتخريد)', proceedsIn),
          field('الخزينة المستلمة', trSel),
          field('حساب أرباح / خسائر الاستبعاد', glSel),
          field('السبب / البيان', reasonIn),
        ),
        h('div.qd-modal-actions', {},
          dispBtn,
          h('button.qd-btn-secondary', { type: 'button', on: { click: close } }, 'إلغاء'),
        ),
      );

      mount(panel, [
        h('h2', {}, `استبعاد أصل ثابت: ${asset.asset_code}`),
        form,
      ]);
    });
  }

  async function openDetailModal(assetId) {
    openDialog(async (panel, close) => {
      mount(panel, [h('h2', {}, 'بطاقة الأصل الثابت'), skeleton(4)]);
      try {
        const res = await get(`${base()}/fixed-assets/${encodeURIComponent(assetId)}`);
        const raw = res?.body ?? res;
        const a = raw?.asset || raw?.item?.asset || raw;
        if (!a || !a.id) {
          mount(panel, [
            h('h2', {}, 'بطاقة الأصل الثابت'),
            errorBox('لم يتم العثور على بيانات الأصل المطلوب.'),
            h('div.qd-modal-actions', {}, h('button.qd-btn-secondary', { type: 'button', on: { click: close } }, 'إغلاق')),
          ]);
          return;
        }
        const hist = Array.isArray(a.depreciationHistory) ? a.depreciationHistory : [];
        const dispLink = a.disposalEntryId ? journalEntryLink(a.disposalEntryId, 'فتح قيد الاستبعاد', 'qd-btn-secondary') : null;

        mount(panel, [
          h('h2', {}, `${a.assetCode || ''} — ${a.name || ''}`),
          h('div.qd-grid-2', {},
            info('التصنيف', a.category || '—'),
            info('الفرع', a.branchName || branchName(a.branchId) || '—'),
            info('الحالة', statusChip(a.status)),
            info('طريقة الإهلاك', `${methodLabel(a.depreciationMethod)}${a.decliningRatePct ? ` (${a.decliningRatePct}%)` : ''}`),
            info('تاريخ الاقتناء / الجاهزية', `${day(a.acquisitionDate)} / ${day(a.readyDate)}`),
            info('العمر الإنتاجي', `${a.usefulLifeMonths || 0} شهراً`),
            info('تكلفة الاقتناء', h('span', { dir: 'ltr' }, money(a.acquisitionCost))),
            info('القيمة التخريدية', h('span', { dir: 'ltr' }, money(a.salvageValue))),
            info('مجمع الإهلاك', h('span', { dir: 'ltr' }, money(a.accumulatedDepreciation))),
            info('صافي القيمة الدفترية (NBV)', h('span', { dir: 'ltr' }, money(a.netBookValue))),
            info('العهدة / الموقع', `${a.custodian || '—'} · ${a.location || '—'}`),
            a.status === 'disposed'
              ? info('الاستبعاد (المتحصلات / الربح أو الخسارة)', `${day(a.disposedAt)} · ${money(a.disposalProceeds)} / ${money(a.disposalGainLoss)}`)
              : null,
          ),
          a.notes ? h('div.qd-note', {}, a.notes) : null,
          h('h3', {}, `سجل الإهلاك الشهري (${hist.length})`),
          hist.length
            ? h('div.qd-table-wrap', {},
              h('table.qd-table', {},
                h('thead', {}, h('tr', {},
                  h('th', {}, 'الفترة'),
                  h('th', {}, 'الإهلاك الشهري'),
                  h('th', {}, 'المجمع قبل'),
                  h('th', {}, 'المجمع بعد'),
                  h('th', {}, 'صافي الدفترية'),
                  h('th', {}, 'القيد'),
                )),
                h('tbody', {}, ...hist.map((row) => h('tr', {},
                  h('td.qd-code', { dir: 'ltr' }, row.periodYm || '—'),
                  h('td', { dir: 'ltr' }, money(row.amount)),
                  h('td', { dir: 'ltr' }, money(row.accumBefore)),
                  h('td', { dir: 'ltr' }, money(row.accumAfter)),
                  h('td', { dir: 'ltr' }, money(row.nbvAfter)),
                  h('td', {}, journalEntryLink(row.entryId, 'فتح القيد', 'qd-link-btn') || '—'),
                ))),
              ))
            : h('div.qd-empty', {}, 'لم يُرحَّل إهلاك لهذا الأصل بعد.'),
          h('div.qd-modal-actions', {},
            dispLink,
            h('button.qd-btn-secondary', { type: 'button', on: { click: close } }, 'إغلاق'),
          ),
        ]);
      } catch (err) {
        mount(panel, [
          h('h2', {}, 'بطاقة الأصل الثابت'),
          errorBox(err?.message || 'تعذر تحميل تفاصيل الأصل.'),
          h('div.qd-modal-actions', {}, h('button.qd-btn-secondary', { type: 'button', on: { click: close } }, 'إغلاق')),
        ]);
      }
    });
  }

  function renderRegister() {
    const visible = filteredAssets();
    const s = summarizeAssets(visible);

    const brSelect = h('select.qd-input', {
      on: {
        change: (e) => {
          branchFilter = e.target.value;
          refresh();
        },
      },
    },
      h('option', { value: '', selected: !branchFilter }, 'كل الفروع'),
      ...branchOptions(branchFilter),
    );

    const searchIn = h('input.qd-input', {
      type: 'search',
      value: searchText,
      placeholder: 'بحث برمز الأصل أو الاسم أو التصنيف أو العهدة...',
      on: {
        input: (e) => {
          searchText = e.target.value;
          render();
        },
      },
    });

    return [
      h('div.qd-kpi-strip', {},
        h('div.qd-kpi-box', {}, h('small', {}, 'الأصول النشطة / الإجمالي'), h('strong', { dir: 'ltr' }, `${s.activeCount} / ${s.count}`)),
        h('div.qd-kpi-box', {}, h('small', {}, 'إجمالي تكلفة الاقتناء'), h('strong', { dir: 'ltr' }, money(s.totalCost))),
        h('div.qd-kpi-box', {}, h('small', {}, 'إجمالي مجمع الإهلاك'), h('strong', { dir: 'ltr' }, money(s.totalAccum))),
        h('div.qd-kpi-box', {}, h('small', {}, 'صافي القيمة الدفترية (NBV)'), h('strong', { dir: 'ltr' }, money(s.totalNbv))),
      ),
      h('div.qd-card.qd-rep-bar', {},
        filterChips([
          ['', 'الكل'],
          ['active', 'نشط'],
          ['fully_depreciated', 'مُهلك بالكامل'],
          ['disposed', 'مُستبعد'],
        ], statusFilter, (k) => {
          statusFilter = k;
          refresh();
        }),
        field('الفرع', brSelect),
        field('بحث', searchIn),
      ),
      visible.length
        ? h('div.qd-card.qd-table-wrap', {},
          h('table.qd-table', {},
            h('thead', {}, h('tr', {},
              h('th', {}, 'الرمز'),
              h('th', {}, 'اسم الأصل'),
              h('th', {}, 'التصنيف'),
              h('th', {}, 'الفرع'),
              h('th', {}, 'التكلفة'),
              h('th', {}, 'مجمع الإهلاك'),
              h('th', {}, 'صافي الدفترية'),
              h('th', {}, 'الطريقة'),
              h('th', {}, 'الحالة'),
              h('th', {}, 'الإجراءات'),
            )),
            h('tbody', {}, ...visible.map((r) => h('tr', {},
              h('td.qd-code', { dir: 'ltr' }, r.asset_code || '—'),
              h('td', {}, h('button.qd-link-btn', { type: 'button', on: { click: () => openDetailModal(r.id) } }, r.name || '—')),
              h('td', {}, r.category || '—'),
              h('td', {}, r.branch_name || branchName(r.branch_id) || '—'),
              h('td', { dir: 'ltr' }, money(r.acquisition_cost)),
              h('td', { dir: 'ltr' }, money(r.accumulated_depreciation)),
              h('td', { dir: 'ltr' }, h('strong', {}, money(r.net_book_value))),
              h('td', {}, methodLabel(r.depreciation_method)),
              h('td', {}, statusChip(r.status)),
              h('td.qd-actions-cell', {},
                h('button.qd-link-btn', { type: 'button', on: { click: () => openDetailModal(r.id) } }, 'تفاصيل'),
                canManage && r.status !== 'disposed'
                  ? h('button.qd-link-btn', { type: 'button', on: { click: () => openAssetModal(r) } }, 'تعديل')
                  : null,
                canPost && r.status !== 'disposed'
                  ? h('button.qd-link-btn', { type: 'button', on: { click: () => openDisposeModal(r) } }, 'استبعاد')
                  : null,
                r.disposal_entry_id ? journalEntryLink(r.disposal_entry_id, 'قيد الاستبعاد', 'qd-link-btn') : null,
              ),
            ))),
          ))
        : h('div.qd-empty', {}, 'لا توجد أصول ثابتة مطابقة لخيارات التصفية الحالية.'),
    ];
  }

  function renderRuns() {
    const periodIn = h('input.qd-input', {
      type: 'month',
      value: periodFilter,
      dir: 'ltr',
      on: {
        change: (e) => {
          periodFilter = e.target.value;
          refresh();
        },
      },
    });

    return [
      h('div.qd-card.qd-rep-bar', {},
        field('تصفية بالفترة', periodIn),
        periodFilter
          ? h('div.qd-inv-field', {}, h('span', {}, 'إجراء'), h('button.qd-btn-secondary', {
            type: 'button',
            on: { click: () => { periodFilter = ''; refresh(); } },
          }, 'عرض كل الفترات'))
          : null,
      ),
      runs.length
        ? h('div.qd-card.qd-table-wrap', {},
          h('table.qd-table', {},
            h('thead', {}, h('tr', {},
              h('th', {}, 'الفترة'),
              h('th', {}, 'تاريخ التشغيل'),
              h('th', {}, 'الفرع'),
              h('th', {}, 'عدد الأصول'),
              h('th', {}, 'إجمالي الإهلاك'),
              h('th', {}, 'القيد المحاسبي'),
            )),
            h('tbody', {}, ...runs.map((r) => h('tr', {},
              h('td.qd-code', { dir: 'ltr' }, r.period_ym || '—'),
              h('td', { dir: 'ltr' }, day(r.run_date)),
              h('td', {}, r.branch_name || branchName(r.branch_id) || '—'),
              h('td', { dir: 'ltr' }, String(r.assets_count ?? 0)),
              h('td', { dir: 'ltr' }, h('strong', {}, money(r.total_amount))),
              h('td', {}, journalEntryLink(r.entry_id, 'عرض القيد المحاسبي', 'qd-link-btn') || '—'),
            ))),
          ))
        : h('div.qd-empty', {}, 'لم يتم تشغيل الإهلاك الشهري بعد.'),
    ];
  }

  function render() {
    const header = h('div.qd-inv-head', {},
      h('div', {},
        h('h1', {}, 'الأصول الثابتة والإهلاك الشهري'),
        h('p.qd-muted', {}, 'سجل الأصول الثابتة، تشغيل الإهلاك الشهري الآلي، والاستبعاد وفق معيار المحاسبة الدولي IAS 16.'),
      ),
      canManage ? h('button.qd-btn-primary', { type: 'button', on: { click: () => openAssetModal(null) } }, '+ إضافة أصل ثابت') : null,
      canPost ? h('button.qd-btn-secondary', { type: 'button', on: { click: () => openRunModal() } }, 'تشغيل الإهلاك الشهري') : null,
      tab === 'register' ? h('button.qd-btn-secondary', { type: 'button', on: { click: exportCsv } }, 'تصدير CSV') : null,
      tab === 'register' ? h('button.qd-btn-secondary', { type: 'button', on: { click: printAssetsA4 } }, 'طباعة A4') : null,
    );

    const tabsBar = filterChips([
      ['register', 'سجل الأصول الثابتة'],
      ['runs', 'سجل تشغيلات الإهلاك'],
    ], tab, (k) => { tab = k; refresh(); });

    mount(page, [header, tabsBar, ...(tab === 'register' ? renderRegister() : renderRuns())]);
  }

  async function refresh() {
    mount(page, [h('div.qd-inv-head', {}, h('h1', {}, 'الأصول الثابتة والإهلاك الشهري')), skeleton(5)]);
    try {
      if (tab === 'register') await loadAssets();
      else await loadRuns();
      render();
    } catch (err) {
      mount(page, [
        h('div.qd-inv-head', {}, h('h1', {}, 'الأصول الثابتة والإهلاك الشهري')),
        errorBox(err?.message || 'تعذر تحميل بيانات الأصول الثابتة.'),
      ]);
    }
  }

  refresh().then(() => {
    const openId = qInit.get('open');
    if (openId) openDetailModal(openId);
  });
});
