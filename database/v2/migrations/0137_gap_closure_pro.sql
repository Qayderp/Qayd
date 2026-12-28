-- المرحلة 4.5 (الترحيل 0137): إغلاق الفجوات وتفعيل الضوابط الحقيقية مقارنةً بالمرجع (Gates ERP 2026)
-- 1) تفعيل إلزامية مركز التكلفة (require_cost_center) فعلياً عند ترحيل سطور القيود (app.journal_lines)
-- 2) تفعيل منع البيع أقل من التكلفة (prevent_below_cost) فعلياً عند ترحيل فواتير البيع (app.sales_invoices)
-- 3) تقارير جديدة: ربحية الأصناف والأكثر/الأقل حركة، كشف حساب العميل/المورد بالأصناف،
--    الحركة التفصيلية للفواتير والتحصيلات والمتأخرات، دفتر اليومية المخصّص، والمركز المالي المقارن (سنتان).
SET LOCAL ROLE qayd_owner;

-- =============================================================================
-- 1) تفعيل إلزامية مركز التكلفة فعلياً عند إدراج أي سطر قيد محاسبي
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.enforce_account_cost_center() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE v_req boolean;
BEGIN
  SELECT a.require_cost_center INTO v_req
  FROM app.accounts a
  WHERE a.company_id = NEW.company_id AND a.id = NEW.account_id;
  IF coalesce(v_req, false) AND NEW.cost_center_id IS NULL THEN
    RAISE EXCEPTION 'cost center is required for this account'
      USING ERRCODE = 'QDVAL', DETAIL = 'COST_CENTER_REQUIRED';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS t06_enforce_cost_center ON app.journal_lines;
CREATE TRIGGER t06_enforce_cost_center
  BEFORE INSERT ON app.journal_lines
  FOR EACH ROW EXECUTE FUNCTION app_private.enforce_account_cost_center();

-- =============================================================================
-- 2) تفعيل منع البيع بأقل من التكلفة فعلياً عند ترحيل فواتير البيع
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.enforce_invoice_controls() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE v_block boolean;
BEGIN
  IF NEW.status = 'posted' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'posted') THEN
    SELECT p.prevent_below_cost INTO v_block
    FROM app.invoice_control_policies p
    WHERE p.company_id = NEW.company_id;
    IF coalesce(v_block, false) AND NEW.total < NEW.cost THEN
      RAISE EXCEPTION 'selling below cost is blocked by invoice controls policy'
        USING ERRCODE = 'QDSTA', DETAIL = 'BELOW_COST';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS t06_enforce_invoice_controls ON app.sales_invoices;
CREATE TRIGGER t06_enforce_invoice_controls
  BEFORE INSERT OR UPDATE OF status ON app.sales_invoices
  FOR EACH ROW EXECUTE FUNCTION app_private.enforce_invoice_controls();

-- =============================================================================
-- 3) تقرير ربحية الأصناف والأصناف الأكثر/الأقل حركة (Item Profitability & Movers)
-- =============================================================================
CREATE FUNCTION app.report_item_profitability(
  p_from date, p_to date, p_branch uuid, p_sort text, p_after uuid
) RETURNS TABLE (
  id uuid, variant_id uuid, product_name text, variant_label text, sku text,
  qty_sold numeric(14,3), total_sales numeric(18,3), total_cost numeric(18,3),
  gross_profit numeric(18,3), margin_pct numeric(10,2), invoice_count integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, date_trunc('year', current_date)::date);
  v_to date := coalesce(p_to, current_date);
  v_sort text := coalesce(NULLIF(p_sort, ''), 'profit_desc');
