-- Batch 1 (P0 Audit Remediation):
-- 1) BOM disassembly IAS 2 proportional cost allocation (weighted by component moving-average unit cost * qty, fallback to qty).
-- 2) POS shifts: persist opening_difference_entry_id & close_difference_entry_id and expose them in pos_shift_json().
-- 3) app.read_journal_entry: include reversed_by, reversed_by_number, and reverses_number directly to eliminate 100-row day lookup truncation.
SET LOCAL ROLE qayd_owner;

-- ============================================================================
-- 1. BOM Disassembly — IAS 2 Proportional Cost Allocation (replaces equal split)
-- ============================================================================
CREATE OR REPLACE FUNCTION app_private.do_bom_execute(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_br uuid := (p ->> 'branch')::uuid;
  v_wh uuid := (p ->> 'warehouse')::uuid;
  v_rec_id uuid := (p ->> 'recipe')::uuid;
  v_mode text := coalesce(p ->> 'mode', 'assemble');
  v_qty numeric(14,3) := (p ->> 'qty')::numeric;
  v_date date := coalesce(NULLIF(p ->> 'date', '')::date, app_private.op_date(p_op));
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  rec record;
  comp record;
  v_doc_out uuid := app_private.new_id();
  v_doc_in uuid := app_private.new_id();
  v_out_lines jsonb := '[]'::jsonb;
  v_in_lines jsonb := '[]'::jsonb;
  v_out_res jsonb;
  v_req numeric(14,3);
  v_total_cost numeric(18,3) := 0;
  v_comp_cnt integer := 0;
  v_idx integer := 0;
  v_alloc numeric(18,3) := 0;
  v_part numeric(18,3);
  v_total_cost_weight numeric(24,6) := 0;
  v_total_qty_weight numeric(24,6) := 0;
  v_use_cost_weight boolean := false;
  v_weight numeric(24,6);
  v_ord_id uuid := app_private.new_id();
  v_fin_qty numeric(14,3);
BEGIN
  PERFORM app_private.require_actor('inventory.adjust', v_br);
  SELECT * INTO rec FROM app.bom_recipes r WHERE r.company_id = c AND r.id = v_rec_id AND r.status = 'active';
  IF rec.id IS NULL THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF v_mode NOT IN ('assemble', 'disassemble') OR v_qty IS NULL OR v_qty <= 0 THEN PERFORM app_private.invalid('qty'); END IF;

  v_fin_qty := round(v_qty * rec.output_qty, 3);

  IF v_mode = 'assemble' THEN
    -- خصم المكونات بمتوسط تكلفتها المتحرك عبر stock_apply، ثم إضافة المنتج التام بإجمالي التكلفة
    FOR comp IN SELECT * FROM app.bom_components bc WHERE bc.company_id = c AND bc.recipe_id = rec.id ORDER BY bc.line_no LOOP
      v_req := round(comp.qty * v_qty, 3);
      v_out_lines := v_out_lines || jsonb_build_object('warehouse', v_wh, 'variant', comp.component_variant_id, 'qty', -v_req);
    END LOOP;
    v_out_res := app_private.stock_apply(v_doc_out, 'production_consume', false, v_out_lines);
    PERFORM app_private.stock_document(v_doc_out, 'production_consume', v_br, p_op, NULL);

    SELECT coalesce(sum(abs((x ->> 'value')::numeric)), 0)::numeric(18,3) INTO v_total_cost
    FROM jsonb_array_elements(v_out_res) x;

    v_in_lines := jsonb_build_array(jsonb_build_object('warehouse', v_wh, 'variant', rec.finished_variant_id, 'qty', v_fin_qty, 'value', v_total_cost));
    PERFORM app_private.stock_apply(v_doc_in, 'production_output', false, v_in_lines);
    PERFORM app_private.stock_document(v_doc_in, 'production_output', v_br, p_op, NULL);
  ELSE
    -- تفكيك وفق IAS 2: خصم المنتج التام وتوزيع تكلفته نسبياً حسب (الكمية × متوسط التكلفة المتحرك للمكوّن)،
    -- مع الرجوع للتوزيع النسبي حسب الكمية فقط إذا انعدمت التكاليف المرجعية لجميع المكونات، وحفظ الإجمالي بدقة 0.001.
    v_out_lines := jsonb_build_array(jsonb_build_object('warehouse', v_wh, 'variant', rec.finished_variant_id, 'qty', -v_fin_qty));
    v_out_res := app_private.stock_apply(v_doc_out, 'production_consume', false, v_out_lines);
    PERFORM app_private.stock_document(v_doc_out, 'production_consume', v_br, p_op, NULL);

    SELECT coalesce(sum(abs((x ->> 'value')::numeric)), 0)::numeric(18,3) INTO v_total_cost
    FROM jsonb_array_elements(v_out_res) x;

    WITH comp_weights AS (
      SELECT
        bc.line_no,
        bc.component_variant_id,
        round(bc.qty * v_qty, 3) AS req_qty,
        coalesce(
          NULLIF((SELECT CASE WHEN sb.on_hand > 0 THEN sb.value / sb.on_hand ELSE 0 END
                  FROM app.stock_balances sb
                  WHERE sb.company_id = c AND sb.warehouse_id = v_wh AND sb.variant_id = bc.component_variant_id), 0),
          NULLIF((SELECT CASE WHEN sum(sb.on_hand) > 0 THEN sum(sb.value) / sum(sb.on_hand) ELSE 0 END
                  FROM app.stock_balances sb
                  WHERE sb.company_id = c AND sb.variant_id = bc.component_variant_id), 0),
          0
        ) AS unit_cost
      FROM app.bom_components bc
      WHERE bc.company_id = c AND bc.recipe_id = rec.id
    )
    SELECT
      count(*),
      coalesce(sum(req_qty * unit_cost), 0),
      coalesce(sum(req_qty), 0)
    INTO v_comp_cnt, v_total_cost_weight, v_total_qty_weight
    FROM comp_weights;

    v_use_cost_weight := v_total_cost_weight > 0;

    FOR comp IN
      SELECT
        bc.line_no,
        bc.component_variant_id,
        round(bc.qty * v_qty, 3) AS req_qty,
        coalesce(
          NULLIF((SELECT CASE WHEN sb.on_hand > 0 THEN sb.value / sb.on_hand ELSE 0 END
                  FROM app.stock_balances sb
                  WHERE sb.company_id = c AND sb.warehouse_id = v_wh AND sb.variant_id = bc.component_variant_id), 0),
          NULLIF((SELECT CASE WHEN sum(sb.on_hand) > 0 THEN sum(sb.value) / sum(sb.on_hand) ELSE 0 END
                  FROM app.stock_balances sb
                  WHERE sb.company_id = c AND sb.variant_id = bc.component_variant_id), 0),
          0
        ) AS unit_cost
      FROM app.bom_components bc
      WHERE bc.company_id = c AND bc.recipe_id = rec.id
      ORDER BY bc.line_no
    LOOP
      v_idx := v_idx + 1;
      v_req := comp.req_qty;
      IF v_idx = v_comp_cnt THEN
        v_part := GREATEST(0, v_total_cost - v_alloc);
      ELSE
        IF v_use_cost_weight THEN
          v_weight := comp.req_qty * comp.unit_cost;
          v_part := round(v_total_cost * v_weight / v_total_cost_weight, 3);
        ELSIF v_total_qty_weight > 0 THEN
          v_part := round(v_total_cost * comp.req_qty / v_total_qty_weight, 3);
        ELSE
          v_part := round(v_total_cost / GREATEST(1, v_comp_cnt), 3);
        END IF;
        v_part := LEAST(v_part, GREATEST(0, v_total_cost - v_alloc));
        v_alloc := v_alloc + v_part;
      END IF;
      v_in_lines := v_in_lines || jsonb_build_object('warehouse', v_wh, 'variant', comp.component_variant_id, 'qty', v_req, 'value', v_part);
    END LOOP;
    PERFORM app_private.stock_apply(v_doc_in, 'production_output', false, v_in_lines);
    PERFORM app_private.stock_document(v_doc_in, 'production_output', v_br, p_op, NULL);
  END IF;

  INSERT INTO app.bom_orders (company_id, id, branch_id, warehouse_id, recipe_id, mode, qty, total_cost, doc_date, notes, created_by)
  VALUES (c, v_ord_id, v_br, v_wh, rec.id, v_mode, v_qty, v_total_cost, v_date, v_notes, app.user_id());

  PERFORM app_private.record_company_event(c, app.user_id(), 'bom_executed', v_ord_id);
  RETURN jsonb_build_object('type', 'bom_order', 'id', v_ord_id, 'version', 1, 'total_cost', v_total_cost);
END $$;

-- ============================================================================
-- 2. POS Shifts — Persist cash_count_difference entry_id & expose in JSON
-- ============================================================================
ALTER TABLE app.pos_shifts
  ADD COLUMN IF NOT EXISTS opening_difference_entry_id uuid,
  ADD COLUMN IF NOT EXISTS close_difference_entry_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pos_shifts_opening_diff_entry_fkey'
  ) THEN
    ALTER TABLE app.pos_shifts
      ADD CONSTRAINT pos_shifts_opening_diff_entry_fkey
      FOREIGN KEY (company_id, opening_difference_entry_id)
      REFERENCES app.journal_entries (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pos_shifts_close_diff_entry_fkey'
  ) THEN
    ALTER TABLE app.pos_shifts
      ADD CONSTRAINT pos_shifts_close_diff_entry_fkey
      FOREIGN KEY (company_id, close_difference_entry_id)
      REFERENCES app.journal_entries (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS pos_shifts_opening_diff_entry_idx
  ON app.pos_shifts (company_id, opening_difference_entry_id) WHERE opening_difference_entry_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pos_shifts_close_diff_entry_idx
  ON app.pos_shifts (company_id, close_difference_entry_id) WHERE close_difference_entry_id IS NOT NULL;

CREATE OR REPLACE FUNCTION app_private.pos_post_difference_entry(p_op uuid, p_shift uuid, t app.treasuries, p_diff numeric) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
BEGIN
  IF coalesce(p_diff, 0) <> 0 THEN
    RETURN app_private.ledger_post(p_op, 'cash_count_difference', 'pos_shift', p_shift, app_private.op_date(p_op), t.branch_id,
      jsonb_build_object('amount', abs(p_diff)), jsonb_build_object('direction', CASE WHEN p_diff < 0 THEN 'short' ELSE 'over' END),
      app_private.subledger_context(t.id, NULL, NULL));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION app_private.pos_post_difference(p_op uuid, p_shift uuid, t app.treasuries, p_diff numeric) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
BEGIN
  PERFORM app_private.pos_post_difference_entry(p_op, p_shift, t, p_diff);
END $$;

CREATE OR REPLACE FUNCTION app_private.do_pos_open_shift(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  u uuid := app.user_id();
  v_reg uuid := app_private.pos_register_arg(p);
  r app.pos_registers;
  d app.treasuries;
  prev app.pos_shifts;
  v_book numeric(18,3);
  v_count numeric(18,3);
  v_diff numeric(18,3);
  v_denoms jsonb;
  v_thr numeric(18,3);
  v_tok uuid;
  v_approver uuid;
  v_id uuid := app_private.new_id();
  v_date date := app_private.op_date(p_op);
  v_no bigint;
  v_con text;
  v_diff_entry uuid;
BEGIN
  r := app_private.pos_register_row(v_reg);
  PERFORM app_private.require('pos.sell', r.branch_id, NULL, r.id);
  SELECT * INTO d FROM app.treasuries x WHERE x.company_id = c AND x.register_id = r.id AND x.kind = 'drawer' AND x.status = 'active' FOR NO KEY UPDATE;
  IF d.id IS NULL THEN
    PERFORM app_private.invalid_why('register', 'NO_DRAWER', NULL);
  END IF;
  v_count := app_private.parse_amount(p -> 'count', 'count');
  IF v_count < 0 THEN
    PERFORM app_private.invalid('count');
  END IF;
  v_denoms := app_private.pos_parse_denoms(p -> 'denominations', v_count);
  v_book := app_private.pos_drawer_book(d.id);
  v_diff := v_count - v_book;
  prev := app_private.pos_last_closed(r.id);
  SELECT coalesce(x.opening_diff_limit, 0) INTO v_thr FROM app.pos_settings x WHERE x.company_id = c;
  IF abs(v_diff) > coalesce(v_thr, 0) THEN
    v_tok := app_private.consume_approval(p -> 'approval', 'opening_difference', abs(v_diff), app_private.pos_fp_opening(r.id, prev.id, v_count), r.id);
    SELECT x.approved_by INTO v_approver FROM app.pos_approval_tokens x WHERE x.company_id = c AND x.id = v_tok;
  END IF;
  v_no := app_private.next_document_no(r.branch_id, 'pos_shift', extract(year FROM v_date)::int);
  BEGIN
    INSERT INTO app.pos_shifts (company_id, id, register_id, treasury_id, branch_id, year, no, opened_by, opening_book, opening_count, opening_difference,
      previous_shift_id, opening_approval_id, opening_reviewed_by, opening_reviewed_at)
    VALUES (c, v_id, r.id, d.id, r.branch_id, extract(year FROM v_date)::smallint, v_no, u, v_book, v_count, v_diff,
      prev.id, v_tok, v_approver, CASE WHEN v_approver IS NOT NULL THEN now() END);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
    RAISE EXCEPTION 'shift conflict' USING ERRCODE = 'QDSTA',
      DETAIL = CASE v_con WHEN 'pos_shifts_one_per_cashier' THEN 'CASHIER_HAS_SHIFT' ELSE 'SHIFT_ALREADY_OPEN' END;
  END;
  PERFORM app_private.pos_save_counts(v_id, 'open', v_denoms);
  v_diff_entry := app_private.pos_post_difference_entry(p_op, v_id, d, v_diff);
  IF v_diff_entry IS NOT NULL THEN
    UPDATE app.pos_shifts x SET opening_difference_entry_id = v_diff_entry WHERE x.company_id = c AND x.id = v_id;
  END IF;
  PERFORM app_private.record_company_event(c, u, 'pos_shift_opened', v_id);
  RETURN app_private.res('pos_shift', v_id, 1);
END $$;

CREATE OR REPLACE FUNCTION app_private.pos_finalize_shift(p_op uuid, s app.pos_shifts, p_approver uuid, p_token uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  d app.treasuries;
  v_ver integer;
  v_diff_entry uuid;
BEGIN
  SELECT * INTO d FROM app.treasuries x WHERE x.company_id = s.company_id AND x.id = s.treasury_id;
  v_diff_entry := app_private.pos_post_difference_entry(p_op, s.id, d, s.close_difference);
  UPDATE app.pos_shifts x
     SET status = 'closed',
         closed_at = now(),
         approved_by = p_approver,
         close_approval_id = p_token,
         close_difference_entry_id = v_diff_entry
   WHERE x.company_id = s.company_id AND x.id = s.id
   RETURNING x.version INTO v_ver;
  PERFORM app_private.record_company_event(s.company_id, app.user_id(), 'pos_shift_closed', s.id);
  RETURN v_ver;
END $$;

CREATE OR REPLACE FUNCTION app_private.pos_shift_json(s app.pos_shifts, p_supervisor boolean) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
  SELECT jsonb_build_object(
    'id', s.id, 'number', app_private.document_number(s.branch_id, 'pos_shift', s.year, s.no), 'status', s.status, 'version', s.version,
    'register', s.register_id, 'treasury', s.treasury_id,
    'openedBy', jsonb_build_object('id', s.opened_by, 'name', (SELECT u.display_name FROM app.users u WHERE u.id = s.opened_by)),
    'mine', s.opened_by = app.user_id(), 'openedAt', s.opened_at,
    'openingCount', s.opening_count, 'openingBook', s.opening_book, 'openingDifference', s.opening_difference,
    'openingDifferenceEntry', CASE WHEN s.opening_difference <> 0 THEN coalesce(s.opening_difference_entry_id,
      (SELECT e.id FROM app.journal_entries e
        WHERE e.company_id = s.company_id AND e.source_type = 'pos_shift' AND e.source_id = s.id AND e.event_key = 'cash_count_difference'
        ORDER BY e.posted_at ASC LIMIT 1)) END,
    'previousShift', s.previous_shift_id, 'openingReviewed', s.opening_difference = 0 OR s.opening_reviewed_by IS NOT NULL,
    'drops', (SELECT coalesce(sum(m.amount), 0) FROM app.pos_shift_moves m WHERE m.company_id = s.company_id AND m.shift_id = s.id AND m.kind = 'drop'),
    'floats', (SELECT coalesce(sum(m.amount), 0) FROM app.pos_shift_moves m WHERE m.company_id = s.company_id AND m.shift_id = s.id AND m.kind = 'float'),
    'cashSales', 0, 'cashReturns', 0,
    'expected', CASE WHEN s.status <> 'open' THEN s.expected WHEN p_supervisor THEN app_private.pos_drawer_book(s.treasury_id) END,
    'counted', s.closed_count, 'difference', s.close_difference, 'countedAt', s.counted_at, 'closedAt', s.closed_at,
    'closeDifferenceEntry', CASE WHEN coalesce(s.close_difference, 0) <> 0 THEN coalesce(s.close_difference_entry_id,
      (SELECT e.id FROM app.journal_entries e
        WHERE e.company_id = s.company_id AND e.source_type = 'pos_shift' AND e.source_id = s.id AND e.event_key = 'cash_count_difference'
        ORDER BY e.posted_at DESC LIMIT 1)) END,
    'approvedBy', CASE WHEN s.approved_by IS NOT NULL THEN jsonb_build_object('id', s.approved_by, 'name', (SELECT u.display_name FROM app.users u WHERE u.id = s.approved_by)) END)
$$;

-- ============================================================================
-- 3. app.read_journal_entry — Include reversed_by / reversed_by_number / reverses_number
-- ============================================================================
DROP FUNCTION app.read_journal_entry(uuid);

CREATE FUNCTION app.read_journal_entry(p_entry uuid)
RETURNS TABLE (id uuid, book text, kind text, branch_id uuid, year smallint, no bigint, entry_date date, period_id uuid,
  posted_at timestamptz, event_key text, source_type text, source_id uuid, rule_source text, rule_set_id uuid,
  template_key text, template_version smallint, reverses_id uuid, reverses_number text, reversed_by uuid, reversed_by_number text,
  description text, reason text, lines jsonb, number text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_all boolean := false;
  v_branches uuid[];
BEGIN
  IF app_private.can('accounting.rules.manage') THEN
    v_all := true;
  ELSE
    PERFORM app_private.require_any('reports.finance');
    v_all := app_private.scope_is_all('reports.finance');
    IF NOT v_all THEN v_branches := app_private.scope_branches('reports.finance'); END IF;
  END IF;
  RETURN QUERY
  SELECT e.id, e.book, e.kind, e.branch_id, e.year, e.no, e.entry_date, e.period_id, e.posted_at,
         e.event_key, e.source_type, e.source_id, e.rule_source, e.rule_set_id, e.template_key, e.template_version,
         e.reverses_id,
         CASE WHEN o.id IS NOT NULL THEN app_private.document_number(o.branch_id, CASE o.book WHEN 'tax' THEN 'journal_tax' ELSE 'journal' END, o.year, o.no) END,
         r.id,
         CASE WHEN r.id IS NOT NULL THEN app_private.document_number(r.branch_id, CASE r.book WHEN 'tax' THEN 'journal_tax' ELSE 'journal' END, r.year, r.no) END,
         e.description, e.reason,
         (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'line_no', l.line_no, 'account_id', l.account_id, 'amount', l.amount, 'currency', l.currency,
            'amount_tx', l.amount_tx, 'rate', l.rate, 'branch_id', l.branch_id, 'activity_id', l.activity_id,
            'cost_center_id', l.cost_center_id, 'dimension_set_id', l.dimension_set_id, 'warehouse_id', l.warehouse_id,
            'rule_set_version', l.rule_set_version, 'rule_line', l.rule_line, 'memo', l.memo
          ) ORDER BY l.line_no), '[]'::jsonb)
          FROM app.journal_lines l WHERE l.company_id = c AND l.entry_id = e.id),
         app_private.document_number(e.branch_id, CASE e.book WHEN 'tax' THEN 'journal_tax' ELSE 'journal' END, e.year, e.no)
  FROM app.journal_entries e
  LEFT JOIN app.journal_entries o ON o.company_id = c AND o.id = e.reverses_id
  LEFT JOIN app.journal_entries r ON r.company_id = c AND r.reverses_id = e.id
  WHERE e.company_id = c AND e.id = p_entry AND (v_all OR e.branch_id = ANY (v_branches));
END $$;

GRANT EXECUTE ON FUNCTION app.read_journal_entry(uuid) TO qayd_app;
