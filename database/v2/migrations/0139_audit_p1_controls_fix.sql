-- الدفعة 2 من إصلاحات التدقيق الجنائي (P1-1, P1-2, P1-3):
-- 1) P1-1: تفعيل منع البيع بأقل من التكلفة على مستوى كل سطر في app.sales_invoice_lines (مع احتساب خصم الرأس).
-- 2) P1-2: التحقق من ملكية كل variant_id للشركة الحالية داخل app_private.do_sales_save قبل حفظ المسودة.
-- 3) P1-3: فحص إلزامية مركز التكلفة (require_cost_center) في app_private.do_journal_post قبل بوابة الاعتمادات.
SET LOCAL ROLE qayd_owner;

-- =============================================================================
-- 1) P1-1: منع البيع بأقل من التكلفة على مستوى كل سطر فاتورة
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.enforce_invoice_line_controls() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_block boolean;
  v_disc_pct numeric;
  v_eff_net numeric;
BEGIN
  SELECT p.prevent_below_cost INTO v_block
  FROM app.invoice_control_policies p
  WHERE p.company_id = NEW.company_id;
  IF coalesce(v_block, false) THEN
    SELECT coalesce(i.discount_pct, 0) INTO v_disc_pct
    FROM app.sales_invoices i
    WHERE i.company_id = NEW.company_id AND i.id = NEW.invoice_id;
    v_eff_net := round(NEW.net * (1 - coalesce(v_disc_pct, 0) / 100.0), 3);
    IF v_eff_net < NEW.cost THEN
      RAISE EXCEPTION 'selling below cost is blocked by invoice controls policy'
        USING ERRCODE = 'QDSTA', DETAIL = 'BELOW_COST';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS t06_enforce_invoice_line_controls ON app.sales_invoice_lines;
CREATE TRIGGER t06_enforce_invoice_line_controls
  BEFORE INSERT ON app.sales_invoice_lines
  FOR EACH ROW EXECUTE FUNCTION app_private.enforce_invoice_line_controls();

-- =============================================================================
-- 2) P1-2: منع قبول variant_id أجنبي (تابع لشركة أخرى أو غير موجود) في sales.save
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.do_sales_save(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  u uuid := app.user_id();
  d app.sales_invoices;
  v_id uuid;
  v_branch uuid;
  v_wh uuid;
  v_cu uuid;
  v_rep uuid;
  v_mk uuid;
  v_date date := app_private.date_arg(p ->> 'date', 'date');
  v_due date := CASE WHEN p ->> 'due_date' IS NULL THEN NULL ELSE app_private.date_arg(p ->> 'due_date', 'due_date') END;
  v_disc numeric := CASE WHEN p ? 'discount' AND jsonb_typeof(p -> 'discount') <> 'null' THEN app_private.pos_pct(p -> 'discount', 'discount') ELSE 0 END;
  v_lines jsonb := app_private.sales_lines_arg(p -> 'lines');
  v_pay jsonb := coalesce(p -> 'pay', '{}');
  v_body jsonb;
  v_ver integer;
BEGIN
  BEGIN
    v_branch := (p ->> 'branch')::uuid;
    v_wh := (p ->> 'warehouse')::uuid;
    v_cu := (p ->> 'customer')::uuid;
    v_rep := (p ->> 'rep')::uuid;
    v_mk := (p ->> 'marketer')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    PERFORM app_private.invalid('invoice');
  END;
  PERFORM app_private.require('sales.create', v_branch);
  IF NOT EXISTS (SELECT 1 FROM app.branch_warehouses x WHERE x.company_id = c AND x.branch_id = v_branch AND x.warehouse_id = v_wh) THEN
    PERFORM app_private.invalid('warehouse');
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_lines) e
    WHERE NOT EXISTS (
      SELECT 1 FROM app.product_variants pv
      WHERE pv.company_id = c AND pv.id = (e ->> 'variant')::uuid
    )
  ) THEN
    PERFORM app_private.invalid('lines');
  END IF;
  IF v_cu IS NOT NULL THEN
    PERFORM app_private.sales_customer(v_cu, 0);
  END IF;
  IF v_due IS NOT NULL AND v_due < v_date THEN
    PERFORM app_private.invalid('due_date');
  END IF;
  IF v_rep IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM app.party_roles x WHERE x.company_id = c AND x.party_id = v_rep AND x.role = 'employee' AND x.status = 'active') THEN
      PERFORM app_private.invalid('rep');
    END IF;
    IF v_rep IS DISTINCT FROM app_private.rep_on(v_cu, v_date) THEN
      PERFORM app_private.require('sales.set_rep', v_branch);
    END IF;
  END IF;
  IF v_mk IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.parties x WHERE x.company_id = c AND x.id = v_mk) THEN
    PERFORM app_private.invalid('marketer');
  END IF;
  PERFORM app_private.sales_office_pay(v_pay, 99999999999.999, v_branch);
  v_body := jsonb_build_object('lines', v_lines, 'pay', v_pay, 'rep_manual', v_rep IS NOT NULL);
  IF p ->> 'invoice' IS NULL THEN
    v_id := app_private.new_id();
    INSERT INTO app.sales_invoices (company_id, id, channel, status, branch_id, warehouse_id, customer_id, sales_rep_id, marketer_id, doc_date, due_date,
      discount_pct, note, body, created_by, updated_by)
    VALUES (c, v_id, 'office', 'draft', v_branch, v_wh, v_cu, coalesce(v_rep, CASE WHEN v_cu IS NOT NULL THEN app_private.rep_on(v_cu, v_date) END), v_mk,
      v_date, v_due, v_disc, nullif(btrim(coalesce(p ->> 'note', '')), ''), v_body, u, u)
    RETURNING version INTO v_ver;
  ELSE
    d := app_private.sales_guard(p ->> 'invoice', coalesce(p -> 'version', 'null'::jsonb), 'sales.create');
    v_id := d.id;
    UPDATE app.sales_invoices x SET branch_id = v_branch, warehouse_id = v_wh, customer_id = v_cu,
      sales_rep_id = coalesce(v_rep, CASE WHEN v_cu IS NOT NULL THEN app_private.rep_on(v_cu, v_date) END), marketer_id = v_mk, doc_date = v_date,
      due_date = v_due, discount_pct = v_disc, note = nullif(btrim(coalesce(p ->> 'note', '')), ''), body = v_body, updated_by = u
    WHERE x.company_id = c AND x.id = d.id RETURNING x.version INTO v_ver;
  END IF;
  PERFORM app_private.record_company_event(c, u, 'sales_invoice_saved', v_id);
  RETURN app_private.res('sales_invoice', v_id, v_ver);
