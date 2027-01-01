-- الدفعة 28b (الترحيل 0166): إصلاح دالة فتح وردية الكاشير app_private.do_pos_open_shift
-- استعادة العقد الصحيح من 0096_pos_shifts.sql (openingCount، pos_denominations، pos_shift_cap،
-- pos_drawer_of، pos.shift.open، lock_period_shared، فحص APPROVAL_REQUIRED)
-- مع الإبقاء على حفظ opening_difference_entry_id المضاف في 0156_audit_p0_fixes.sql.
SET LOCAL ROLE qayd_owner;

CREATE OR REPLACE FUNCTION app_private.do_pos_open_shift(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  u uuid := app.user_id();
  v_reg uuid := app_private.pos_register_arg(p);
  r app.pos_registers;
  d app.treasuries;
  prev app.pos_shifts;
  v_count numeric(18,3);
  v_denoms jsonb;
  v_book numeric(18,3);
  v_diff numeric(18,3);
  v_tok uuid;
  v_approver uuid;
  v_id uuid := app_private.new_id();
  v_date date := app_private.op_date(p_op);
  v_no bigint;
  v_con text;
  v_diff_entry uuid;
BEGIN
  r := app_private.pos_register_row(v_reg);
  PERFORM app_private.require('pos.shift.open', r.branch_id, NULL, r.id);
  d := app_private.pos_drawer_of(r.id);
  v_count := app_private.parse_amount(p -> 'openingCount', 'openingCount');
  v_denoms := app_private.pos_denominations(p -> 'denominations', v_count);
  PERFORM app_private.lock_period_shared(c);
  PERFORM 1 FROM app.treasuries x WHERE x.company_id = c AND x.id = d.id FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM app.pos_shifts x WHERE x.company_id = c AND x.register_id = r.id AND x.status <> 'closed') THEN
    RAISE EXCEPTION 'shift already open on register' USING ERRCODE = 'QDSTA', DETAIL = 'SHIFT_ALREADY_OPEN';
  END IF;
  IF EXISTS (SELECT 1 FROM app.pos_shifts x WHERE x.company_id = c AND x.opened_by = u AND x.status <> 'closed') THEN
    RAISE EXCEPTION 'cashier has an open shift' USING ERRCODE = 'QDSTA', DETAIL = 'CASHIER_HAS_SHIFT';
  END IF;
  prev := app_private.pos_last_closed(r.id);
  v_book := app_private.pos_drawer_book(d.id);
  v_diff := v_count - v_book;
  IF v_diff <> 0 AND abs(v_diff) > app_private.pos_shift_cap(r.branch_id, r.id)
     AND (app_private.pos_policy_for(u, r.id, 'close_difference')).mode <> 'allow' THEN
    IF p -> 'approval' IS NULL OR jsonb_typeof(p -> 'approval') = 'null' THEN
      RAISE EXCEPTION 'approval required' USING ERRCODE = 'QDSTA', DETAIL = 'APPROVAL_REQUIRED';
    END IF;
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
