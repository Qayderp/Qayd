// أدوات القراءة فقط في المساعد الذكي (AI-1 + AI-2):
// تستدعي مسارات COMPANY_READS نفسها داخل سياق المستخدم وصلاحياته (RLS + RBAC).
import { COMPANY_READS, readSql } from '../authz/registry.js';
import { withCompanyContext } from '../db/context.js';
import { UUID } from '../http/fields.js';
import { assertReadOnlyTool, sanitizeForLlm } from './guardrails.js';

const TOOL_MAP = {
  get_sales_invoices: { path: '/api/v2/companies/{id}/sales-invoices', desc: 'قائمة فواتير المبيعات وبحثها', args: ['q'] },
  get_stock_balances: { path: '/api/v2/companies/{id}/stock-balances', desc: 'أرصدة الأصناف في المخازن', args: ['q', 'warehouse'] },
  get_products: { path: '/api/v2/companies/{id}/products', desc: 'قائمة الأصناف والباركود', args: ['q'] },
  get_purchase_invoices: { path: '/api/v2/companies/{id}/purchase-invoices', desc: 'قائمة فواتير الشراء', args: ['q'] },
  get_orders: { path: '/api/v2/companies/{id}/orders', desc: 'قائمة الطلبات والشحنات', args: ['q', 'stage', 'courier', 'branch'] },
  get_order_counts: { path: '/api/v2/companies/{id}/order-counts', desc: 'أعداد الطلبات حسب المرحلة', args: ['branch'] },
  get_courier_totals: { path: '/api/v2/companies/{id}/courier-totals', desc: 'إجمالي العهد المعلّقة عند شركات التوصيل', args: [] },
  get_unsettled_shipments: { path: '/api/v2/companies/{id}/unsettled-shipments', desc: 'الشحنات المسلَّمة غير المسوّاة', args: ['courier'] },
  get_remittances: { path: '/api/v2/companies/{id}/remittances', desc: 'كشوف التوريد', args: ['q'] },
  get_remittance_exceptions: { path: '/api/v2/companies/{id}/remittance-exceptions', desc: 'استثناءات التوريد المفتوحة', args: [] },
  get_treasuries: { path: '/api/v2/companies/{id}/treasuries', desc: 'أرصدة الخزائن والصناديق (للمخولين)', args: [] },
  get_party_statement: { path: '/api/v2/companies/{id}/parties/{party}/statement', desc: 'كشف حساب زبون أو مورد', args: ['party', 'from', 'to'] },
  // أدوات مرجعية للقراءة فقط (AI-2)
  get_branches: { path: '/api/v2/companies/{id}/branches', desc: 'قائمة الفروع ومعرّفاتها', args: [] },
  get_warehouses: { path: '/api/v2/companies/{id}/warehouses', desc: 'قائمة المخازن ومعرّفاتها', args: [] },
  get_parties: { path: '/api/v2/companies/{id}/parties', desc: 'قائمة الزبائن والموردين والجهات', args: ['role'] },
  get_accounts: { path: '/api/v2/companies/{id}/accounts', desc: 'شجرة دليل الحسابات الكاملة ومعرّفاتها ونوع كل حساب وهل يقبل الترحيل (posting)', args: [] },
  // تقارير ودفاتر محاسبية كاملة (أرقام المحرك المحاسبي مباشرة بلا حساب ذهني)
  get_trial_balance: { path: '/api/v2/companies/{id}/reports/trial-balance', desc: 'ميزان المراجعة لفترة محددة (from, to بصيغة YYYY-MM-DD)', args: ['from', 'to', 'branch'] },
  get_profit_loss: { path: '/api/v2/companies/{id}/reports/profit-loss', desc: 'قائمة الدخل والأرباح والخسائر لفترة محددة', args: ['from', 'to', 'branch'] },
  get_balance_sheet: { path: '/api/v2/companies/{id}/reports/balance-sheet', desc: 'الميزانية العمومية حتى تاريخ محدد (as_of)', args: ['as_of'] },
  get_cash_flow: { path: '/api/v2/companies/{id}/reports/cash-flow', desc: 'قائمة التدفقات النقدية لفترة محددة', args: ['from', 'to', 'branch'] },
  get_aging: { path: '/api/v2/companies/{id}/reports/aging', desc: 'تقرير أعمار الذمم (kind: receivable|payable، as_of)', args: ['kind', 'as_of'] },
  get_journal_entries: { path: '/api/v2/companies/{id}/journal', desc: 'سجل قيود اليومية المرحّلة لفترة محددة', args: ['from', 'to'] },
  get_vouchers: { path: '/api/v2/companies/{id}/vouchers', desc: 'سجل السندات المالية والمصروفات', args: ['q', 'kind', 'from', 'to'] },
  get_cost_centers: { path: '/api/v2/companies/{id}/cost-centers', desc: 'قائمة مراكز التكلفة ومعرّفاتها', args: [] },
  get_account_ledger: { path: '/api/v2/companies/{id}/ledger/{account}', desc: 'دفتر الأستاذ التفصيلي لحساب محدد (account: UUID من get_accounts)', args: ['account', 'from', 'to'] },
};

