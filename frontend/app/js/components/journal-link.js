// مكوّن موحّد للترابط المحاسبي ثنائي الاتجاه (Document ↔ Journal Entry) في قيد V2.
// يعتمد على مسار الخادم الجاهز GET /api/v2/companies/{id}/journal-sources?type=...&source=...
import { h, mount } from '../dom.js';
import { list } from '../api.js';
import { getState, hasAny } from '../state.js';
import { openDialog } from './dialog.js';
import { toast } from './toast.js';

export const canViewJournal = () => hasAny(['accounting.rules.manage', 'reports.finance']);

/** رابط مباشر لفتح قيد محاسبي محدد عند توفر معرّفه */
export function journalEntryLink(entryId, label = 'عرض القيد المحاسبي', cls = 'qd-btn-secondary') {
  if (!canViewJournal() || !entryId) return null;
  return h(`a.${cls}`, { href: `#/accounting/journal?entry=${encodeURIComponent(entryId)}` }, label);
}

/** زر موحّد يفتح القيد (أو قائمة القيود) المرتبطة بمستند عبر journal-sources */
export function journalSourceButton({ type, id, label = 'عرض القيد المحاسبي', cls = 'qd-btn-secondary' } = {}) {
  if (!canViewJournal() || !type || !id) return null;
  let busy = false;
  const btn = h(`button.${cls}`, {
    type: 'button',
    on: {
      click: async () => {
        if (busy) return;
        busy = true;
        btn.disabled = true;
        try {
          const cid = getState().companyId;
          const res = await list(`/api/v2/companies/${cid}/journal-sources?type=${encodeURIComponent(type)}&source=${encodeURIComponent(id)}`);
          const items = res?.items || [];
          if (!items.length) {
            toast('لا يوجد قيد محاسبي مرتبط بهذا المستند.', { kind: 'info' });
            return;
          }
          if (items.length === 1) {
            window.location.hash = `#/accounting/journal?entry=${encodeURIComponent(items[0].id)}`;
            return;
          }
          openDialog((panel, close) => {
            mount(panel, [
              h('h2', {}, `القيود المحاسبية المرتبطة (${items.length})`),
              h('div.qd-table-wrap', {},
                h('table.qd-table', {},
                  h('thead', {}, h('tr', {}, h('th', {}, 'رقم القيد'), h('th', {}, 'التاريخ'), h('th', {}, 'البيان'), h('th', {}, ''))),
                  h('tbody', {}, ...items.map((e) => h('tr', {},
                    h('td.qd-code', { dir: 'ltr' }, e.number || '—'),
                    h('td', { dir: 'ltr' }, String(e.entry_date || '').slice(0, 10)),
                    h('td', {}, e.description || e.reason || e.event_key || '—'),
                    h('td', {}, h('a.qd-link-btn', {
                      href: `#/accounting/journal?entry=${encodeURIComponent(e.id)}`,
                      on: { click: () => close() },
                    }, 'فتح القيد'))))))),
              h('div.qd-modal-actions', {}, h('button.qd-btn-secondary', { type: 'button', on: { click: () => close() } }, 'إغلاق')),
            ]);
          });
        } catch (err) {
          toast(err?.message || 'تعذر جلب القيد المحاسبي المرتبط.', { kind: 'error' });
        } finally {
          busy = false;
          btn.disabled = false;
        }
      },
    },
  }, label);
  return btn;
}

const SOURCE_MAP = {
  sales_invoice: (id) => ({ label: 'فاتورة مبيعات', href: `#/sales/invoices?open=${encodeURIComponent(id)}` }),
  sales_return: (id) => ({ label: 'مرتجع مبيعات', href: `#/sales/returns?open=${encodeURIComponent(id)}` }),
  pos_shift: () => ({ label: 'وردية نقطة بيع', href: '#/pos/shift' }),
  purchase_invoice: (id) => ({ label: 'فاتورة مشتريات', href: `#/purchases/invoices?open=${encodeURIComponent(id)}` }),
  purchase_receipt: (id) => ({ label: 'إذن استلام مشتريات', href: `#/purchases/receipts?open=${encodeURIComponent(id)}` }),
  landed_cost: (id) => ({ label: 'سند تكاليف إضافية', href: `#/purchases/landed-costs?open=${encodeURIComponent(id)}` }),
  purchase_return: (id) => ({ label: 'مرتجع مشتريات', href: `#/purchases/returns?open=${encodeURIComponent(id)}` }),
  payment: () => ({ label: 'سند قبض / صرف', href: '#/accounting/payments' }),
  account_voucher: () => ({ label: 'سند قيد حسابي', href: '#/accounting/payments' }),
  treasury_transfer: () => ({ label: 'تحويل خزائن', href: '#/accounting/transfers' }),
  treasury_exchange: () => ({ label: 'صرف عملة بين الخزائن', href: '#/accounting/transfers' }),
  expense: () => ({ label: 'سند مصروف', href: '#/accounting/expenses' }),
  cheque: () => ({ label: 'الأوراق المالية والشيكات', href: '#/accounting/cheques' }),
  courier_remittance: () => ({ label: 'كشف توريد مندوب', href: '#/sales/remittances' }),
  payroll_run: () => ({ label: 'مسير رواتب', href: '#/accounting/payroll' }),
  stock_document: () => ({ label: 'حركة الأصناف والمخزون', href: '#/inventory/movements' }),
  stock_writedown: () => ({ label: 'تخفيض قيمة المخزون', href: '#/inventory/writedown' }),
  stock_count: () => ({ label: 'جلسة جرد مخزون', href: '#/inventory/counts' }),
  stock_transfer: () => ({ label: 'مناقلة مخزنية', href: '#/inventory/transfers' }),
  opening_balance: () => ({ label: 'الأرصدة الافتتاحية', href: '#/accounting/opening' }),
  order: (id) => ({ label: 'طلب / حجز', href: `#/sales/orders?open=${encodeURIComponent(id)}` }),
  reservation: (id) => ({ label: 'طلب / حجز', href: `#/sales/orders?open=${encodeURIComponent(id)}` }),
  bank_reconciliation: () => ({ label: 'تسوية المصرف', href: '#/accounting/bank' }),
  asset_depreciation: () => ({ label: 'تشغيل إهلاك الأصول الثابتة', href: '#/accounting/fixed-assets?tab=runs' }),
  asset_disposal: (id) => ({ label: 'استبعاد أصل ثابت', href: `#/accounting/fixed-assets?open=${encodeURIComponent(id)}` }),
};

/** رابط عكسي من القيد المحاسبي إلى المستند الأصلي */
export function sourceDocLink(sourceType, sourceId, cls = 'qd-btn-secondary') {
  if (!sourceType || !sourceId) return null;
  const builder = SOURCE_MAP[sourceType];
  if (!builder) return null;
  const info = builder(sourceId);
  return h(`a.${cls}`, { href: info.href }, `فتح المستند الأصلي (${info.label})`);
}