END $$;

-- =============================================================================
-- 3) P1-3: فحص إلزامية مركز التكلفة في do_journal_post قبل بوابة الاعتمادات
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.do_journal_post(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_branch uuid := (p ->> 'branch')::uuid;
  v_branches uuid[] := ARRAY[v_branch];
  v_elem jsonb;
  v_lbr uuid;
  v_lacc uuid;
  v_req_cc boolean;
  v_date date;
  v_id uuid;
  v_amt numeric;
  v_gate jsonb;
BEGIN
  PERFORM app_private.require_actor('journal.post', v_branch);
  IF jsonb_typeof(p -> 'lines') = 'array' THEN
    FOR v_elem IN SELECT jsonb_array_elements(p -> 'lines') LOOP
      IF jsonb_typeof(v_elem) = 'object' AND v_elem ? 'branch' THEN
        BEGIN
          v_lbr := (v_elem ->> 'branch')::uuid;
        EXCEPTION WHEN invalid_text_representation THEN
          PERFORM app_private.invalid('lines');
        END;
        IF v_lbr IS NOT NULL THEN
          PERFORM app_private.require_actor('journal.post', v_lbr);
          IF NOT (v_lbr = ANY (v_branches)) THEN
            v_branches := array_append(v_branches, v_lbr);
          END IF;
        END IF;
      END IF;
      IF jsonb_typeof(v_elem) = 'object' AND v_elem ? 'account' THEN
        BEGIN
          v_lacc := (v_elem ->> 'account')::uuid;
        EXCEPTION WHEN invalid_text_representation THEN
          PERFORM app_private.invalid('lines');
        END;
        IF v_lacc IS NOT NULL THEN
          SELECT a.require_cost_center INTO v_req_cc
          FROM app.accounts a
          WHERE a.company_id = c AND a.id = v_lacc;
          IF coalesce(v_req_cc, false) AND NULLIF(btrim(coalesce(v_elem ->> 'cost_center', '')), '') IS NULL THEN
            RAISE EXCEPTION 'cost center is required for this account'
              USING ERRCODE = 'QDVAL', DETAIL = 'COST_CENTER_REQUIRED';
          END IF;
        END IF;
      END IF;
    END LOOP;
  END IF;
  v_date := app_private.date_arg(p ->> 'date', 'date');
  PERFORM app_private.lock_period_shared(c);
  PERFORM app_private.check_posting_date(c, v_date, 'manual', v_branches);
  BEGIN
    SELECT sum((x ->> 'debit')::numeric) INTO v_amt FROM jsonb_array_elements(p -> 'lines') x WHERE x ? 'debit';
  EXCEPTION WHEN OTHERS THEN
    v_amt := NULL;
  END;
  v_gate := app_private.approval_gate(p_op, 'journal.post', p, v_amt, v_branch);
  IF v_gate IS NOT NULL THEN
    RETURN v_gate;
  END IF;
  v_id := app_private.ledger_manual(p_op, v_branch, v_date, p -> 'lines', p ->> 'description', p ->> 'reason');
  PERFORM app_private.record_company_event(c, app.user_id(), 'journal_posted', v_id);
  RETURN app_private.res('journal_entry', v_id, 1);
END $$;
