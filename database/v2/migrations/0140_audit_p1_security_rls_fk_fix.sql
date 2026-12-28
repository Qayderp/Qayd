SET LOCAL ROLE qayd_owner;

-- ============================================================================
-- 0140_audit_p1_security_rls_fk_fix.sql
-- الدفعة 1 (P1): إصلاحات الأمان، توحيد سياسات RLS مع InitPlan، ومنع CASCADE
--   1. AUD-P1-01: فرض فحص الصلاحية داخل app.read_invoice_controls()
--   2. AUD-P1-02: تقييد entity_type في app_private.do_accounting_record_cancellation
--   3. AUD-P1-03 + Speed-Engineer: توحيد سياسات RLS للـ 10 جداول الجديدة
--      (tenant + TO qayd_app, qayd_owner + (SELECT app.company_id()) InitPlan)
--   4. AUD-P1-04: تحويل bom_components FK من ON DELETE CASCADE إلى ON DELETE RESTRICT
-- ============================================================================

-- 1) AUD-P1-01: فرض فحص الصلاحية داخل app.read_invoice_controls()
CREATE OR REPLACE FUNCTION app.read_invoice_controls()
RETURNS TABLE (
  prevent_below_cost boolean, allow_negative_stock boolean,
  allow_line_warehouse boolean, require_payment_on_cash boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT app_private.has_any_scope('{sales.view,settings.manage}') THEN
    PERFORM app_private.require_any('sales.view');
  END IF;
  RETURN QUERY
  SELECT
    coalesce(p.prevent_below_cost, true),
    coalesce(p.allow_negative_stock, false),
    coalesce(p.allow_line_warehouse, true),
    coalesce(p.require_payment_on_cash, true)
  FROM (SELECT 1) one
  LEFT JOIN app.invoice_control_policies p ON p.company_id = c;
END $$;
GRANT EXECUTE ON FUNCTION app.read_invoice_controls() TO qayd_app;

-- 2) AUD-P1-02: قائمة مسموحة صارمة لحقل entity_type في تسجيل العمليات الملغاة
CREATE OR REPLACE FUNCTION app_private.do_accounting_record_cancellation(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := app_private.new_id();
  v_entity_type text := coalesce(NULLIF(btrim(p ->> 'entity_type'), ''), 'operation');
BEGIN
  PERFORM app_private.require_any('journal.post');
  IF v_entity_type NOT IN (
    'operation', 'journal_entry', 'voucher', 'cheque',
    'sales_invoice', 'purchase_invoice', 'payment', 'expense',
    'payroll_run', 'stock_document', 'commercial_doc', 'bom_order'
  ) THEN
    PERFORM app_private.invalid('entity_type');
  END IF;

  INSERT INTO app.cancelled_operations (company_id, id, entity_type, entity_id, reference_no, description, amount, snapshot, cancelled_by)
  VALUES (
    c, v_id,
    v_entity_type,
    NULLIF(p ->> 'entity_id', '')::uuid,
    NULLIF(btrim(coalesce(p ->> 'reference_no', '')), ''),
    coalesce(NULLIF(btrim(p ->> 'description'), ''), 'عملية ملغاة'),
    coalesce((p ->> 'amount')::numeric(18,3), 0),
    coalesce(p -> 'snapshot', '{}'::jsonb),
    app.user_id()
  );
  PERFORM app_private.record_company_event(c, app.user_id(), 'operation_cancelled', v_id);
  RETURN app_private.res('cancelled_operation', v_id, 1);
END $$;

-- 3) AUD-P1-03 + Speed-Engineer RLS InitPlan: توحيد سياسات RLS للـ 10 جداول الجديدة
DO $$
DECLARE
  t text;
  tbls text[] := ARRAY[
    'account_budgets',
    'bom_components',
    'bom_orders',
    'bom_recipes',
    'cancelled_operations',
    'cheques',
    'commercial_docs',
    'invoice_control_policies',
    'journal_reviews',
    'rep_targets'
  ];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON app.%I', t || '_tenant', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant ON app.%I', t);
    EXECUTE format(
      'CREATE POLICY tenant ON app.%I FOR ALL TO qayd_app, qayd_owner USING (company_id = (SELECT app.company_id())) WITH CHECK (company_id = (SELECT app.company_id()))',
      t
    );
  END LOOP;
END $$;

-- 4) AUD-P1-04: استبدال ON DELETE CASCADE بـ ON DELETE RESTRICT على app.bom_components
ALTER TABLE app.bom_components
  DROP CONSTRAINT IF EXISTS bom_components_company_id_recipe_id_fkey;
ALTER TABLE app.bom_components
  ADD CONSTRAINT bom_components_company_id_recipe_id_fkey
  FOREIGN KEY (company_id, recipe_id)
  REFERENCES app.bom_recipes (company_id, id)
  ON DELETE RESTRICT ON UPDATE RESTRICT;