BEGIN
  IF NOT app_private.can('sales.view') THEN PERFORM app_private.require_any('reports.finance'); END IF;
  RETURN QUERY
  WITH agg AS (
    SELECT
      sil.variant_id,
      pr.name AS product_name,
      coalesce(pv.label, '') AS variant_label,
      coalesce(pv.sku, '') AS sku,
      sum(sil.base_qty)::numeric(14,3) AS qty_sold,
      sum(sil.net)::numeric(18,3) AS total_sales,
      sum(sil.cost)::numeric(18,3) AS total_cost,
      (sum(sil.net) - sum(sil.cost))::numeric(18,3) AS gross_profit,
      CASE WHEN sum(sil.net) > 0 THEN round(((sum(sil.net) - sum(sil.cost)) / sum(sil.net)) * 100, 2) ELSE 0 END::numeric(10,2) AS margin_pct,
      count(DISTINCT sil.invoice_id)::integer AS invoice_count
    FROM app.sales_invoice_lines sil
    JOIN app.sales_invoices si ON si.company_id = c AND si.id = sil.invoice_id
    JOIN app.product_variants pv ON pv.company_id = c AND pv.id = sil.variant_id
    JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
    WHERE sil.company_id = c AND si.status = 'posted'
      AND si.doc_date >= v_from AND si.doc_date <= v_to
      AND (p_branch IS NULL OR si.branch_id = p_branch)
    GROUP BY sil.variant_id, pr.name, pv.label, pv.sku
  )
  SELECT a.variant_id, a.variant_id, a.product_name, a.variant_label, a.sku,
         a.qty_sold, a.total_sales, a.total_cost, a.gross_profit, a.margin_pct, a.invoice_count
  FROM agg a
  WHERE (p_after IS NULL OR a.variant_id > p_after)
  ORDER BY
    CASE WHEN v_sort = 'profit_desc' THEN a.gross_profit END DESC,
    CASE WHEN v_sort = 'profit_asc'  THEN a.gross_profit END ASC,
    CASE WHEN v_sort = 'qty_desc'    THEN a.qty_sold END DESC,
    CASE WHEN v_sort = 'qty_asc'     THEN a.qty_sold END ASC,
    a.variant_id
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_item_profitability(date, date, uuid, text, uuid) TO qayd_app;

-- =============================================================================
-- 4) تقرير كشف حساب العميل / المورد بالأصناف (Party Statement by Items)
-- =============================================================================
CREATE FUNCTION app.report_party_items(
  p_party uuid, p_from date, p_to date, p_after uuid
) RETURNS TABLE (
  id uuid, doc_kind text, doc_no text, doc_date date,
  product_name text, variant_label text, qty numeric(14,3),
  unit_price numeric(18,3), line_total numeric(18,3)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, date_trunc('year', current_date)::date);
  v_to date := coalesce(p_to, current_date);
BEGIN
  IF NOT app_private.can('sales.view') THEN PERFORM app_private.require_any('reports.finance'); END IF;
  RETURN QUERY
  SELECT
    app_private.new_id(),
    'sale'::text,
    coalesce(si.year::text || '-' || si.no::text, 'INV'),
    si.doc_date,
    pr.name,
    coalesce(pv.label, ''),
    sil.qty,
    sil.price,
    sil.net
  FROM app.sales_invoice_lines sil
  JOIN app.sales_invoices si ON si.company_id = c AND si.id = sil.invoice_id
  JOIN app.product_variants pv ON pv.company_id = c AND pv.id = sil.variant_id
  JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
  WHERE sil.company_id = c AND si.status = 'posted'
    AND (p_party IS NULL OR si.customer_id = p_party)
    AND si.doc_date >= v_from AND si.doc_date <= v_to
  UNION ALL
  SELECT
    app_private.new_id(),
    'purchase'::text,
    coalesce(pi.year::text || '-' || pi.no::text, 'PUR'),
    pi.doc_date,
    pr.name,
    coalesce(pv.label, ''),
    pil.qty,
    pil.price,
    pil.value_base
  FROM app.purchase_invoice_lines pil
  JOIN app.purchase_invoices pi ON pi.company_id = c AND pi.id = pil.invoice_id
  JOIN app.product_variants pv ON pv.company_id = c AND pv.id = pil.variant_id
  JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
  WHERE pil.company_id = c AND pi.status = 'posted'
    AND (p_party IS NULL OR pi.supplier_id = p_party)
    AND pi.doc_date >= v_from AND pi.doc_date <= v_to
  ORDER BY 4 DESC, 3 DESC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_party_items(uuid, date, date, uuid) TO qayd_app;

