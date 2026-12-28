-- الدفعة 1 من إصلاحات التدقيق الجنائي (P0-1, P0-2, P2-1):
-- 1) تمرير الطرف الرقابي (party_id) وتحديث الدفاتر المساعدة (party_balances / treasury_balances) في post_cheque_entry.
-- 2) ربط قيود الشيكات بمصدرها (source_type = 'cheque', source_id = ch.id) لدعم التتبع في /journal-sources.
-- 3) إصدار قيد عكسي إلزامي عبر ledger_reverse عند فك التظهير أو ارتجاع أو إلغاء شيك مظهَّر.
SET LOCAL ROLE qayd_owner;

DROP FUNCTION IF EXISTS app_private.post_cheque_entry(
  uuid, uuid, date, uuid, uuid, numeric, uuid, uuid, text, text, uuid, uuid
);

CREATE OR REPLACE FUNCTION app_private.post_cheque_entry(
  p_op uuid, p_branch uuid, p_date date, p_dr_acc uuid, p_cr_acc uuid, p_amt numeric(18,3),
  p_dr_tr uuid, p_cr_tr uuid, p_desc text, p_reason text,
  p_dr_party uuid DEFAULT NULL, p_cr_party uuid DEFAULT NULL,
  p_source_id uuid DEFAULT NULL, p_source_type text DEFAULT 'cheque'
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_cur text;
  v_period uuid;
  v_no bigint;
  v_seq smallint;
  v_entry uuid := app_private.new_id();
  v_dr_ctl text;
  v_cr_ctl text;
  v_dr_party uuid;
  v_cr_party uuid;
  v_lines jsonb;
BEGIN
  PERFORM app_private.lock_period_shared(c);
  v_period := app_private.check_posting_date(c, p_date, 'manual', ARRAY[p_branch]);
  SELECT x.base_currency INTO v_cur FROM app.companies x WHERE x.id = c;

  SELECT a.control_kind INTO v_dr_ctl FROM app.accounts a WHERE a.company_id = c AND a.id = p_dr_acc;
  SELECT a.control_kind INTO v_cr_ctl FROM app.accounts a WHERE a.company_id = c AND a.id = p_cr_acc;

  IF v_dr_ctl IN ('receivable', 'payable', 'custody') THEN
    IF p_dr_party IS NULL THEN PERFORM app_private.invalid('party'); END IF;
    v_dr_party := p_dr_party;
  ELSE
    v_dr_party := NULL;
  END IF;

  IF v_cr_ctl IN ('receivable', 'payable', 'custody') THEN
    IF p_cr_party IS NULL THEN PERFORM app_private.invalid('party'); END IF;
    v_cr_party := p_cr_party;
  ELSE
    v_cr_party := NULL;
  END IF;

  v_lines := jsonb_build_array(
    jsonb_build_object('account_id', p_dr_acc, 'amount', p_amt, 'amount_tx', p_amt, 'currency', v_cur, 'treasury_id', p_dr_tr, 'party_id', v_dr_party),
    jsonb_build_object('account_id', p_cr_acc, 'amount', -p_amt, 'amount_tx', -p_amt, 'currency', v_cur, 'treasury_id', p_cr_tr, 'party_id', v_cr_party)
  );
  PERFORM app_private.lock_subledgers(c, v_cur, v_lines);

  v_no := app_private.next_document_no(p_branch, 'journal', extract(year FROM p_date)::int);
  SELECT coalesce(max(e.entry_seq), 0)::smallint + 1 INTO v_seq
  FROM app.journal_entries e WHERE e.company_id = c AND e.operation_id = p_op;

  INSERT INTO app.journal_entries (
    company_id, id, book, kind, branch_id, year, no, entry_date, period_id,
    actor_id, operation_id, entry_seq, source_type, source_id, description, reason
  ) VALUES (
    c, v_entry, 'main', 'manual', p_branch, extract(year FROM p_date)::smallint, v_no, p_date, v_period,
    app.user_id(), p_op, v_seq,
    CASE WHEN p_source_id IS NOT NULL THEN coalesce(p_source_type, 'cheque') ELSE NULL END,
    p_source_id,
    left(p_desc, 300),
    left(CASE WHEN char_length(p_reason) >= 3 THEN p_reason ELSE 'قيد ورقة مالية' END, 300)
  );

  INSERT INTO app.journal_lines (
    company_id, entry_id, line_no, book, entry_date, account_id,
    amount, currency, amount_tx, rate, branch_id, treasury_id, party_id, memo
  ) VALUES
    (c, v_entry, 1, 'main', p_date, p_dr_acc, p_amt, v_cur, p_amt, 1, p_branch, p_dr_tr, v_dr_party, left(p_desc, 200)),
    (c, v_entry, 2, 'main', p_date, p_cr_acc, -p_amt, v_cur, -p_amt, 1, p_branch, p_cr_tr, v_cr_party, left(p_desc, 200));

  PERFORM app_private.apply_subledgers(
    c, v_entry, v_cur,
    (v_dr_party IS NOT NULL OR v_cr_party IS NOT NULL),
    (p_dr_tr IS NOT NULL OR p_cr_tr IS NOT NULL)
  );

  RETURN v_entry;
END $$;

CREATE OR REPLACE FUNCTION app_private.do_cheques_action(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'cheque')::uuid;
  v_act text := p ->> 'action';
  v_date date := coalesce(NULLIF(p ->> 'date', '')::date, current_date);
  v_tr_id uuid := NULLIF(p ->> 'treasury', '')::uuid;
  v_end_acc uuid := NULLIF(p ->> 'endorsed_account', '')::uuid;
  v_reason text := coalesce(NULLIF(btrim(coalesce(p ->> 'reason', '')), ''), 'إجراء على ورقة مالية');
  ch app.cheques;
  tr app.treasuries;
  v_entry uuid;
  v_new_status text;
  v_new_portfolio text;
  v_clear_endorse boolean := false;
BEGIN
  SELECT * INTO ch FROM app.cheques x WHERE x.company_id = c AND x.id = v_id FOR UPDATE;
  IF ch.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM app_private.require_actor('payments.collect', ch.branch_id);
  IF v_act NOT IN ('deposit', 'collect', 'return', 'endorse', 'unendorse', 'cancel') THEN
    PERFORM app_private.invalid('action');
  END IF;

  v_tr_id := coalesce(v_tr_id, ch.treasury_id);

  IF v_act = 'deposit' THEN
    IF ch.status NOT IN ('open', 'returned') THEN PERFORM app_private.invalid('action'); END IF;
    v_new_status := 'deposited';
    v_new_portfolio := 'under_collection';

  ELSIF v_act = 'collect' THEN
    IF ch.status NOT IN ('open', 'deposited') THEN PERFORM app_private.invalid('action'); END IF;
    IF v_tr_id IS NULL THEN PERFORM app_private.invalid('treasury'); END IF;
    SELECT * INTO tr FROM app.treasuries t WHERE t.company_id = c AND t.id = v_tr_id;
    IF tr.id IS NULL THEN PERFORM app_private.invalid('treasury'); END IF;

    IF ch.kind = 'receivable' THEN
      v_entry := app_private.post_cheque_entry(
        p_op, ch.branch_id, v_date, tr.account_id, ch.counter_account_id, ch.amount,
        tr.id, NULL, 'تحصيل شيك قبض رقم ' || ch.cheque_no, v_reason,
        NULL, ch.party_id, ch.id, 'cheque'
      );
      v_new_status := 'collected';
      v_new_portfolio := 'collected';
    ELSE
      v_entry := app_private.post_cheque_entry(
        p_op, ch.branch_id, v_date, ch.counter_account_id, tr.account_id, ch.amount,
        NULL, tr.id, 'صرف شيك دفع رقم ' || ch.cheque_no, v_reason,
        ch.party_id, NULL, ch.id, 'cheque'
      );
      v_new_status := 'paid';
      v_new_portfolio := 'paid';
    END IF;

  ELSIF v_act = 'return' THEN
    IF ch.status NOT IN ('open', 'deposited', 'endorsed') THEN PERFORM app_private.invalid('action'); END IF;
    IF ch.status = 'endorsed' AND ch.entry_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.journal_entries re WHERE re.company_id = c AND re.reverses_id = ch.entry_id) THEN
      v_entry := app_private.ledger_reverse(
        p_op, ch.entry_id, v_date,
        left('عكس قيد تظهير شيك مرتجع رقم ' || ch.cheque_no || ' — ' || v_reason, 300),
        'cheque', ch.id
      );
      v_clear_endorse := true;
    END IF;
    v_new_status := 'returned';
    v_new_portfolio := 'returned';

  ELSIF v_act = 'endorse' THEN
    IF ch.kind <> 'receivable' OR ch.status NOT IN ('open', 'returned') THEN PERFORM app_private.invalid('action'); END IF;
    IF v_end_acc IS NULL OR NOT EXISTS (SELECT 1 FROM app.accounts a WHERE a.company_id = c AND a.id = v_end_acc AND a.is_posting) THEN
      PERFORM app_private.invalid('endorsed_account');
    END IF;
    v_entry := app_private.post_cheque_entry(
      p_op, ch.branch_id, v_date, v_end_acc, ch.counter_account_id, ch.amount,
      NULL, NULL, 'تظهير شيك رقم ' || ch.cheque_no, v_reason,
      ch.party_id, ch.party_id, ch.id, 'cheque'
    );
    v_new_status := 'endorsed';
    v_new_portfolio := 'endorsed';

  ELSIF v_act = 'unendorse' THEN
    IF ch.status <> 'endorsed' THEN PERFORM app_private.invalid('action'); END IF;
    IF ch.entry_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.journal_entries re WHERE re.company_id = c AND re.reverses_id = ch.entry_id) THEN
      v_entry := app_private.ledger_reverse(
        p_op, ch.entry_id, v_date,
        left('عكس قيد تظهير شيك رقم ' || ch.cheque_no || ' — ' || v_reason, 300),
        'cheque', ch.id
      );
    END IF;
    v_clear_endorse := true;
    v_new_status := 'open';
    v_new_portfolio := 'in_hand';
    v_end_acc := NULL;

  ELSIF v_act = 'cancel' THEN
    IF ch.status IN ('collected', 'paid', 'cancelled') THEN PERFORM app_private.invalid('action'); END IF;
    IF ch.status = 'endorsed' AND ch.entry_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.journal_entries re WHERE re.company_id = c AND re.reverses_id = ch.entry_id) THEN
      v_entry := app_private.ledger_reverse(
        p_op, ch.entry_id, v_date,
        left('عكس قيد تظهير شيك ملغى رقم ' || ch.cheque_no || ' — ' || v_reason, 300),
        'cheque', ch.id
      );
      v_clear_endorse := true;
    END IF;
    v_new_status := 'cancelled';
    v_new_portfolio := 'cancelled';
    INSERT INTO app.cancelled_operations (company_id, entity_type, entity_id, reference_no, description, amount, snapshot, cancelled_by)
    VALUES (c, 'cheque', ch.id, ch.cheque_no, coalesce(ch.description, 'إلغاء شيك رقم ' || ch.cheque_no), ch.amount, to_jsonb(ch), app.user_id());
  END IF;

  UPDATE app.cheques x
  SET status = v_new_status,
      portfolio = v_new_portfolio,
      treasury_id = coalesce(v_tr_id, x.treasury_id),
      endorsed_account_id = CASE WHEN v_clear_endorse THEN NULL ELSE coalesce(v_end_acc, x.endorsed_account_id) END,
      entry_id = CASE WHEN v_clear_endorse THEN NULL ELSE coalesce(v_entry, x.entry_id) END,
      version = x.version + 1,
      updated_at = now()
  WHERE x.company_id = c AND x.id = ch.id;

  PERFORM app_private.record_company_event(c, app.user_id(), 'cheque_' || v_act, ch.id);
  RETURN jsonb_build_object('type', 'cheque', 'id', ch.id, 'version', ch.version + 1, 'status', v_new_status, 'entry_id', v_entry);
END $$;