const DRAFT_TOOL_DESCRIPTIONS = [
  '- prepare_sales_draft: تحضير مسودة فاتورة مبيعات للمعاينة (branch, warehouse, date YYYY-MM-DD, customer اختياري, note اختياري, lines:[{variant, qty, price اختياري, discount اختياري}])',
  '- prepare_purchase_draft: تحضير مسودة فاتورة شراء للمعاينة (branch, warehouse, date YYYY-MM-DD, supplier اختياري, note اختياري, lines:[{variant, qty, price اختياري}])',
  '- prepare_po_draft: تحضير مسودة أمر شراء للمعاينة (branch, warehouse, date YYYY-MM-DD, expected_date اختياري, supplier اختياري, note اختياري, lines:[{variant, qty, price اختياري, note اختياري}])',
  '- prepare_journal_draft: تحضير مسودة قيد يومية للمعاينة (branch, date YYYY-MM-DD, description اختياري, lines:[{account, debit اختياري كنص رقمي, credit اختياري كنص رقمي, memo اختياري}])',
  '- prepare_finance_draft: تحضير مسودة سند مالي أو مصروف للمعاينة (kind: receipt|disbursement|expense|account_receipt|account_disbursement, branch, date YYYY-MM-DD, body:{...})',
  '- prepare_party_draft: تحضير مسودة إضافة جهة للمعاينة (kind: person|organization, name, roles:[customer|supplier|employee|courier], phone اختياري)',
  '- prepare_product_draft: تحضير مسودة إضافة صنف جديد للمعاينة (kind: goods|material|service, name, unit, price اختياري, label اختياري)',
  '- prepare_account_draft: تحضير معاينة إضافة حساب فرعي جديد في دليل الحسابات (name، parent من get_accounts، posting: true|false، currency اختياري، term: current|non_current اختياري)',
];

export function describeToolsForPrompt() {
  const reads = Object.entries(TOOL_MAP)
    .map(([name, t]) => `- ${name}: ${t.desc} (معاملات اختيارية: ${t.args.join(', ') || 'لا يوجد'})`);
  return [...reads, '', 'أدوات تحضير المسودات فقط (تنشئ بطاقة معاينة ولا ترحّل):', ...DRAFT_TOOL_DESCRIPTIONS].join('\n');
}

export async function runReadOnlyTool({ pool, token, companyId, name, args = {} }) {
  if (!assertReadOnlyTool(name)) {
    const err = new Error('TOOL_NOT_ALLOWED');
    err.code = 'TOOL_NOT_ALLOWED';
    throw err;
  }
  const spec = TOOL_MAP[name];
  const r = COMPANY_READS[spec.path];
  if (!r) {
    const err = new Error('TOOL_UNREGISTERED');
    err.code = 'TOOL_UNREGISTERED';
    throw err;
  }

  const values = [];
  if (r.param) {
    const pval = args?.[r.param];
    if (typeof pval !== 'string' || !UUID.test(pval)) {
      return { tool: name, ok: false, error: 'INVALID_ARG', field: r.param };
    }
    values.push(pval.toLowerCase());
  }
  if (r.query) {
    const qv = typeof args?.[r.query] === 'string' ? args[r.query].trim().slice(0, 64) : '';
    values.push(qv || null);
  }
  for (const f of r.filters ?? []) {
    const raw = args?.[f.name];
    if (raw === undefined || raw === null || raw === '') { values.push(null); continue; }
    if (f.type === 'uuid' && (typeof raw !== 'string' || !UUID.test(raw))) { values.push(null); continue; }
    if (f.type === 'date' && (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw))) { values.push(null); continue; }
    if (f.match && !f.match.test(String(raw))) { values.push(null); continue; }
    values.push(f.type === 'uuid' ? String(raw).toLowerCase() : String(raw).slice(0, 64));
  }
  if (r.page > 1) values.push(null);

  try {
    const { rows } = await withCompanyContext(
      pool,
      { token, companyId, readOnly: true },
      (c) => c.query(readSql(r), values),
    );
    const EXPANDED_LIMIT_TOOLS = new Set([
      'get_accounts', 'get_branches', 'get_warehouses', 'get_treasuries', 'get_cost_centers',
      'get_trial_balance', 'get_profit_loss', 'get_balance_sheet', 'get_cash_flow', 'get_aging',
    ]);
    const limit = EXPANDED_LIMIT_TOOLS.has(name) ? 200 : 30;
    const rawItems = rows.slice(0, limit).map(sanitizeForLlm);
    // ضغط حقول دليل الحسابات لإبقاء استهلاك التوكنز منخفضاً حتى على النماذج المجانية مع رؤية كامل الشجرة (الأصول والمصروفات والإيرادات)
    const items = name === 'get_accounts'
      ? rawItems.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        kind: a.kind || a.account_type || a.type,
        posting: a.posting,
        parent_id: a.parent_id || null,
      }))
      : rawItems;
    return { tool: name, ok: true, count: rows.length, truncated: rows.length > limit, data: items };
  } catch (e) {
    if (e?.code === '42501' || /denied|forbidden/i.test(String(e?.message || ''))) {
      return { tool: name, ok: false, denied: true, status: 403, error: 'PERMISSION_DENIED' };
    }
    throw e;
  }
}
