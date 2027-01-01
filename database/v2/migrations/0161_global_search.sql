-- الترحيل 0161 (الدفعة 11): محرك البحث الشامل الموحّد (app.global_search) لـ Ctrl+K
-- نقطة قراءة واحدة ذكية تستفيد من B-Tree للأكواد/الباركود/الهواتف/أرقام المستندات ومن pg_trgm للنصوص العربية،
-- مع تطبيق صارم لصلاحيات كل مستخدم (app_private.can) وعزل الشركة (company_id = c).
SET LOCAL ROLE qayd_owner;

-- فهارس B-Tree مساعدة لتسريع البحث المباشر برقم المستند ورقم الشيك ضمن الشركة
CREATE INDEX IF NOT EXISTS sales_invoices_company_no_idx
  ON app.sales_invoices (company_id, no) WHERE no IS NOT NULL;
CREATE INDEX IF NOT EXISTS purchase_invoices_company_no_idx
  ON app.purchase_invoices (company_id, no) WHERE no IS NOT NULL;
CREATE INDEX IF NOT EXISTS purchase_orders_company_no_idx
  ON app.purchase_orders (company_id, no) WHERE no IS NOT NULL;
CREATE INDEX IF NOT EXISTS reservations_company_no_idx
  ON app.reservations (company_id, no) WHERE no IS NOT NULL;
CREATE INDEX IF NOT EXISTS journal_entries_company_no_idx
  ON app.journal_entries (company_id, no) WHERE no IS NOT NULL;
CREATE INDEX IF NOT EXISTS cheques_company_cheque_no_idx
  ON app.cheques (company_id, cheque_no) WHERE cheque_no IS NOT NULL;