-- =============================================================================
-- 5) تقرير الحركة التفصيلية للفواتير والتحصيلات والمتأخرات (Invoice Details & Collections)
-- =============================================================================
CREATE FUNCTION app.report_invoice_details(
  p_from date, p_to date, p_branch uuid, p_customer uuid, p_pay_status text, p_after uuid
) RETURNS TABLE (
  id uuid, invoice_no text, doc_date date, due_date date, customer_name text,
  total numeric(18,3), paid_amount numeric(18,3), remaining_amount numeric(18,3),
  payment_status text, days_overdue integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, date_trunc('year', current_date)::date);
  v_to date := coalesce(p_to, current_date);
BEGIN
  IF NOT app_private.can('sales.view') THEN PERFORM app_private.require_any('reports.finance'); END IF;
  RETURN QUERY
  WITH rows AS (
    SELECT
      si.id,
      coalesce(si.year::text || '-' || si.no::text, 'INV') AS invoice_no,
      si.doc_date,
      si.due_date,
      coalesce(pt.name, 'عميل نقدي') AS customer_name,
      si.total,
      GREATEST(0, si.cash + si.card + coalesce((
        SELECT sum(oi.original - oi.open)
        FROM app.open_items oi
        WHERE oi.company_id = c AND oi.source_id = si.id AND oi.side = 'debit'
      ), 0))::numeric(18,3) AS paid_amount,
      GREATEST(0, coalesce((
        SELECT sum(oi.open)
        FROM app.open_items oi
        WHERE oi.company_id = c AND oi.source_id = si.id AND oi.side = 'debit'
      ), si.credit))::numeric(18,3) AS remaining_amount
    FROM app.sales_invoices si
    LEFT JOIN app.parties pt ON pt.company_id = c AND pt.id = si.customer_id
    WHERE si.company_id = c AND si.status = 'posted'
      AND si.doc_date >= v_from AND si.doc_date <= v_to
      AND (p_branch IS NULL OR si.branch_id = p_branch)
      AND (p_customer IS NULL OR si.customer_id = p_customer)
  ),
  labeled AS (
    SELECT r.*,
      CASE
        WHEN r.remaining_amount <= 0 THEN 'paid'
        WHEN r.due_date IS NOT NULL AND r.due_date < current_date THEN 'overdue'
        WHEN r.paid_amount > 0 THEN 'partial'
        ELSE 'unpaid'
      END AS payment_status,
      CASE
        WHEN r.remaining_amount > 0 AND r.due_date IS NOT NULL AND r.due_date < current_date
        THEN (current_date - r.due_date)::integer ELSE 0
      END AS days_overdue
    FROM rows r
  )
  SELECT l.id, l.invoice_no, l.doc_date, l.due_date, l.customer_name,
         l.total, l.paid_amount, l.remaining_amount, l.payment_status, l.days_overdue
  FROM labeled l
  WHERE (p_pay_status IS NULL OR p_pay_status = '' OR l.payment_status = p_pay_status)
    AND (p_after IS NULL OR l.id > p_after)
  ORDER BY l.doc_date DESC, l.id DESC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_invoice_details(date, date, uuid, uuid, text, uuid) TO qayd_app;

-- =============================================================================
-- 6) تقرير دفتر اليومية المخصّص (Journal Book Report)
-- =============================================================================
CREATE FUNCTION app.report_journal_book(
  p_from date, p_to date, p_branch uuid, p_min_amount text, p_q text, p_after uuid
) RETURNS TABLE (
  id uuid, entry_id uuid, entry_no text, doc_date date, source_type text,
  account_code text, account_name text, description text,
  debit numeric(18,3), credit numeric(18,3), cost_center_name text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, date_trunc('month', current_date)::date);
  v_to date := coalesce(p_to, current_date);
  v_min numeric(18,3) := CASE WHEN p_min_amount ~ '^[0-9]+(\.[0-9]+)?$' THEN p_min_amount::numeric(18,3) ELSE 0 END;
