// يسجّل الصفحات الأساسية فوراً وبقية الصفحات بالتحميل الكسول (Lazy Import) لتقليل حجم وعدد طلبات الإقلاع.
import { registerLazyPage } from '../router.js';
import './placeholder.js';
import './home.js';
import './fixed-assets.js';

function once(fn) {
  let promise = null;
  return () => (promise || (promise = fn().catch((err) => {
    promise = null;
    throw err;
  })));
}

function lazy(pages, loader) {
  const cached = once(loader);
  for (const page of pages) registerLazyPage(page, cached);
}

lazy(['account'], () => import('./account.js'));
lazy(['print-test'], () => import('./print-test.js'));
lazy(['barcode-labels'], () => import('./barcode-labels.js'));
lazy(['branches'], () => import('./branches.js'));
lazy(['warehouses'], () => import('./warehouses.js'));
lazy(['products'], () => import('./products.js'));
lazy(['catalog-settings'], () => import('./catalog-settings.js'));
lazy(['catalog-import'], () => import('./catalog-import.js'));
lazy(['balances'], () => import('./balances.js'));
lazy(['movements'], () => import('./movements.js'));
lazy(['opening'], () => import('./opening.js'));
lazy(['transfers'], () => import('./transfers.js'));
lazy(['requests'], () => import('./requests.js'));
lazy(['counts'], () => import('./counts.js'));
lazy(['tracking'], () => import('./tracking.js'));
lazy(['writedown'], () => import('./writedown.js'));
lazy(['accounts'], () => import('./accounts.js'));
lazy(['centers'], () => import('./centers.js'));
lazy(['journal'], () => import('./journal.js'));
lazy(['opening-balances'], () => import('./opening-balances.js'));
lazy(['periods'], () => import('./periods.js'));
lazy(['categories'], () => import('./categories.js'));
lazy(['numbering'], () => import('./numbering.js'));
lazy(['vouchers'], () => import('./vouchers.js'));
lazy(['cheques'], () => import('./cheques.js'));
lazy(['treasury-moves'], () => import('./treasury-moves.js'));
lazy(['treasuries'], () => import('./treasuries.js'));
lazy(['fx'], () => import('./fx.js'));
lazy(['expenses'], () => import('./expenses.js'));
lazy(['payroll'], () => import('./payroll.js'));
lazy(['approvals'], () => import('./approvals.js'));
lazy(['reports'], () => import('./reports.js'));
lazy(['bank'], () => import('./bank.js'));
lazy(['purchase-invoices'], () => import('./purchases.js'));
lazy(['suppliers'], () => import('./suppliers.js'));
lazy(['purchase-orders', 'purchase-receipts', 'landed-costs', 'purchase-returns'], () => import('./purchases-b.js'));
lazy(['purchase-margins', 'purchase-reports', 'invoice-settings', 'permissions'], () => import('./purchases-c.js'));
lazy(['fx-feed'], () => import('./fx-feed.js'));
lazy(['pos'], () => import('./pos.js'));
lazy(['pos-shift'], () => import('./pos-shift.js'));
lazy(['sales-returns', 'returns-inspection'], () => import('./sales-returns.js'));
lazy(['price-lists'], () => import('./price-lists.js'));
lazy(['pos-devices', 'pos-pins', 'pos-policies', 'pos-settings'], () => import('./pos-admin.js'));
lazy(['sales-invoices', 'sales-customers'], () => import('./sales.js'));
lazy(['orders'], () => import('./orders.js'));
lazy(['couriers'], () => import('./couriers.js'));
lazy(['remittances'], () => import('./remittances.js'));
lazy(['ai-assistant', 'ai-settings'], () => import('./ai-assistant.js'));
lazy(['bom'], () => import('./bom.js'));
lazy(['commercial-docs'], () => import('./commercial-docs.js'));
lazy(['inventory-reports'], () => import('./inventory-reports.js'));
lazy(['sales-reports'], () => import('./sales-reports-pro.js'));
lazy(['admin-company', 'admin-users', 'admin-policies'], () => import('./hub-pages.js'));
lazy(['store-overview', 'store-catalog', 'store-theme', 'store-orders', 'store-promos', 'store-recovery'], () => import('./storefront.js'));