CREATE OR REPLACE FUNCTION app.global_search(p_q text, p_after uuid)
RETURNS TABLE (
  id uuid,
  kind text,
  title text,
  subtitle text,
  route text,
  rank integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  q_raw text := NULLIF(btrim(coalesce(p_q, '')), '');
  q text := NULLIF(app_private.norm_search(coalesce(p_q, '')), '');
  q_code text := app_private.norm_code(q_raw);
  -- استخراج الرقم المجرد إذا كتب المستخدم رقماً أو بادئة مستند مثل SI-123 أو 2026-45 أو #45
  v_num_str text := NULLIF(regexp_replace(coalesce(q, ''), '^(?:[a-z]{1,4}[-/#\s]*|[0-9]{4}[-/])', ''), '');
  v_num bigint := CASE WHEN v_num_str ~ '^[0-9]{1,9}$' THEN v_num_str::bigint ELSE NULL END;
  v_prefix text := CASE
    WHEN coalesce(q, '') ~ '^(si|inv)[-/ ]' THEN 'sales_invoice'
    WHEN coalesce(q, '') ~ '^(or|ord|res)[-/ ]' THEN 'order'
    WHEN coalesce(q, '') ~ '^(po)[-/ ]' THEN 'purchase_order'
    WHEN coalesce(q, '') ~ '^(pi)[-/ ]' THEN 'purchase_invoice'
    WHEN coalesce(q, '') ~ '^(je)[-/ ]' THEN 'journal_entry'
    WHEN coalesce(q, '') ~ '^(ch|chk)[-/ ]' THEN 'cheque'
    ELSE NULL
  END;
  v_can_catalog boolean;
  v_can_cust boolean;
  v_can_sup boolean;
  v_can_sales boolean;
  v_can_orders boolean;
  v_can_proc boolean;
  v_can_acct boolean;
  v_can_cheques boolean;
BEGIN
  PERFORM app_private.require_member();
  IF q IS NULL OR char_length(q) < 2 OR p_after IS NOT NULL THEN
    RETURN;
  END IF;

  v_can_catalog := app_private.can('catalog.view');
  v_can_cust    := app_private.can('customers.view') OR app_private.can('sales.view') OR app_private.can('reports.finance');
  v_can_sup     := app_private.can('procurement.view') OR app_private.can('procurement.manage_suppliers') OR app_private.can('reports.finance');
  v_can_sales   := app_private.can('sales.view') OR app_private.can('sales.create') OR app_private.can('sales.post');
  v_can_orders  := app_private.can('reservations.view') OR app_private.can('orders.view');
  v_can_proc    := app_private.can('procurement.view') OR app_private.can('procurement.invoice') OR app_private.can('procurement.order');
  v_can_acct    := app_private.can('accounting.rules.manage') OR app_private.can('reports.finance');
  v_can_cheques := app_private.can('payments.collect') OR app_private.can('payments.disburse') OR app_private.can('reports.finance');

  RETURN QUERY
  WITH
  -- 1. الأصناف والباركود وSKU
  res_products AS (
    SELECT p.id, 'product'::text AS kind, p.name AS title,
      concat_ws(' · ', NULLIF(p.code, ''),
        (SELECT min(v.sku) FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id AND v.status = 'active'),
        (SELECT min(b.barcode) FROM app.variant_barcodes b
         JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
         WHERE b.company_id = c AND v.product_id = p.id)) AS subtitle,
      '#/inventory/products'::text AS route,
      CASE
        WHEN q_code IS NOT NULL AND (
          p.code = q_raw
          OR EXISTS (SELECT 1 FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id WHERE b.company_id = c AND b.barcode = q_code AND v.product_id = p.id)
          OR EXISTS (SELECT 1 FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id AND v.sku = q_code)
        ) THEN 0
        WHEN app_private.norm_search(p.name) LIKE q || '%' THEN 1
        ELSE 2
      END AS rank
    FROM app.products p
    WHERE v_can_catalog AND (v_prefix IS NULL)
      AND p.company_id = c AND p.status = 'active'
      AND (
        app_private.norm_search(p.name) LIKE '%' || q || '%'
        OR app_private.norm_search(coalesce(p.code, '')) LIKE '%' || q || '%'
        OR (q_code IS NOT NULL AND EXISTS (
          SELECT 1 FROM app.variant_barcodes b
          JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
          WHERE b.company_id = c AND b.barcode = q_code AND v.product_id = p.id
        ))
        OR EXISTS (
          SELECT 1 FROM app.product_variants v
          WHERE v.company_id = c AND v.product_id = p.id AND v.status = 'active'
            AND (app_private.norm_search(coalesce(v.sku, '')) LIKE '%' || q || '%'
                 OR app_private.norm_search(coalesce(v.label, '')) LIKE '%' || q || '%')
        )
      )
    ORDER BY rank ASC, p.name ASC
    LIMIT 6
  ),
  -- 2. العملاء والموردون (بالاسم والكود والهاتف)
  res_parties AS (
    SELECT p.id,
      CASE
        WHEN EXISTS (SELECT 1 FROM app.party_roles r WHERE r.company_id = c AND r.party_id = p.id AND r.role = 'customer') AND v_can_cust THEN 'customer'
        ELSE 'supplier'
      END::text AS kind,
      p.name AS title,
      concat_ws(' · ', NULLIF(cu.phone, ''), NULLIF(p.code, '')) AS subtitle,
      CASE
        WHEN EXISTS (SELECT 1 FROM app.party_roles r WHERE r.company_id = c AND r.party_id = p.id AND r.role = 'customer') AND v_can_cust THEN '#/sales/customers'
        ELSE '#/purchases/suppliers'
      END::text AS route,
      CASE
        WHEN cu.phone = q OR app_private.norm_search(coalesce(p.code, '')) = q THEN 0
        WHEN app_private.norm_search(p.name) LIKE q || '%' THEN 1
        ELSE 2
      END AS rank
    FROM app.parties p
    LEFT JOIN app.customers cu ON cu.company_id = p.company_id AND cu.party_id = p.id
    WHERE (v_can_cust OR v_can_sup) AND (v_prefix IS NULL)
      AND p.company_id = c
      AND (
        (v_can_cust AND EXISTS (SELECT 1 FROM app.party_roles r WHERE r.company_id = c AND r.party_id = p.id AND r.role = 'customer'))
        OR (v_can_sup AND EXISTS (SELECT 1 FROM app.party_roles r WHERE r.company_id = c AND r.party_id = p.id AND r.role = 'supplier'))
      )
      AND (
        app_private.norm_search(p.name) LIKE '%' || q || '%'
        OR app_private.norm_search(coalesce(p.code, '')) LIKE '%' || q || '%'
        OR (cu.phone IS NOT NULL AND cu.phone LIKE '%' || q || '%')
      )
    ORDER BY rank ASC, p.name ASC
    LIMIT 6
  ),
  -- 3. فواتير المبيعات
  res_sales AS (
    SELECT si.id, 'sales_invoice'::text AS kind,
      CASE WHEN si.no IS NOT NULL THEN 'فاتورة #' || coalesce(si.year::text || '-', '') || si.no::text ELSE 'فاتورة مسودة' END AS title,
      concat_ws(' · ', cp.name, si.doc_date::text, to_char(coalesce(si.total, 0), 'FM999999990.000')) AS subtitle,
      '#/sales/invoices'::text AS route,
      CASE WHEN v_num IS NOT NULL AND si.no = v_num THEN 0 ELSE 2 END AS rank
    FROM app.sales_invoices si
    LEFT JOIN app.parties cp ON cp.company_id = si.company_id AND cp.id = si.customer_id
    WHERE v_can_sales AND (v_prefix IS NULL OR v_prefix = 'sales_invoice')
      AND si.company_id = c
      AND (app_private.can('sales.view', si.branch_id) OR app_private.can('sales.create', si.branch_id) OR app_private.can('sales.post', si.branch_id))
      AND (
        (v_num IS NOT NULL AND si.no = v_num)
        OR app_private.norm_search(coalesce(si.note, '')) LIKE '%' || q || '%'
        OR (cp.name IS NOT NULL AND app_private.norm_search(cp.name) LIKE '%' || q || '%')
      )
    ORDER BY rank ASC, si.doc_date DESC, si.no DESC NULLS LAST
    LIMIT 5
  ),
  -- 4. الطلبات والحجوزات
  res_orders AS (
    SELECT r.id, 'order'::text AS kind,
      'طلب #' || coalesce(r.year::text || '-', '') || coalesce(r.no::text, left(r.id::text, 8)) AS title,
      concat_ws(' · ', cp.name, cu.phone, r.stage) AS subtitle,
      '#/sales/orders'::text AS route,
      CASE WHEN (v_num IS NOT NULL AND r.no = v_num) OR (cu.phone IS NOT NULL AND cu.phone = q) THEN 0 ELSE 2 END AS rank
    FROM app.reservations r
    LEFT JOIN app.parties cp ON cp.company_id = r.company_id AND cp.id = r.customer_id
    LEFT JOIN app.customers cu ON cu.company_id = r.company_id AND cu.party_id = r.customer_id
    WHERE v_can_orders AND (v_prefix IS NULL OR v_prefix = 'order')
      AND r.company_id = c
      AND (app_private.can('reservations.view', r.branch_id) OR app_private.can('orders.view', r.branch_id))
      AND (
        (v_num IS NOT NULL AND r.no = v_num)
        OR (cp.name IS NOT NULL AND app_private.norm_search(cp.name) LIKE '%' || q || '%')
        OR (cu.phone IS NOT NULL AND cu.phone LIKE '%' || q || '%')
      )
    ORDER BY rank ASC, r.created_at DESC
    LIMIT 5
  ),
  -- 5. طلبات المتجر الإلكتروني
  res_store_orders AS (
    SELECT so.id, 'store_order'::text AS kind,
      'طلب متجر ' || so.order_no AS title,
      concat_ws(' · ', so.customer_name, so.customer_phone, to_char(coalesce(so.total, 0), 'FM999999990.000')) AS subtitle,
      '#/store/orders'::text AS route,
      CASE WHEN app_private.norm_search(so.order_no) = q OR so.customer_phone = q THEN 0 ELSE 2 END AS rank
    FROM app.store_orders so
    WHERE app_private.can('reservations.view') AND (v_prefix IS NULL OR v_prefix = 'order')
      AND so.company_id = c
      AND (
        app_private.norm_search(so.order_no) LIKE '%' || q || '%'
        OR app_private.norm_search(so.customer_name) LIKE '%' || q || '%'
        OR so.customer_phone LIKE '%' || q || '%'
      )
    ORDER BY rank ASC, so.created_at DESC
    LIMIT 4
  ),
  -- 6. فواتير الشراء
  res_purchase_inv AS (
    SELECT pi.id, 'purchase_invoice'::text AS kind,
      CASE WHEN pi.no IS NOT NULL THEN 'فاتورة شراء #' || coalesce(pi.year::text || '-', '') || pi.no::text ELSE 'فاتورة شراء مسودة' END AS title,
      concat_ws(' · ', sp.name, NULLIF(pi.supplier_no, ''), pi.doc_date::text) AS subtitle,
      '#/purchases/invoices'::text AS route,
      CASE WHEN (v_num IS NOT NULL AND pi.no = v_num) OR app_private.norm_search(coalesce(pi.supplier_no, '')) = q THEN 0 ELSE 2 END AS rank
    FROM app.purchase_invoices pi
    LEFT JOIN app.parties sp ON sp.company_id = pi.company_id AND sp.id = pi.supplier_id
    WHERE v_can_proc AND (v_prefix IS NULL OR v_prefix = 'purchase_invoice')
      AND pi.company_id = c
      AND (app_private.can('procurement.view', pi.branch_id) OR app_private.can('procurement.invoice', pi.branch_id))
      AND (
        (v_num IS NOT NULL AND pi.no = v_num)
        OR app_private.norm_search(coalesce(pi.supplier_no, '')) LIKE '%' || q || '%'
        OR app_private.norm_search(coalesce(pi.note, '')) LIKE '%' || q || '%'
        OR (sp.name IS NOT NULL AND app_private.norm_search(sp.name) LIKE '%' || q || '%')
      )
    ORDER BY rank ASC, pi.doc_date DESC, pi.no DESC NULLS LAST
    LIMIT 4
  ),
  -- 7. أوامر الشراء
  res_purchase_ord AS (
    SELECT po.id, 'purchase_order'::text AS kind,
      CASE WHEN po.no IS NOT NULL THEN 'أمر شراء #' || coalesce(po.year::text || '-', '') || po.no::text ELSE 'أمر شراء مسودة' END AS title,
      concat_ws(' · ', sp.name, po.doc_date::text, po.status) AS subtitle,
      '#/purchases/orders'::text AS route,
      CASE WHEN v_num IS NOT NULL AND po.no = v_num THEN 0 ELSE 2 END AS rank
    FROM app.purchase_orders po
    LEFT JOIN app.parties sp ON sp.company_id = po.company_id AND sp.id = po.supplier_id
    WHERE v_can_proc AND (v_prefix IS NULL OR v_prefix = 'purchase_order')
      AND po.company_id = c
      AND (app_private.can('procurement.view', po.branch_id) OR app_private.can('procurement.order', po.branch_id))
      AND (
        (v_num IS NOT NULL AND po.no = v_num)
        OR app_private.norm_search(coalesce(po.note, '')) LIKE '%' || q || '%'
        OR (sp.name IS NOT NULL AND app_private.norm_search(sp.name) LIKE '%' || q || '%')
      )
    ORDER BY rank ASC, po.doc_date DESC, po.no DESC NULLS LAST
    LIMIT 4
  ),
  -- 8. القيود المحاسبية (تفتح القيد مباشرة عبر ?entry=<id>)
  res_journal AS (
    SELECT je.id, 'journal_entry'::text AS kind,
      'قيد #' || coalesce(je.year::text || '-', '') || coalesce(je.no::text, left(je.id::text, 8)) AS title,
      concat_ws(' · ', je.entry_date::text, NULLIF(left(coalesce(je.description, ''), 60), '')) AS subtitle,
      '#/accounting/journal?entry=' || je.id::text AS route,
      CASE WHEN v_num IS NOT NULL AND je.no = v_num THEN 0 ELSE 2 END AS rank
    FROM app.journal_entries je
    WHERE v_can_acct AND (v_prefix IS NULL OR v_prefix = 'journal_entry')
      AND je.company_id = c
      AND (app_private.can('accounting.rules.manage', je.branch_id) OR app_private.can('reports.finance', je.branch_id))
      AND (
        (v_num IS NOT NULL AND je.no = v_num)
        OR app_private.norm_search(coalesce(je.description, '')) LIKE '%' || q || '%'
      )
    ORDER BY rank ASC, je.entry_date DESC, je.no DESC NULLS LAST
    LIMIT 4
  ),
  -- 9. دليل الحسابات
  res_accounts AS (
    SELECT a.id, 'account'::text AS kind,
      a.name AS title,
      a.code AS subtitle,
      '#/accounting/accounts'::text AS route,
      CASE
        WHEN a.code = q_raw THEN 0
        WHEN a.code LIKE q || '%' OR app_private.norm_search(a.name) LIKE q || '%' THEN 1
        ELSE 2
      END AS rank
    FROM app.accounts a
    WHERE v_can_acct AND (v_prefix IS NULL)
      AND a.company_id = c
      AND (
        a.code LIKE q || '%'
        OR app_private.norm_search(a.name) LIKE '%' || q || '%'
      )
    ORDER BY rank ASC, a.code ASC
    LIMIT 5
  ),
  -- 10. الأوراق المالية والشيكات
  res_cheques AS (
    SELECT ch.id, 'cheque'::text AS kind,
      'شيك ' || coalesce(ch.cheque_no, left(ch.id::text, 8)) AS title,
      concat_ws(' · ', NULLIF(left(coalesce(ch.description, ''), 50), ''), to_char(coalesce(ch.amount, 0), 'FM999999990.000'), ch.currency) AS subtitle,
      '#/accounting/cheques'::text AS route,
      CASE WHEN app_private.norm_search(coalesce(ch.cheque_no, '')) = q THEN 0 ELSE 2 END AS rank
    FROM app.cheques ch
    WHERE v_can_cheques AND (v_prefix IS NULL OR v_prefix = 'cheque')
      AND ch.company_id = c
      AND (app_private.can('payments.collect', ch.branch_id) OR app_private.can('payments.disburse', ch.branch_id) OR app_private.can('reports.finance', ch.branch_id))
      AND (
        app_private.norm_search(coalesce(ch.cheque_no, '')) LIKE '%' || q || '%'
        OR app_private.norm_search(coalesce(ch.description, '')) LIKE '%' || q || '%'
      )
    ORDER BY rank ASC, ch.due_date DESC NULLS LAST
    LIMIT 4
  ),
  combined AS (
    SELECT * FROM res_products
    UNION ALL SELECT * FROM res_parties
    UNION ALL SELECT * FROM res_sales
    UNION ALL SELECT * FROM res_orders
    UNION ALL SELECT * FROM res_store_orders
    UNION ALL SELECT * FROM res_purchase_inv
    UNION ALL SELECT * FROM res_purchase_ord
    UNION ALL SELECT * FROM res_journal
    UNION ALL SELECT * FROM res_accounts
    UNION ALL SELECT * FROM res_cheques
  )
  SELECT cb.id, cb.kind, cb.title, cb.subtitle, cb.route, cb.rank
  FROM combined cb
  ORDER BY cb.rank ASC, cb.kind ASC, cb.id ASC
  LIMIT 31;
END $$;

GRANT EXECUTE ON FUNCTION app.global_search(text, uuid) TO qayd_app;