BEGIN
  PERFORM app_private.require_any('reports.finance');
  RETURN QUERY
  SELECT
    app_private.new_id(),
    je.id,
    coalesce(je.year::text || '-' || je.no::text, 'JE'),
    je.entry_date,
    coalesce(je.source_type, je.kind, 'manual'),
    a.code,
    a.name,
    coalesce(jl.memo, je.description, ''),
    CASE WHEN jl.amount > 0 THEN jl.amount ELSE 0 END::numeric(18,3),
    CASE WHEN jl.amount < 0 THEN abs(jl.amount) ELSE 0 END::numeric(18,3),
    coalesce(cc.name, '')
  FROM app.journal_entries je
  JOIN app.journal_lines jl ON jl.company_id = c AND jl.entry_id = je.id
  JOIN app.accounts a ON a.company_id = c AND a.id = jl.account_id
  LEFT JOIN app.cost_centers cc ON cc.company_id = c AND cc.id = jl.cost_center_id
  WHERE je.company_id = c
    AND je.entry_date >= v_from AND je.entry_date <= v_to
    AND (p_branch IS NULL OR je.branch_id = p_branch)
    AND abs(jl.amount) >= v_min
    AND (p_q IS NULL OR p_q = '' OR coalesce(jl.memo, je.description, '') ILIKE '%' || p_q || '%' OR a.name ILIKE '%' || p_q || '%')
    AND (p_after IS NULL OR je.id > p_after)
  ORDER BY je.entry_date DESC, je.no DESC, jl.line_no ASC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_journal_book(date, date, uuid, text, text, uuid) TO qayd_app;

-- =============================================================================
-- 7) قائمة المركز المالي المقارنة بين سنتين (Two-Year Comparative Balance Sheet)
-- =============================================================================
CREATE FUNCTION app.report_balance_sheet_comparative(
  p_as_of date, p_prev_as_of date, p_after uuid
) RETURNS TABLE (
  id uuid, account_code text, account_name text, kind text,
  current_balance numeric(18,3), prev_balance numeric(18,3),
  variance numeric(18,3), variance_pct numeric(10,2)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_cur date := coalesce(p_as_of, current_date);
  v_prv date := coalesce(p_prev_as_of, (v_cur - interval '1 year')::date);
BEGIN
  PERFORM app_private.require_any('reports.finance');
  RETURN QUERY
  WITH bals AS (
    SELECT
      a.id, a.code, a.name, a.type AS kind,
      coalesce(sum(CASE WHEN je.entry_date <= v_cur THEN jl.amount ELSE 0 END), 0)::numeric(18,3) AS raw_cur,
      coalesce(sum(CASE WHEN je.entry_date <= v_prv THEN jl.amount ELSE 0 END), 0)::numeric(18,3) AS raw_prv
    FROM app.accounts a
    LEFT JOIN app.journal_lines jl ON jl.company_id = c AND jl.account_id = a.id
    LEFT JOIN app.journal_entries je ON je.company_id = c AND je.id = jl.entry_id
    WHERE a.company_id = c AND a.is_posting = true AND a.type IN ('asset', 'liability', 'equity')
    GROUP BY a.id, a.code, a.name, a.type
  ),
  signed_b AS (
    SELECT b.id, b.code, b.name, b.kind,
      CASE WHEN b.kind = 'asset' THEN b.raw_cur ELSE -b.raw_cur END AS cur_bal,
      CASE WHEN b.kind = 'asset' THEN b.raw_prv ELSE -b.raw_prv END AS prv_bal
    FROM bals b
    WHERE b.raw_cur <> 0 OR b.raw_prv <> 0
  )
  SELECT
    s.id, s.code, s.name, s.kind,
    s.cur_bal::numeric(18,3),
    s.prv_bal::numeric(18,3),
    (s.cur_bal - s.prv_bal)::numeric(18,3),
    CASE WHEN s.prv_bal <> 0 THEN round(((s.cur_bal - s.prv_bal) / abs(s.prv_bal)) * 100, 2) ELSE 0 END::numeric(10,2)
  FROM signed_b s
  WHERE (p_after IS NULL OR s.id > p_after)
  ORDER BY s.code ASC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_balance_sheet_comparative(date, date, uuid) TO qayd_app;
