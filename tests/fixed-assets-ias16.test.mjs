// اختبارات الدفعة 18: الأصول الثابتة والإهلاك الشهري وفق معيار IAS 16 (0164_fixed_assets_ias16.sql + registries)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { COMMANDS } from '../server/v2/commands/registry.js';
import { COMPANY_READS, readArgs, readSql } from '../server/v2/authz/registry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQL_PATH = path.join(ROOT, 'database/v2/migrations/0164_fixed_assets_ias16.sql');

const SAMPLE_UUID_1 = '0195c1e0-1234-7000-8000-000000000001';
const SAMPLE_UUID_2 = '0195c1e0-1234-7000-8000-000000000002';
const SAMPLE_UUID_3 = '0195c1e0-1234-7000-8000-000000000003';
const SAMPLE_UUID_4 = '0195c1e0-1234-7000-8000-000000000004';

function round3(n) {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

/** محاكاة معادلة الإهلاك الشهرية في 0164 وفق IAS 16 للتحقق الحسابي من القسط الثابت والمتناقص وسقف القيمة التخريدية */
function computeMonthlyDepreciation({ cost, salvage, lifeMonths, method, decliningRatePct, accumBefore }) {
  const deprBase = round3(cost - salvage);
  const remaining = round3(deprBase - accumBefore);
  if (remaining <= 0) return { amount: 0, accumAfter: accumBefore, nbvAfter: round3(cost - accumBefore), fullyDepreciated: true };
  let raw;
  if (method === 'straight_line') {
    raw = round3(deprBase / lifeMonths);
  } else {
    const nbv = round3(cost - accumBefore);
    const annualRate = decliningRatePct != null ? decliningRatePct : (200 / (lifeMonths / 12));
    raw = round3(nbv * (annualRate / 100) / 12);
  }
  const amount = Math.min(raw, remaining);
  const accumAfter = round3(accumBefore + amount);
  const nbvAfter = round3(cost - accumAfter);
  return {
    amount,
    accumAfter,
    nbvAfter,
    fullyDepreciated: accumAfter >= deprBase,
  };
}

/** محاكاة قيد الاستبعاد في 0164 وفق IAS 16 للتحقق من توازن المدين والدائن */
function computeDisposalEntry({ cost, accumDepr, proceeds }) {
  const nbv = round3(cost - accumDepr);
  const gainLoss = round3(proceeds - nbv);
  let dr = 0;
  let cr = 0;
  if (proceeds > 0) dr = round3(dr + proceeds);
  if (accumDepr > 0) dr = round3(dr + accumDepr);
  cr = round3(cr + cost);
  if (gainLoss > 0) cr = round3(cr + gainLoss);
  else if (gainLoss < 0) dr = round3(dr + Math.abs(gainLoss));
  return { nbv, gainLoss, totalDebit: dr, totalCredit: cr };
}

test('SQL 0164 contract: SET LOCAL ROLE qayd_owner, FORCE RLS, IAS 16 checks, idempotency, and grants', () => {
  const sql = fs.readFileSync(SQL_PATH, 'utf8');

  assert.ok(sql.includes('SET LOCAL ROLE qayd_owner;'), 'Migration must begin with SET LOCAL ROLE qayd_owner;');
  for (const tbl of ['app.fixed_assets', 'app.depreciation_runs', 'app.depreciation_lines']) {
    assert.ok(sql.includes(`CREATE TABLE ${tbl}`), `Must define ${tbl}`);
    assert.ok(sql.includes(`ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY;`), `Must enable RLS on ${tbl}`);
    assert.ok(sql.includes(`ALTER TABLE ${tbl} FORCE ROW LEVEL SECURITY;`), `Must force RLS on ${tbl}`);
  }

  // قيود IAS 16 الجوهرية ومنع ازدواجية الإهلاك
  assert.ok(sql.includes('CHECK (ready_date >= acquisition_date)'), 'IAS 16 §55: ready_date >= acquisition_date');
  assert.ok(sql.includes('CHECK (salvage_value >= 0 AND salvage_value < acquisition_cost)'), 'Salvage value must be < acquisition cost');
  assert.ok(sql.includes('CHECK (accumulated_depreciation >= 0)') && sql.includes('CHECK (accumulated_depreciation <= acquisition_cost - salvage_value)'), 'Accumulated depreciation cannot exceed depreciable amount');
  assert.ok(sql.includes('UNIQUE (company_id, asset_id, period_ym)'), 'Must prevent double depreciation of an asset in the same month');

  // ترحيل القيود عبر آلية الأستاذ المعتمدة مع فحص التوازن
  assert.ok(sql.includes('app_private.lock_period_shared(c)'), 'Journal helper must lock fiscal period');
  assert.ok(sql.includes("app_private.check_posting_date(c, p_date, 'manual', ARRAY[p_branch])"), 'Journal helper must validate posting date');
  assert.ok(sql.includes('app_private.next_document_no(p_branch, \'journal\''), 'Journal helper must issue sequential journal number');
  assert.ok(sql.includes('app_private.apply_subledgers(c, v_entry, v_cur, false, v_has_tr)'), 'Journal helper must update treasury subledger on disposal');

  // صلاحيات تنفيذ دوال القراءة لـ qayd_app
  assert.ok(sql.includes('GRANT EXECUTE ON FUNCTION app.list_fixed_assets(text, uuid, uuid) TO qayd_app;'));
  assert.ok(sql.includes('GRANT EXECUTE ON FUNCTION app.read_fixed_asset(uuid) TO qayd_app;'));
  assert.ok(sql.includes('GRANT EXECUTE ON FUNCTION app.list_depreciation_runs(text, uuid) TO qayd_app;'));
});

test('SQL 0164 command_types exact payload_keys parity with server/v2/commands/registry.js', () => {
  const sql = fs.readFileSync(SQL_PATH, 'utf8');

  const expected = {
    'assets.save': [
      'id', 'asset_code', 'name', 'category', 'branch', 'cost_center', 'custodian', 'location',
      'acquisition_date', 'ready_date', 'acquisition_cost', 'salvage_value', 'useful_life_months',
      'depreciation_method', 'declining_rate_pct', 'asset_account', 'accum_depr_account',
      'depr_expense_account', 'notes',
    ],
    'assets.run_depreciation': ['period_ym', 'branch', 'date', 'reason'],
    'assets.dispose': ['asset', 'date', 'proceeds', 'treasury', 'gain_loss_account', 'reason'],
  };

  for (const [type, keys] of Object.entries(expected)) {
    const cmd = COMMANDS[type];
    assert.ok(cmd, `${type} must be registered in COMMANDS`);
    assert.equal(cmd.scope, 'company');
    assert.equal(cmd.version, 1);
    assert.equal(cmd.needsVersion, false);
    assert.deepEqual([...cmd.payload.keys].sort(), [...keys].sort(), `${type} payload keys must match SQL exactly`);
    assert.ok(sql.includes(`'{${keys.join(',')}}'`), `SQL 0164 must declare exact payload_keys array for ${type}`);
  }
});

test('Command payload schema validation: assets.save, assets.run_depreciation, assets.dispose', () => {
  // 1) assets.save valid payload
  const saved = COMMANDS['assets.save'].payload({
    asset_code: 'FA-2027-001',
    name: 'مولّد كهربائي 50 كيلو',
    category: 'معدات',
    branch: SAMPLE_UUID_1,
    acquisition_date: '2027-01-01',
    ready_date: '2027-01-01',
    acquisition_cost: 25000,
    salvage_value: 1000,
    useful_life_months: 60,
    depreciation_method: 'straight_line',
    asset_account: SAMPLE_UUID_2,
    accum_depr_account: SAMPLE_UUID_3,
    depr_expense_account: SAMPLE_UUID_4,
    notes: 'مولّد الفرع الرئيسي',
  }, 'payload');
  assert.equal(saved.asset_code, 'FA-2027-001');
  assert.equal(saved.acquisition_cost, 25000);
  assert.equal(saved.useful_life_months, 60);

  // Reject invalid cost (0), invalid method, invalid declining rate (0 or 150)
  assert.throws(() => COMMANDS['assets.save'].payload({
    asset_code: 'FA-1', name: 'X', branch: SAMPLE_UUID_1, acquisition_date: '2027-01-01',
    acquisition_cost: 0, useful_life_months: 12,
    asset_account: SAMPLE_UUID_2, accum_depr_account: SAMPLE_UUID_3, depr_expense_account: SAMPLE_UUID_4,
  }, 'payload'));
  assert.throws(() => COMMANDS['assets.save'].payload({
    asset_code: 'FA-1', name: 'X', branch: SAMPLE_UUID_1, acquisition_date: '2027-01-01',
    acquisition_cost: 1000, useful_life_months: 12, depreciation_method: 'units_of_production',
    asset_account: SAMPLE_UUID_2, accum_depr_account: SAMPLE_UUID_3, depr_expense_account: SAMPLE_UUID_4,
  }, 'payload'));
  assert.throws(() => COMMANDS['assets.save'].payload({
    asset_code: 'FA-1', name: 'X', branch: SAMPLE_UUID_1, acquisition_date: '2027-01-01',
    acquisition_cost: 1000, useful_life_months: 12, depreciation_method: 'declining_balance', declining_rate_pct: 0,
    asset_account: SAMPLE_UUID_2, accum_depr_account: SAMPLE_UUID_3, depr_expense_account: SAMPLE_UUID_4,
  }, 'payload'));

  // 2) assets.run_depreciation
  const runValid = COMMANDS['assets.run_depreciation'].payload({
    period_ym: '2027-01',
    branch: SAMPLE_UUID_1,
    date: '2027-01-31',
    reason: 'إهلاك يناير 2027',
  }, 'payload');
  assert.equal(runValid.period_ym, '2027-01');
  assert.throws(() => COMMANDS['assets.run_depreciation'].payload({ period_ym: '2027-13' }, 'payload'));
  assert.throws(() => COMMANDS['assets.run_depreciation'].payload({ period_ym: '2027/01' }, 'payload'));

  // 3) assets.dispose
  const dispValid = COMMANDS['assets.dispose'].payload({
    asset: SAMPLE_UUID_1,
    date: '2027-06-30',
    proceeds: 15000,
    treasury: SAMPLE_UUID_2,
    gain_loss_account: SAMPLE_UUID_3,
    reason: 'بيع الأصل نقداً',
  }, 'payload');
  assert.equal(dispValid.proceeds, 15000);
  assert.throws(() => COMMANDS['assets.dispose'].payload({
    asset: SAMPLE_UUID_1, date: '2027-06-30', proceeds: -10,
  }, 'payload'));
});

test('Authz COMPANY_READS parity: fixed-assets list, single read, and depreciation-runs', () => {
  const listDef = COMPANY_READS['/api/v2/companies/{id}/fixed-assets'];
  assert.ok(listDef, 'fixed-assets route must exist');
  assert.deepEqual(readArgs(listDef), ['text', 'uuid', 'uuid']);
  assert.equal(readSql(listDef), 'SELECT * FROM app.list_fixed_assets($1, $2, $3)');

  const oneDef = COMPANY_READS['/api/v2/companies/{id}/fixed-assets/{asset}'];
  assert.ok(oneDef, 'fixed-assets/{asset} route must exist');
  assert.deepEqual(readArgs(oneDef), ['uuid']);
  assert.equal(readSql(oneDef), 'SELECT * FROM app.read_fixed_asset($1) AS item');

  const runsDef = COMPANY_READS['/api/v2/companies/{id}/depreciation-runs'];
  assert.ok(runsDef, 'depreciation-runs route must exist');
  assert.deepEqual(readArgs(runsDef), ['text', 'uuid']);
  assert.equal(readSql(runsDef), 'SELECT * FROM app.list_depreciation_runs($1, $2)');
});

test('IAS 16 numerical invariants: straight-line cap at salvage, declining balance, and balanced disposal (gain/loss/scrap)', () => {
  // 1) القسط الثابت: تكلفة 25,000 د.ل، خردة 1,000 د.ل، عمر 60 شهراً => 400.000 د.ل/شهر
  const sl1 = computeMonthlyDepreciation({
    cost: 25000, salvage: 1000, lifeMonths: 60, method: 'straight_line', decliningRatePct: null, accumBefore: 0,
  });
  assert.equal(sl1.amount, 400);
  assert.equal(sl1.nbvAfter, 24600);
  assert.equal(sl1.fullyDepreciated, false);

  // آخر شهر يتوقف تماماً عند القيمة التخريدية (1,000) ولا يتجاوزها
  const slLast = computeMonthlyDepreciation({
    cost: 25000, salvage: 1000, lifeMonths: 60, method: 'straight_line', decliningRatePct: null, accumBefore: 23850,
  });
  assert.equal(slLast.amount, 150);
  assert.equal(slLast.accumAfter, 24000);
  assert.equal(slLast.nbvAfter, 1000);
  assert.equal(slLast.fullyDepreciated, true);

  // 2) القسط المتناقص (20% سنوياً على NBV = 12,000) => 200.000 د.ل للشهر الأول
  const db1 = computeMonthlyDepreciation({
    cost: 12000, salvage: 1000, lifeMonths: 60, method: 'declining_balance', decliningRatePct: 20, accumBefore: 0,
  });
  assert.equal(db1.amount, 200);
  assert.equal(db1.nbvAfter, 11800);

  // 3) استبعاد بربح: تكلفة 25,000، مجمع 10,000 => NBV = 15,000، بيع بـ 18,000 => ربح +3,000
  const dispGain = computeDisposalEntry({ cost: 25000, accumDepr: 10000, proceeds: 18000 });
  assert.equal(dispGain.nbv, 15000);
  assert.equal(dispGain.gainLoss, 3000);
  assert.equal(dispGain.totalDebit, dispGain.totalCredit);
  assert.equal(dispGain.totalDebit, 28000);

  // 4) استبعاد بخسارة: تكلفة 25,000، مجمع 10,000 => NBV = 15,000، بيع بـ 12,000 => خسارة -3,000
  const dispLoss = computeDisposalEntry({ cost: 25000, accumDepr: 10000, proceeds: 12000 });
  assert.equal(dispLoss.gainLoss, -3000);
  assert.equal(dispLoss.totalDebit, dispLoss.totalCredit);
  assert.equal(dispLoss.totalDebit, 25000);

  // 5) تخريد (بدون متحصلات): تكلفة 25,000، مجمع 24,000 => NBV = 1,000، بيع بـ 0 => خسارة -1,000
  const dispScrap = computeDisposalEntry({ cost: 25000, accumDepr: 24000, proceeds: 0 });
  assert.equal(dispScrap.gainLoss, -1000);
  assert.equal(dispScrap.totalDebit, dispScrap.totalCredit);
  assert.equal(dispScrap.totalDebit, 25000);
});

test('Frontend Batch 19 contract: fixed-assets.js, nav.js, pages/index.js, and journal-link.js wiring', () => {
  const pageSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/pages/fixed-assets.js'), 'utf8');
  assert.ok(pageSrc.includes("registerPage('fixed-assets'"), 'Must register fixed-assets page');
  assert.ok(pageSrc.includes('/commands/assets.save'), 'Must wire assets.save command');
  assert.ok(pageSrc.includes('/commands/assets.run_depreciation'), 'Must wire assets.run_depreciation command');
  assert.ok(pageSrc.includes('/commands/assets.dispose'), 'Must wire assets.dispose command');
  assert.ok(pageSrc.includes('downloadCsv(') && pageSrc.includes('printReport('), 'Must wire CSV export and A4 print');
  assert.ok(pageSrc.includes('journalEntryLink('), 'Must wire journalEntryLink for depreciation and disposal entries');
  assert.ok(pageSrc.includes("['income', 'expense']") && !pageSrc.includes("'revenue'"), 'Disposal gain/loss account filter must use income (not revenue)');
  assert.ok(pageSrc.includes('if (!res?.ok)') && pageSrc.includes('res.result?.result ?? res.result'), 'Command handlers must check res.ok and unwrap res.result.result');

  const navSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/nav.js'), 'utf8');
  assert.ok(navSrc.includes("path: '#/accounting/fixed-assets'") && navSrc.includes("page: 'fixed-assets'"), 'nav.js must register fixed-assets route');

  const idxSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/pages/index.js'), 'utf8');
  assert.ok(idxSrc.includes("import './fixed-assets.js';"), 'pages/index.js must import fixed-assets.js');

  const jlSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/components/journal-link.js'), 'utf8');
  assert.ok(jlSrc.includes('asset_depreciation:') && jlSrc.includes('asset_disposal:'), 'journal-link.js must map asset_depreciation and asset_disposal');
});
