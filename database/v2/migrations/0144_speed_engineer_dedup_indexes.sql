SET LOCAL ROLE qayd_owner;

-- ============================================================================
-- 0144_speed_engineer_dedup_indexes.sql
-- Speed Engineer (Tier M): حذف الفهارس المكررة والفهارس الكاملة الزائدة فوق فهارس جزئية/فريدة قائمة
-- لتقليص تضخم WAL وتسريع عمليات الكتابة على الجداول الحركية عالية النمو.
-- ============================================================================

-- 1) فهارس كاملة من 0141 تكرر فهارس جزئية/فريدة قائمة على الأعمدة نفسها
DROP INDEX IF EXISTS app.journal_lines_company_party_idx;
DROP INDEX IF EXISTS app.journal_lines_company_treasury_idx;

DROP INDEX IF EXISTS app.products_company_activity_idx;
DROP INDEX IF EXISTS app.products_company_brand_idx;
DROP INDEX IF EXISTS app.products_company_category_idx;

DROP INDEX IF EXISTS app.sales_invoices_company_customer_idx;
DROP INDEX IF EXISTS app.sales_invoices_company_entry_idx;
DROP INDEX IF EXISTS app.sales_invoices_company_shift_idx;
DROP INDEX IF EXISTS app.sales_invoices_company_register_idx;
DROP INDEX IF EXISTS app.sales_invoices_company_stock_doc_idx;
DROP INDEX IF EXISTS app.sales_invoices_company_rep_idx;
DROP INDEX IF EXISTS app.sales_invoices_company_courier_idx;
DROP INDEX IF EXISTS app.sales_invoices_company_shipment_idx;
DROP INDEX IF EXISTS app.sales_invoices_company_marketer_idx;
DROP INDEX IF EXISTS app.sales_invoices_company_reservation_idx;

DROP INDEX IF EXISTS app.purchase_invoices_company_supplier_idx;
DROP INDEX IF EXISTS app.purchase_invoices_company_payment_idx;
DROP INDEX IF EXISTS app.purchase_invoices_company_treasury_idx;
DROP INDEX IF EXISTS app.purchase_invoices_company_stock_doc_idx;
DROP INDEX IF EXISTS app.purchase_invoices_company_rev_stock_doc_idx;
DROP INDEX IF EXISTS app.purchase_invoices_company_var_stock_doc_idx;
DROP INDEX IF EXISTS app.purchase_invoices_company_rev_var_stock_doc_idx;

-- 2) فهارس مطابقة تماماً للمفتاح الأساسي (company_id, id) أو لقيد فريد قائم
--    (PostgreSQL يمسح فهارس B-tree عكسياً DESC بكفاءة كاملة دون حاجة لفهرس إضافي)
DROP INDEX IF EXISTS app.ai_audit_log_list_idx;
DROP INDEX IF EXISTS app.companies_group_idx;
DROP INDEX IF EXISTS app.courier_events_list_idx;
DROP INDEX IF EXISTS app.courier_profiles_q3pl_idx;
DROP INDEX IF EXISTS app.courier_remittances_list_idx;
DROP INDEX IF EXISTS app.landed_costs_list;
DROP INDEX IF EXISTS app.order_deposits_list_idx;
DROP INDEX IF EXISTS app.purchase_invoices_list_idx;
DROP INDEX IF EXISTS app.purchase_orders_list_idx;
DROP INDEX IF EXISTS app.purchase_receipts_list_idx;
DROP INDEX IF EXISTS app.purchase_returns_list;
DROP INDEX IF EXISTS app.remittance_exceptions_list_idx;
DROP INDEX IF EXISTS app.sales_invoices_list_idx;
DROP INDEX IF EXISTS app.sales_returns_list_idx;
DROP INDEX IF EXISTS app.shipments_list_idx;
