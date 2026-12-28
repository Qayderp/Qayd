-- المرحلة 3 (الترحيل 0135): ترقية موديول المحاسبة الاحترافي (QAYD Accounting Pro)
-- يشمل: التوجيه الختامي وإلزام مركز التكلفة على الحساب، الموازنات التقديرية، الأوراق المالية والشيكات
-- (إنشاء مفرد ومتسلسل + تحصيل/إيداع/ارتجاع/تظهير/فك تظهير/إلغاء)، المراجعة الداخلية واستعادة الملغاة،
-- والتقارير التحليلية المتقدمة (أستاذ معزز بالحساب المقابل، يومية صندوق بعمودين، أستاذ مراكز التكلفة،
-- ميزان المراجعة الشهري، التدفقات النقدية، والموازنة مقابل الفعلي).
SET LOCAL ROLE qayd_owner;

-- =============================================================================
-- 1) توسعة دليل الحسابات (التوجيه الختامي + إلزام مركز التكلفة)
-- =============================================================================
ALTER TABLE app.accounts
  ADD COLUMN IF NOT EXISTS closing_statement text
    CHECK (closing_statement IS NULL OR closing_statement IN ('trading', 'pl', 'balance_sheet')),
  ADD COLUMN IF NOT EXISTS require_cost_center boolean NOT NULL DEFAULT false;

ALTER TABLE app.accounts NO FORCE ROW LEVEL SECURITY;
UPDATE app.accounts
SET closing_statement = CASE
  WHEN type IN ('asset', 'liability', 'equity') THEN 'balance_sheet'
  WHEN code LIKE '41%' OR code LIKE '51%' OR name ILIKE '%مبيعات%' OR name ILIKE '%مشتريات%' OR name ILIKE '%تكلفة البضاعة%' THEN 'trading'
  ELSE 'pl'
END
WHERE closing_statement IS NULL;
ALTER TABLE app.accounts FORCE ROW LEVEL SECURITY;

-- تحديث list_accounts لإرجاع closing_statement و require_cost_center
DROP FUNCTION app.list_accounts(uuid);
CREATE FUNCTION app.list_accounts(p_after uuid)
RETURNS TABLE (
  id uuid, code text, name text, type text, parent_id uuid, is_posting boolean,
  control_kind text, currency text, status text, version integer, term text,
  closing_statement text, require_cost_center boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
BEGIN
  IF NOT (app_private.can('coa.manage') OR app_private.can('accounting.rules.manage')) THEN
    PERFORM app_private.require_any('reports.finance');
  END IF;
  RETURN QUERY
  SELECT x.id, x.code, x.name, x.type, x.parent_id, x.is_posting,
         x.control_kind, x.currency, x.status, x.version, x.term,
         x.closing_statement, x.require_cost_center
  FROM app.accounts x
  WHERE x.company_id = app.company_id() AND (p_after IS NULL OR x.id > p_after)
  ORDER BY x.id LIMIT 101;
END $$;
GRANT EXECUTE ON FUNCTION app.list_accounts(uuid) TO qayd_app;

-- =============================================================================
-- 2) جدول الموازنات التقديرية للحسابات (Account Budgets)
-- =============================================================================
CREATE TABLE app.account_budgets (
  company_id    uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id            uuid NOT NULL DEFAULT app_private.new_id(),
  account_id    uuid NOT NULL,
  fiscal_year   smallint NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2199),
  annual_amount numeric(18,3) NOT NULL CHECK (annual_amount >= 0),
  notes         text CHECK (notes IS NULL OR char_length(notes) <= 300),
  updated_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, account_id, fiscal_year),
  FOREIGN KEY (company_id, account_id) REFERENCES app.accounts (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
ALTER TABLE app.account_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.account_budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY account_budgets_tenant ON app.account_budgets
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());
CREATE INDEX account_budgets_year_idx ON app.account_budgets (company_id, fiscal_year, account_id);

-- =============================================================================
-- 3) جدول الأوراق المالية والشيكات (Commercial Papers / Cheques)
-- =============================================================================
CREATE TABLE app.cheques (
  company_id          uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id                  uuid NOT NULL DEFAULT app_private.new_id(),
  branch_id           uuid NOT NULL,
  kind                text NOT NULL CHECK (kind IN ('receivable', 'payable')),
  cheque_no           text NOT NULL CHECK (char_length(btrim(cheque_no)) BETWEEN 1 AND 60),
  description         text CHECK (description IS NULL OR char_length(description) <= 300),
  counter_account_id  uuid NOT NULL,
  party_id            uuid,
  currency            text NOT NULL DEFAULT 'LYD' CHECK (currency ~ '^[A-Z]{3}$'),
  portfolio           text NOT NULL DEFAULT 'in_hand' CHECK (portfolio IN ('in_hand', 'under_collection', 'collected', 'returned', 'endorsed', 'paid', 'cancelled')),
  treasury_id         uuid,
  endorsed_account_id uuid,
  issue_date          date NOT NULL,
  due_date            date NOT NULL,
  amount              numeric(18,3) NOT NULL CHECK (amount > 0),
  status              text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'deposited', 'collected', 'returned', 'endorsed', 'paid', 'cancelled')),
  entry_id            uuid,
  batch_id            uuid,
  notes               text CHECK (notes IS NULL OR char_length(notes) <= 500),
  version             integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, branch_id) REFERENCES app.branches (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, counter_account_id) REFERENCES app.accounts (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, party_id) REFERENCES app.parties (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, treasury_id) REFERENCES app.treasuries (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, endorsed_account_id) REFERENCES app.accounts (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, entry_id) REFERENCES app.journal_entries (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
ALTER TABLE app.cheques ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.cheques FORCE ROW LEVEL SECURITY;
CREATE POLICY cheques_tenant ON app.cheques
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());
CREATE INDEX cheques_due_idx ON app.cheques (company_id, kind, status, due_date);
CREATE INDEX cheques_party_idx ON app.cheques (company_id, party_id) WHERE party_id IS NOT NULL;

-- =============================================================================
-- 4) جداول المراجعة الداخلية والعمليات الملغاة القابلة للاستعادة
-- =============================================================================
CREATE TABLE app.journal_reviews (
  company_id  uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  entry_id    uuid NOT NULL,
  reviewed_by uuid NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  note        text CHECK (note IS NULL OR char_length(note) <= 300),
  PRIMARY KEY (company_id, entry_id),
  FOREIGN KEY (company_id, entry_id) REFERENCES app.journal_entries (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
ALTER TABLE app.journal_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.journal_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY journal_reviews_tenant ON app.journal_reviews
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());

CREATE TABLE app.cancelled_operations (
  company_id   uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id           uuid NOT NULL DEFAULT app_private.new_id(),
  entity_type  text NOT NULL CHECK (char_length(entity_type) BETWEEN 2 AND 40),
  entity_id    uuid,
  reference_no text CHECK (reference_no IS NULL OR char_length(reference_no) <= 80),
  description  text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 300),
  amount       numeric(18,3) NOT NULL DEFAULT 0,
  snapshot     jsonb NOT NULL DEFAULT '{}'::jsonb,
  status       text NOT NULL DEFAULT 'cancelled' CHECK (status IN ('cancelled', 'restored')),
  cancelled_by uuid NOT NULL,
  cancelled_at timestamptz NOT NULL DEFAULT now(),
  restored_by  uuid,
  restored_at  timestamptz,
  restore_note text CHECK (restore_note IS NULL OR char_length(restore_note) <= 300),
  PRIMARY KEY (company_id, id)
);
ALTER TABLE app.cancelled_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.cancelled_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY cancelled_operations_tenant ON app.cancelled_operations
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());
CREATE INDEX cancelled_operations_status_idx ON app.cancelled_operations (company_id, status, cancelled_at DESC);

-- =============================================================================
-- 5) تسجيل الأوامر الجديدة في app.command_types
-- =============================================================================
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (
  type, version, scope, handler, permission, scope_source, risk,
  requires_reason, needs_version, locks_company, max_lines, payload_keys,
  audited, audit_kind, audit_key, audit_fields
) VALUES
  ('accounts.update_settings', 1, 'company', 'do_accounts_update_settings', 'coa.manage', 'company', 'normal',
   false, false, false, 1, '{account,closing_statement,require_cost_center}',
   true, NULL, NULL, '{}'),
  ('accounting.set_budget', 1, 'company', 'do_accounting_set_budget', 'coa.manage', 'company', 'normal',
   false, false, false, 1, '{account,fiscal_year,amount,notes}',
   true, NULL, NULL, '{}'),
  ('cheques.create', 1, 'company', 'do_cheques_create', 'payments.collect', 'payload', 'normal',
   false, false, false, 24, '{branch,kind,cheque_no,description,counter_account,party,currency,treasury,issue_date,due_date,amount,count,interval_days,notes}',
   true, NULL, NULL, '{}'),
  ('cheques.action', 1, 'company', 'do_cheques_action', 'payments.collect', 'entity', 'normal',
   false, false, false, 1, '{cheque,action,date,treasury,endorsed_account,reason}',
   true, NULL, NULL, '{}'),
  ('accounting.mark_reviewed', 1, 'company', 'do_accounting_mark_reviewed', 'reports.finance', 'company', 'normal',
   false, false, false, 1, '{entry,reviewed,note}',
   true, NULL, NULL, '{}'),
  ('accounting.record_cancellation', 1, 'company', 'do_accounting_record_cancellation', 'journal.post', 'company', 'normal',
   false, false, false, 1, '{entity_type,entity_id,reference_no,description,amount,snapshot}',
   true, NULL, NULL, '{}'),
  ('accounting.restore_cancelled', 1, 'company', 'do_accounting_restore_cancelled', 'journal.post', 'company', 'normal',
   true, false, false, 1, '{cancellation,reason}',
   true, NULL, NULL, '{}')
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- =============================================================================
-- 6) دوال تنفيذ الأوامر (Handlers)
-- =============================================================================

-- 6.1 تحديث إعدادات الحساب (التوجيه الختامي وإلزام مركز التكلفة)
CREATE OR REPLACE FUNCTION app_private.do_accounts_update_settings(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_acc uuid := (p ->> 'account')::uuid;
  v_cs text := NULLIF(p ->> 'closing_statement', '');
  v_req boolean := coalesce((p ->> 'require_cost_center')::boolean, false);
  r app.accounts;
BEGIN
  PERFORM app_private.require('coa.manage');
  SELECT * INTO r FROM app.accounts a WHERE a.company_id = c AND a.id = v_acc;
  IF r.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_cs IS NOT NULL AND v_cs NOT IN ('trading', 'pl', 'balance_sheet') THEN
    PERFORM app_private.invalid('closing_statement');
  END IF;
  UPDATE app.accounts a
  SET closing_statement = coalesce(v_cs, a.closing_statement),
      require_cost_center = v_req,
      version = a.version + 1,
      updated_at = now()
  WHERE a.company_id = c AND a.id = v_acc;
  PERFORM app_private.record_company_event(c, app.user_id(), 'account_settings_updated', v_acc);
  RETURN app_private.res('account', v_acc, r.version + 1);
END $$;

-- 6.2 حفظ الموازنة التقديرية لحساب في سنة مالية
CREATE OR REPLACE FUNCTION app_private.do_accounting_set_budget(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_acc uuid := (p ->> 'account')::uuid;
  v_year smallint := (p ->> 'fiscal_year')::smallint;
  v_amt numeric(18,3) := (p ->> 'amount')::numeric(18,3);
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  v_id uuid;
BEGIN
  PERFORM app_private.require('coa.manage');
  IF NOT EXISTS (SELECT 1 FROM app.accounts a WHERE a.company_id = c AND a.id = v_acc) THEN
    PERFORM app_private.invalid('account');
  END IF;
  IF v_year < 2000 OR v_year > 2199 THEN
    PERFORM app_private.invalid('fiscal_year');
  END IF;
  IF v_amt IS NULL OR v_amt < 0 THEN
    PERFORM app_private.invalid('amount');
  END IF;
  INSERT INTO app.account_budgets (company_id, id, account_id, fiscal_year, annual_amount, notes, updated_by)
  VALUES (c, app_private.new_id(), v_acc, v_year, v_amt, v_notes, app.user_id())
  ON CONFLICT (company_id, account_id, fiscal_year)
  DO UPDATE SET annual_amount = EXCLUDED.annual_amount, notes = EXCLUDED.notes, updated_by = EXCLUDED.updated_by, updated_at = now()
  RETURNING id INTO v_id;
  PERFORM app_private.record_company_event(c, app.user_id(), 'account_budget_set', v_id);
  RETURN app_private.res('account_budget', v_id, 1);
END $$;

-- 6.3 إنشاء شيك مفرد أو توليد سلسلة شيكات دفعة واحدة
CREATE OR REPLACE FUNCTION app_private.do_cheques_create(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_branch uuid := (p ->> 'branch')::uuid;
  v_kind text := p ->> 'kind';
  v_no text := btrim(coalesce(p ->> 'cheque_no', ''));
  v_desc text := NULLIF(btrim(coalesce(p ->> 'description', '')), '');
  v_acc uuid := (p ->> 'counter_account')::uuid;
  v_party uuid := NULLIF(p ->> 'party', '')::uuid;
  v_cur text := coalesce(NULLIF(p ->> 'currency', ''), 'LYD');
  v_tr uuid := NULLIF(p ->> 'treasury', '')::uuid;
  v_issue date := app_private.date_arg(p ->> 'issue_date', 'issue_date');
  v_due date := app_private.date_arg(p ->> 'due_date', 'due_date');
  v_amt numeric(18,3) := (p ->> 'amount')::numeric(18,3);
  v_count integer := coalesce((p ->> 'count')::integer, 1);
  v_step integer := coalesce((p ->> 'interval_days')::integer, 30);
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  v_batch uuid := CASE WHEN coalesce((p ->> 'count')::integer, 1) > 1 THEN app_private.new_id() ELSE NULL END;
  v_first uuid;
  v_id uuid;
  v_i integer;
  v_cur_no text;
  v_prefix text;
  v_digits text;
  v_num bigint;
BEGIN
  PERFORM app_private.require_actor('payments.collect', v_branch);
  IF v_kind NOT IN ('receivable', 'payable') THEN PERFORM app_private.invalid('kind'); END IF;
  IF char_length(v_no) < 1 OR char_length(v_no) > 60 THEN PERFORM app_private.invalid('cheque_no'); END IF;
  IF v_amt IS NULL OR v_amt <= 0 THEN PERFORM app_private.invalid('amount'); END IF;
  IF v_count < 1 OR v_count > 24 THEN PERFORM app_private.invalid('count'); END IF;
  IF v_step < 1 OR v_step > 365 THEN PERFORM app_private.invalid('interval_days'); END IF;
  IF NOT EXISTS (SELECT 1 FROM app.accounts a WHERE a.company_id = c AND a.id = v_acc AND a.is_posting) THEN
    PERFORM app_private.invalid('counter_account');
  END IF;

  -- استخراج البادئة والرقم المتسلسل عند التوليد الجماعي
  v_digits := substring(v_no FROM '([0-9]+)$');
  IF v_digits IS NOT NULL THEN
    v_prefix := left(v_no, char_length(v_no) - char_length(v_digits));
    v_num := v_digits::bigint;
  ELSE
    v_prefix := v_no || '-';
    v_num := 1;
  END IF;

  FOR v_i IN 0..(v_count - 1) LOOP
    v_id := app_private.new_id();
    IF v_first IS NULL THEN v_first := v_id; END IF;
    IF v_i = 0 THEN
      v_cur_no := v_no;
    ELSIF v_digits IS NOT NULL THEN
      v_cur_no := v_prefix || lpad((v_num + v_i)::text, char_length(v_digits), '0');
    ELSE
      v_cur_no := v_prefix || (v_i + 1)::text;
    END IF;
    INSERT INTO app.cheques (
      company_id, id, branch_id, kind, cheque_no, description, counter_account_id,
      party_id, currency, portfolio, treasury_id, issue_date, due_date, amount,
      status, batch_id, notes, created_by
    ) VALUES (
      c, v_id, v_branch, v_kind, v_cur_no, v_desc, v_acc,
      v_party, v_cur, 'in_hand', v_tr, v_issue, v_due + (v_i * v_step), v_amt,
      'open', v_batch, v_notes, app.user_id()
    );
  END LOOP;

  PERFORM app_private.record_company_event(c, app.user_id(), 'cheque_created', v_first);
  RETURN jsonb_build_object('type', 'cheque', 'id', v_first, 'version', 1, 'created_count', v_count, 'batch_id', v_batch);
END $$;

-- دالة مساعدة لترحيل قيد شيك متوازن (يدعم حسابات الخزائن والذمم الرقابية)
CREATE OR REPLACE FUNCTION app_private.post_cheque_entry(
  p_op uuid, p_branch uuid, p_date date, p_dr_acc uuid, p_cr_acc uuid, p_amt numeric(18,3),
  p_dr_tr uuid, p_cr_tr uuid, p_desc text, p_reason text, p_dr_party uuid DEFAULT NULL, p_cr_party uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_cur text;
  v_period uuid;
  v_no bigint;
  v_seq smallint;
  v_entry uuid := app_private.new_id();
BEGIN
  PERFORM app_private.lock_period_shared(c);
  v_period := app_private.check_posting_date(c, p_date, 'manual', ARRAY[p_branch]);
  SELECT x.base_currency INTO v_cur FROM app.companies x WHERE x.id = c;
  v_no := app_private.next_document_no(p_branch, 'journal', extract(year FROM p_date)::int);
  SELECT coalesce(max(e.entry_seq), 0)::smallint + 1 INTO v_seq
  FROM app.journal_entries e WHERE e.company_id = c AND e.operation_id = p_op;

  INSERT INTO app.journal_entries (
    company_id, id, book, kind, branch_id, year, no, entry_date, period_id,
    actor_id, operation_id, entry_seq, description, reason
  ) VALUES (
    c, v_entry, 'main', 'manual', p_branch, extract(year FROM p_date)::smallint, v_no, p_date, v_period,
    app.user_id(), p_op, v_seq, left(p_desc, 300), left(CASE WHEN char_length(p_reason) >= 3 THEN p_reason ELSE 'قيد ورقة مالية' END, 300)
  );

  INSERT INTO app.journal_lines (
    company_id, entry_id, line_no, book, entry_date, account_id,
    amount, currency, amount_tx, rate, branch_id, treasury_id, party_id, memo
  ) VALUES
    (c, v_entry, 1, 'main', p_date, p_dr_acc, p_amt, v_cur, p_amt, 1, p_branch, p_dr_tr, p_dr_party, left(p_desc, 200)),
    (c, v_entry, 2, 'main', p_date, p_cr_acc, -p_amt, v_cur, -p_amt, 1, p_branch, p_cr_tr, p_cr_party, left(p_desc, 200));

  RETURN v_entry;
END $$;

-- 6.4 تنفيذ إجراء على شيك (إيداع بالبنك، تحصيل، ارتجاع، تظهير، فك تظهير، إلغاء) مع ترحيل قيد محاسبي متوازن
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
  v_lines jsonb;
  v_entry uuid;
  v_new_status text;
  v_new_portfolio text;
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
        tr.id, NULL, 'تحصيل شيك قبض رقم ' || ch.cheque_no, v_reason
      );
      v_new_status := 'collected';
      v_new_portfolio := 'collected';
    ELSE
      v_entry := app_private.post_cheque_entry(
        p_op, ch.branch_id, v_date, ch.counter_account_id, tr.account_id, ch.amount,
        NULL, tr.id, 'صرف شيك دفع رقم ' || ch.cheque_no, v_reason
      );
      v_new_status := 'paid';
      v_new_portfolio := 'paid';
    END IF;

  ELSIF v_act = 'return' THEN
    IF ch.status NOT IN ('open', 'deposited', 'endorsed') THEN PERFORM app_private.invalid('action'); END IF;
    v_new_status := 'returned';
    v_new_portfolio := 'returned';

  ELSIF v_act = 'endorse' THEN
    IF ch.kind <> 'receivable' OR ch.status NOT IN ('open', 'returned') THEN PERFORM app_private.invalid('action'); END IF;
    IF v_end_acc IS NULL OR NOT EXISTS (SELECT 1 FROM app.accounts a WHERE a.company_id = c AND a.id = v_end_acc AND a.is_posting) THEN
      PERFORM app_private.invalid('endorsed_account');
    END IF;
    v_entry := app_private.post_cheque_entry(
      p_op, ch.branch_id, v_date, v_end_acc, ch.counter_account_id, ch.amount,
      NULL, NULL, 'تظهير شيك رقم ' || ch.cheque_no, v_reason
    );
    v_new_status := 'endorsed';
    v_new_portfolio := 'endorsed';

  ELSIF v_act = 'unendorse' THEN
    IF ch.status <> 'endorsed' THEN PERFORM app_private.invalid('action'); END IF;
    v_new_status := 'open';
    v_new_portfolio := 'in_hand';
    v_end_acc := NULL;

  ELSIF v_act = 'cancel' THEN
    IF ch.status IN ('collected', 'paid', 'cancelled') THEN PERFORM app_private.invalid('action'); END IF;
    v_new_status := 'cancelled';
    v_new_portfolio := 'cancelled';
    INSERT INTO app.cancelled_operations (company_id, entity_type, entity_id, reference_no, description, amount, snapshot, cancelled_by)
    VALUES (c, 'cheque', ch.id, ch.cheque_no, coalesce(ch.description, 'إلغاء شيك رقم ' || ch.cheque_no), ch.amount, to_jsonb(ch), app.user_id());
  END IF;

  UPDATE app.cheques x
  SET status = v_new_status,
      portfolio = v_new_portfolio,
      treasury_id = coalesce(v_tr_id, x.treasury_id),
      endorsed_account_id = CASE WHEN v_act = 'unendorse' THEN NULL ELSE coalesce(v_end_acc, x.endorsed_account_id) END,
      entry_id = coalesce(v_entry, x.entry_id),
      version = x.version + 1,
      updated_at = now()
  WHERE x.company_id = c AND x.id = ch.id;

  PERFORM app_private.record_company_event(c, app.user_id(), 'cheque_' || v_act, ch.id);
  RETURN jsonb_build_object('type', 'cheque', 'id', ch.id, 'version', ch.version + 1, 'status', v_new_status, 'entry_id', v_entry);
END $$;

-- 6.5 وسم قيد يومية كمراجع / غير مراجع (للمراجعة الداخلية)
CREATE OR REPLACE FUNCTION app_private.do_accounting_mark_reviewed(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_entry uuid := (p ->> 'entry')::uuid;
  v_rev boolean := coalesce((p ->> 'reviewed')::boolean, true);
  v_note text := NULLIF(btrim(coalesce(p ->> 'note', '')), '');
BEGIN
  PERFORM app_private.require_any('reports.finance');
  IF NOT EXISTS (SELECT 1 FROM app.journal_entries e WHERE e.company_id = c AND e.id = v_entry) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_rev THEN
    INSERT INTO app.journal_reviews (company_id, entry_id, reviewed_by, reviewed_at, note)
    VALUES (c, v_entry, app.user_id(), now(), v_note)
    ON CONFLICT (company_id, entry_id) DO UPDATE SET reviewed_by = EXCLUDED.reviewed_by, reviewed_at = now(), note = EXCLUDED.note;
  ELSE
    DELETE FROM app.journal_reviews WHERE company_id = c AND entry_id = v_entry;
  END IF;
  PERFORM app_private.record_company_event(c, app.user_id(), 'journal_reviewed', v_entry);
  RETURN app_private.res('journal_entry', v_entry, 1);
END $$;

-- 6.6 تسجيل عملية ملغاة / استعادة عملية ملغاة
CREATE OR REPLACE FUNCTION app_private.do_accounting_record_cancellation(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := app_private.new_id();
BEGIN
  PERFORM app_private.require_any('journal.post');
  INSERT INTO app.cancelled_operations (company_id, id, entity_type, entity_id, reference_no, description, amount, snapshot, cancelled_by)
  VALUES (
    c, v_id,
    coalesce(NULLIF(btrim(p ->> 'entity_type'), ''), 'operation'),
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

CREATE OR REPLACE FUNCTION app_private.do_accounting_restore_cancelled(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'cancellation')::uuid;
  v_reason text := btrim(coalesce(p ->> 'reason', ''));
  r app.cancelled_operations;
BEGIN
  PERFORM app_private.require_any('journal.post');
  SELECT * INTO r FROM app.cancelled_operations x WHERE x.company_id = c AND x.id = v_id FOR UPDATE;
  IF r.id IS NULL THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF r.status <> 'cancelled' THEN PERFORM app_private.invalid('cancellation'); END IF;

  -- إذا كان شيكاً ملغى نعيده لوضع مفتوح في المحفظة
  IF r.entity_type = 'cheque' AND r.entity_id IS NOT NULL THEN
    UPDATE app.cheques ch
    SET status = 'open', portfolio = 'in_hand', version = ch.version + 1, updated_at = now()
    WHERE ch.company_id = c AND ch.id = r.entity_id AND ch.status = 'cancelled';
  END IF;

  UPDATE app.cancelled_operations x
  SET status = 'restored', restored_by = app.user_id(), restored_at = now(), restore_note = v_reason
  WHERE x.company_id = c AND x.id = v_id;

  PERFORM app_private.record_company_event(c, app.user_id(), 'operation_restored', v_id);
  RETURN app_private.res('cancelled_operation', v_id, 2);
END $$;

-- =============================================================================
-- 7) دوال القراءة والتقارير المتقدمة (Reads) — كلها موقّعة بصلاحية qayd_app
-- =============================================================================

-- 7.1 قائمة الشيكات والأوراق المالية (تخدم أكثر من 15 تقريراً وتصفية فورية)
CREATE FUNCTION app.list_cheques(
  p_kind text, p_status text, p_portfolio text,
  p_from date, p_to date, p_due_from date, p_due_to date,
  p_party uuid, p_account uuid, p_after uuid
)
RETURNS TABLE (
  id uuid, branch_id uuid, kind text, cheque_no text, description text,
  counter_account_id uuid, counter_code text, counter_name text,
  party_id uuid, party_name text, currency text, portfolio text,
  treasury_id uuid, treasury_name text, endorsed_account_id uuid,
  issue_date date, due_date date, amount numeric(18,3),
  status text, entry_id uuid, batch_id uuid, notes text, version integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT (app_private.can('payments.collect') OR app_private.can('payments.disburse')) THEN
    PERFORM app_private.require_any('reports.finance');
  END IF;
  RETURN QUERY
  SELECT
    ch.id, ch.branch_id, ch.kind, ch.cheque_no, ch.description,
    ch.counter_account_id, acc.code, acc.name,
    ch.party_id, pt.name, ch.currency, ch.portfolio,
    ch.treasury_id, tr.name, ch.endorsed_account_id,
    ch.issue_date, ch.due_date, ch.amount,
    ch.status, ch.entry_id, ch.batch_id, ch.notes, ch.version
  FROM app.cheques ch
  JOIN app.accounts acc ON acc.company_id = c AND acc.id = ch.counter_account_id
  LEFT JOIN app.parties pt ON pt.company_id = c AND pt.id = ch.party_id
  LEFT JOIN app.treasuries tr ON tr.company_id = c AND tr.id = ch.treasury_id
  WHERE ch.company_id = c
    AND (p_kind IS NULL OR ch.kind = p_kind)
    AND (p_status IS NULL OR ch.status = p_status)
    AND (p_portfolio IS NULL OR ch.portfolio = p_portfolio)
    AND (p_from IS NULL OR ch.issue_date >= p_from)
    AND (p_to IS NULL OR ch.issue_date <= p_to)
    AND (p_due_from IS NULL OR ch.due_date >= p_due_from)
    AND (p_due_to IS NULL OR ch.due_date <= p_due_to)
    AND (p_party IS NULL OR ch.party_id = p_party)
    AND (p_account IS NULL OR ch.counter_account_id = p_account)
    AND (p_after IS NULL OR ch.id > p_after)
  ORDER BY ch.due_date ASC, ch.id ASC
  LIMIT 201;
END $$;
GRANT EXECUTE ON FUNCTION app.list_cheques(text, text, text, date, date, date, date, uuid, uuid, uuid) TO qayd_app;

-- 7.2 يومية الصندوق والبنك التفصيلية (بعمودين وارد/صادر + الحساب المقابل + رقم القيد للـ Drill-Down)
CREATE FUNCTION app.report_treasury_daily(
  p_treasury uuid, p_from date, p_to date, p_counter_account uuid, p_after uuid
)
RETURNS TABLE (
  id uuid, entry_id uuid, entry_no bigint, entry_date date,
  amount numeric(18,3), debit numeric(18,3), credit numeric(18,3),
  description text, counter_account_id uuid, counter_code text, counter_name text,
  opening numeric(18,3), closing numeric(18,3)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  t app.treasuries;
  v_from date := coalesce(p_from, '-infinity'::date);
  v_to date;
  v_open numeric(18,3);
  v_close numeric(18,3);
BEGIN
  PERFORM app_private.require_any('reports.finance');
  SELECT * INTO t FROM app.treasuries x WHERE x.company_id = c AND x.id = p_treasury;
  IF t.id IS NULL THEN RETURN; END IF;
  SELECT coalesce(p_to, (now() AT TIME ZONE x.timezone)::date) INTO v_to FROM app.companies x WHERE x.id = c;

  SELECT
    coalesce(sum(l.amount) FILTER (WHERE l.entry_date < v_from), 0),
    coalesce(sum(l.amount) FILTER (WHERE l.entry_date <= v_to), 0)
  INTO v_open, v_close
  FROM app.journal_lines l
  WHERE l.company_id = c AND l.account_id = t.account_id AND l.book = 'main';

  RETURN QUERY
  SELECT
    l.id, l.entry_id, e.no, l.entry_date,
    l.amount,
    CASE WHEN l.amount > 0 THEN l.amount ELSE 0 END::numeric(18,3),
    CASE WHEN l.amount < 0 THEN -l.amount ELSE 0 END::numeric(18,3),
    coalesce(l.memo, e.description, ''),
    ca.id, ca.code, ca.name,
    v_open, v_close
  FROM app.journal_lines l
  JOIN app.journal_entries e ON e.company_id = c AND e.id = l.entry_id
  LEFT JOIN LATERAL (
    SELECT a.id, a.code, a.name
    FROM app.journal_lines ol
    JOIN app.accounts a ON a.company_id = c AND a.id = ol.account_id
    WHERE ol.company_id = c AND ol.entry_id = l.entry_id AND ol.line_no <> l.line_no
    ORDER BY abs(ol.amount) DESC LIMIT 1
  ) ca ON true
  WHERE l.company_id = c
    AND l.account_id = t.account_id
    AND l.book = 'main'
    AND l.entry_date >= v_from AND l.entry_date <= v_to
    AND (p_counter_account IS NULL OR ca.id = p_counter_account)
    AND (p_after IS NULL OR l.id > p_after)
  ORDER BY l.entry_date ASC, e.no ASC, l.line_no ASC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_treasury_daily(uuid, date, date, uuid, uuid) TO qayd_app;

-- 7.3 دفتر الأستاذ العام المعزز (مستوى رئيسي/فرعي/عمليات + الحساب المقابل + بحث الشرح + غير المرحّل)
CREATE FUNCTION app.report_ledger_enhanced(
  p_account uuid, p_from date, p_to date, p_branch uuid, p_cost_center uuid,
  p_counter_account uuid, p_q text, p_include_unposted boolean, p_after uuid
)
RETURNS TABLE (
  id uuid, entry_id uuid, entry_no bigint, entry_date date, is_posted boolean,
  account_id uuid, account_code text, account_name text,
  counter_account_id uuid, counter_code text, counter_name text,
  debit numeric(18,3), credit numeric(18,3), signed_amount numeric(18,3),
  opening numeric(18,3), running numeric(18,3),
  description text, source_type text, cost_center_id uuid
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, '-infinity'::date);
  v_to date;
  v_open numeric(18,3);
  v_q text := NULLIF(btrim(coalesce(p_q, '')), '');
BEGIN
  PERFORM app_private.require_any('reports.finance');
  SELECT coalesce(p_to, (now() AT TIME ZONE x.timezone)::date) INTO v_to FROM app.companies x WHERE x.id = c;

  -- جمع الحساب وجميع أبنائه في الشجرة (يدعم الحساب الرئيسي والفرعي والعمليات!)
  WITH RECURSIVE sub AS (
    SELECT a.id FROM app.accounts a WHERE a.company_id = c AND a.id = p_account
    UNION ALL
    SELECT ch.id FROM app.accounts ch JOIN sub ON ch.parent_id = sub.id WHERE ch.company_id = c
  )
  SELECT coalesce(sum(l.amount), 0) INTO v_open
  FROM app.journal_lines l
  JOIN sub ON sub.id = l.account_id
  WHERE l.company_id = c AND l.book = 'main'
    AND p_from IS NOT NULL AND l.entry_date < v_from
    AND (p_branch IS NULL OR l.branch_id = p_branch)
    AND (p_cost_center IS NULL OR l.cost_center_id = p_cost_center);

  RETURN QUERY
  WITH RECURSIVE sub AS (
    SELECT a.id FROM app.accounts a WHERE a.company_id = c AND a.id = p_account
    UNION ALL
    SELECT ch.id FROM app.accounts ch JOIN sub ON ch.parent_id = sub.id WHERE ch.company_id = c
  ),
  posted_rows AS (
    SELECT
      l.id, l.entry_id, e.no AS entry_no, l.entry_date, true AS is_posted,
      l.account_id, a.code AS account_code, a.name AS account_name,
      ca.id AS counter_account_id, ca.code AS counter_code, ca.name AS counter_name,
      CASE WHEN l.amount > 0 THEN l.amount ELSE 0 END::numeric(18,3) AS debit,
      CASE WHEN l.amount < 0 THEN -l.amount ELSE 0 END::numeric(18,3) AS credit,
      l.amount AS signed_amount,
      coalesce(l.memo, e.description, '') AS description,
      e.source_type,
      l.cost_center_id
    FROM app.journal_lines l
    JOIN sub ON sub.id = l.account_id
    JOIN app.accounts a ON a.company_id = c AND a.id = l.account_id
    JOIN app.journal_entries e ON e.company_id = c AND e.id = l.entry_id
    LEFT JOIN LATERAL (
      SELECT oa.id, oa.code, oa.name
      FROM app.journal_lines ol
      JOIN app.accounts oa ON oa.company_id = c AND oa.id = ol.account_id
      WHERE ol.company_id = c AND ol.entry_id = l.entry_id AND ol.line_no <> l.line_no
      ORDER BY abs(ol.amount) DESC LIMIT 1
    ) ca ON true
    WHERE l.company_id = c AND l.book = 'main'
      AND l.entry_date >= v_from AND l.entry_date <= v_to
      AND (p_branch IS NULL OR l.branch_id = p_branch)
      AND (p_cost_center IS NULL OR l.cost_center_id = p_cost_center)
      AND (p_counter_account IS NULL OR ca.id = p_counter_account)
      AND (v_q IS NULL OR coalesce(l.memo, '') ILIKE '%' || v_q || '%' OR coalesce(e.description, '') ILIKE '%' || v_q || '%')
  ),
  draft_rows AS (
    SELECT
      d.id, d.id AS entry_id, 0::bigint AS entry_no, d.doc_date AS entry_date, false AS is_posted,
      (ln ->> 'account')::uuid AS account_id, a.code AS account_code, a.name AS account_name,
      NULL::uuid AS counter_account_id, NULL::text AS counter_code, 'مسودة غير مرحّلة'::text AS counter_name,
      coalesce((ln ->> 'debit')::numeric(18,3), 0) AS debit,
      coalesce((ln ->> 'credit')::numeric(18,3), 0) AS credit,
      (coalesce((ln ->> 'debit')::numeric(18,3), 0) - coalesce((ln ->> 'credit')::numeric(18,3), 0))::numeric(18,3) AS signed_amount,
      coalesce(ln ->> 'memo', d.description, 'مسودة قيد') AS description,
      'draft'::text AS source_type,
      NULLIF(ln ->> 'cost_center', '')::uuid AS cost_center_id
    FROM app.journal_drafts d
    CROSS JOIN LATERAL jsonb_array_elements(d.lines) ln
    JOIN sub ON sub.id = (ln ->> 'account')::uuid
    JOIN app.accounts a ON a.company_id = c AND a.id = (ln ->> 'account')::uuid
    WHERE coalesce(p_include_unposted, false)
      AND d.company_id = c AND d.status <> 'posted'
      AND d.doc_date >= v_from AND d.doc_date <= v_to
      AND (p_branch IS NULL OR d.branch_id = p_branch)
      AND (v_q IS NULL OR coalesce(ln ->> 'memo', '') ILIKE '%' || v_q || '%' OR coalesce(d.description, '') ILIKE '%' || v_q || '%')
  ),
  all_rows AS (
    SELECT * FROM posted_rows
    UNION ALL
    SELECT * FROM draft_rows
  )
  SELECT
    r.id, r.entry_id, r.entry_no, r.entry_date, r.is_posted,
    r.account_id, r.account_code, r.account_name,
    r.counter_account_id, r.counter_code, r.counter_name,
    r.debit, r.credit, r.signed_amount,
    v_open,
    (v_open + sum(r.signed_amount) OVER (ORDER BY r.entry_date ASC, r.entry_no ASC, r.id ASC))::numeric(18,3) AS running,
    r.description, r.source_type, r.cost_center_id
  FROM all_rows r
  ORDER BY r.entry_date ASC, r.entry_no ASC, r.id ASC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_ledger_enhanced(uuid, date, date, uuid, uuid, uuid, text, boolean, uuid) TO qayd_app;

-- 7.4 دفتر أستاذ مراكز التكلفة
CREATE FUNCTION app.report_cost_center_ledger(
  p_cost_center uuid, p_from date, p_to date, p_after uuid
)
RETURNS TABLE (
  id uuid, entry_id uuid, entry_no bigint, entry_date date,
  cost_center_id uuid, cc_code text, cc_name text,
  account_id uuid, account_code text, account_name text,
  debit numeric(18,3), credit numeric(18,3), signed_amount numeric(18,3),
  description text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, '-infinity'::date);
  v_to date;
BEGIN
  PERFORM app_private.require_any('reports.finance');
  SELECT coalesce(p_to, (now() AT TIME ZONE x.timezone)::date) INTO v_to FROM app.companies x WHERE x.id = c;
  RETURN QUERY
  SELECT
    l.id, l.entry_id, e.no, l.entry_date,
    cc.id, cc.code, cc.name,
    a.id, a.code, a.name,
    CASE WHEN l.amount > 0 THEN l.amount ELSE 0 END::numeric(18,3),
    CASE WHEN l.amount < 0 THEN -l.amount ELSE 0 END::numeric(18,3),
    l.amount,
    coalesce(l.memo, e.description, '')
  FROM app.journal_lines l
  JOIN app.journal_entries e ON e.company_id = c AND e.id = l.entry_id
  JOIN app.cost_centers cc ON cc.company_id = c AND cc.id = l.cost_center_id
  JOIN app.accounts a ON a.company_id = c AND a.id = l.account_id
  WHERE l.company_id = c AND l.book = 'main'
    AND l.cost_center_id IS NOT NULL
    AND (p_cost_center IS NULL OR l.cost_center_id = p_cost_center)
    AND l.entry_date >= v_from AND l.entry_date <= v_to
    AND (p_after IS NULL OR l.id > p_after)
  ORDER BY l.entry_date ASC, e.no ASC, l.line_no ASC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_cost_center_ledger(uuid, date, date, uuid) TO qayd_app;

-- 7.5 ميزان المراجعة الشهري (12 شهراً أفقياً)
CREATE FUNCTION app.report_trial_balance_monthly(
  p_year integer, p_branch uuid, p_after uuid
)
RETURNS TABLE (
  id uuid, code text, name text, type text,
  m01 numeric(18,3), m02 numeric(18,3), m03 numeric(18,3), m04 numeric(18,3),
  m05 numeric(18,3), m06 numeric(18,3), m07 numeric(18,3), m08 numeric(18,3),
  m09 numeric(18,3), m10 numeric(18,3), m11 numeric(18,3), m12 numeric(18,3),
  total numeric(18,3)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_year integer := coalesce(p_year, extract(year FROM current_date)::integer);
BEGIN
  PERFORM app_private.require_any('reports.finance');
  RETURN QUERY
  SELECT
    a.id, a.code, a.name, a.type,
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 1), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 2), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 3), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 4), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 5), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 6), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 7), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 8), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 9), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 10), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 11), 0)::numeric(18,3),
    coalesce(sum(l.amount) FILTER (WHERE extract(month FROM l.entry_date) = 12), 0)::numeric(18,3),
    coalesce(sum(l.amount), 0)::numeric(18,3)
  FROM app.accounts a
  JOIN app.journal_lines l ON l.company_id = c AND l.account_id = a.id AND l.book = 'main'
  WHERE a.company_id = c
    AND extract(year FROM l.entry_date) = v_year
    AND (p_branch IS NULL OR l.branch_id = p_branch)
    AND (p_after IS NULL OR a.id > p_after)
  GROUP BY a.id, a.code, a.name, a.type
  ORDER BY a.code ASC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_trial_balance_monthly(integer, uuid, uuid) TO qayd_app;

-- 7.6 الموازنة التقديرية مقابل الفعلي
CREATE FUNCTION app.report_budget_vs_actual(
  p_year integer, p_branch uuid, p_after uuid
)
RETURNS TABLE (
  id uuid, account_id uuid, code text, name text, type text, closing_statement text,
  fiscal_year smallint, budget_amount numeric(18,3), actual_amount numeric(18,3),
  variance numeric(18,3), variance_pct numeric(10,2)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_year smallint := coalesce(p_year, extract(year FROM current_date)::integer)::smallint;
BEGIN
  PERFORM app_private.require_any('reports.finance');
  RETURN QUERY
  WITH act AS (
    SELECT l.account_id, sum(l.amount) AS net
    FROM app.journal_lines l
    WHERE l.company_id = c AND l.book = 'main'
      AND extract(year FROM l.entry_date) = v_year
      AND (p_branch IS NULL OR l.branch_id = p_branch)
    GROUP BY l.account_id
  )
  SELECT
    b.id, a.id, a.code, a.name, a.type, a.closing_statement,
    b.fiscal_year,
    b.annual_amount,
    abs(coalesce(act.net, 0))::numeric(18,3) AS actual_amount,
    (b.annual_amount - abs(coalesce(act.net, 0)))::numeric(18,3) AS variance,
    CASE WHEN b.annual_amount > 0 THEN round((abs(coalesce(act.net, 0)) / b.annual_amount) * 100, 2) ELSE 0 END::numeric(10,2)
  FROM app.account_budgets b
  JOIN app.accounts a ON a.company_id = c AND a.id = b.account_id
  LEFT JOIN act ON act.account_id = a.id
  WHERE b.company_id = c AND b.fiscal_year = v_year
    AND (p_after IS NULL OR b.id > p_after)
  ORDER BY a.code ASC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_budget_vs_actual(integer, uuid, uuid) TO qayd_app;

-- 7.7 تقرير التدفقات النقدية (تشغيلي / استثماري / تمويلي + تدفقات الشيكات المتوقعة)
CREATE FUNCTION app.report_cash_flow(
  p_from date, p_to date, p_branch uuid, p_after uuid
)
RETURNS TABLE (
  id uuid, section text, label text, inflow numeric(18,3), outflow numeric(18,3), net numeric(18,3)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, date_trunc('year', current_date)::date);
  v_to date;
BEGIN
  PERFORM app_private.require_any('reports.finance');
  SELECT coalesce(p_to, (now() AT TIME ZONE x.timezone)::date) INTO v_to FROM app.companies x WHERE x.id = c;

  RETURN QUERY
  WITH cash_accs AS (
    SELECT DISTINCT t.account_id FROM app.treasuries t WHERE t.company_id = c
  ),
  moves AS (
    SELECT
      l.amount,
      coalesce(ca.type, 'operating') AS counter_type,
      coalesce(ca.term, 'current') AS counter_term
    FROM app.journal_lines l
    JOIN cash_accs ca_self ON ca_self.account_id = l.account_id
    LEFT JOIN LATERAL (
      SELECT oa.type, oa.term
      FROM app.journal_lines ol
      JOIN app.accounts oa ON oa.company_id = c AND oa.id = ol.account_id
      WHERE ol.company_id = c AND ol.entry_id = l.entry_id AND ol.line_no <> l.line_no
      ORDER BY abs(ol.amount) DESC LIMIT 1
    ) ca ON true
    WHERE l.company_id = c AND l.book = 'main'
      AND l.entry_date >= v_from AND l.entry_date <= v_to
      AND (p_branch IS NULL OR l.branch_id = p_branch)
  ),
  buckets AS (
    SELECT
      CASE
        WHEN counter_type = 'asset' AND counter_term = 'non_current' THEN 'investing'
        WHEN counter_type = 'equity' OR (counter_type = 'liability' AND counter_term = 'non_current') THEN 'financing'
        ELSE 'operating'
      END AS sec,
      sum(CASE WHEN amount > 0 THEN amount ELSE 0 END)::numeric(18,3) AS inf,
      sum(CASE WHEN amount < 0 THEN -amount ELSE 0 END)::numeric(18,3) AS outf
    FROM moves
    GROUP BY 1
  ),
  chq AS (
    SELECT
      'cheques_expected'::text AS sec,
      coalesce(sum(ch.amount) FILTER (WHERE ch.kind = 'receivable' AND ch.status IN ('open', 'deposited')), 0)::numeric(18,3) AS inf,
      coalesce(sum(ch.amount) FILTER (WHERE ch.kind = 'payable' AND ch.status IN ('open', 'deposited')), 0)::numeric(18,3) AS outf
    FROM app.cheques ch
    WHERE ch.company_id = c AND ch.due_date >= v_from AND ch.due_date <= v_to
  )
  SELECT app_private.new_id(), s.sec, s.lbl, coalesce(b.inf, 0), coalesce(b.outf, 0), (coalesce(b.inf, 0) - coalesce(b.outf, 0))::numeric(18,3)
  FROM (VALUES
    ('operating', 'التدفقات النقدية من الأنشطة التشغيلية'),
    ('investing', 'التدفقات النقدية من الأنشطة الاستثمارية'),
    ('financing', 'التدفقات النقدية من الأنشطة التمويلية')
  ) AS s(sec, lbl)
  LEFT JOIN buckets b ON b.sec = s.sec
  UNION ALL
  SELECT app_private.new_id(), chq.sec, 'التدفقات المتوقعة من الشيكات والأوراق المالية المستحقة', chq.inf, chq.outf, (chq.inf - chq.outf)::numeric(18,3)
  FROM chq;
END $$;
GRANT EXECUTE ON FUNCTION app.report_cash_flow(date, date, uuid, uuid) TO qayd_app;

-- 7.8 تقرير المراجعة الداخلية والرقابة (قيود مراجعة/غير مراجعة، غير مرحّلة، مصروفات، عمليات ملغاة)
CREATE FUNCTION app.report_audit_controls(
  p_mode text, p_from date, p_to date, p_after uuid
)
RETURNS TABLE (
  id uuid, record_kind text, ref_no text, doc_date date,
  description text, amount numeric(18,3), status text,
  reviewed boolean, note text, entity_id uuid, version integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_mode text := coalesce(NULLIF(p_mode, ''), 'unreviewed');
  v_from date := coalesce(p_from, '-infinity'::date);
  v_to date;
BEGIN
  PERFORM app_private.require_any('reports.finance');
  SELECT coalesce(p_to, (now() AT TIME ZONE x.timezone)::date) INTO v_to FROM app.companies x WHERE x.id = c;

  IF v_mode IN ('reviewed', 'unreviewed', 'all_entries') THEN
    RETURN QUERY
    SELECT
      e.id, 'journal_entry'::text, '#' || e.no::text, e.entry_date,
      coalesce(e.description, e.reason, 'قيد يومية'),
      coalesce((SELECT sum(l.amount) FROM app.journal_lines l WHERE l.company_id = c AND l.entry_id = e.id AND l.amount > 0), 0)::numeric(18,3),
      CASE WHEN rv.entry_id IS NOT NULL THEN 'reviewed' ELSE 'unreviewed' END,
      (rv.entry_id IS NOT NULL),
      rv.note,
      e.id,
      1
    FROM app.journal_entries e
    LEFT JOIN app.journal_reviews rv ON rv.company_id = c AND rv.entry_id = e.id
    WHERE e.company_id = c
      AND e.entry_date >= v_from AND e.entry_date <= v_to
      AND (v_mode = 'all_entries' OR (v_mode = 'reviewed' AND rv.entry_id IS NOT NULL) OR (v_mode = 'unreviewed' AND rv.entry_id IS NULL))
      AND (p_after IS NULL OR e.id > p_after)
    ORDER BY e.entry_date DESC, e.no DESC
    LIMIT 201;

  ELSIF v_mode = 'unposted' THEN
    RETURN QUERY
    SELECT
      d.id, 'journal_draft'::text, 'DRAFT', d.doc_date,
      coalesce(d.description, d.reason, 'مسودة قيد غير مرحّلة'),
      coalesce((SELECT sum(coalesce((x ->> 'debit')::numeric(18,3), 0)) FROM jsonb_array_elements(d.lines) x), 0)::numeric(18,3),
      d.status,
      false,
      d.reason,
      d.id,
      d.version
    FROM app.journal_drafts d
    WHERE d.company_id = c AND d.status <> 'posted'
      AND d.doc_date >= v_from AND d.doc_date <= v_to
      AND (p_after IS NULL OR d.id > p_after)
    ORDER BY d.doc_date DESC, d.created_at DESC
    LIMIT 201;

  ELSIF v_mode IN ('expenses_supported', 'expenses_unsupported') THEN
    RETURN QUERY
    SELECT
      ex.id, 'expense'::text, 'EXP-' || ex.no::text, ex.expense_date,
      ex.description,
      ex.total,
      ex.status,
      (ex.party_id IS NOT NULL),
      CASE WHEN ex.party_id IS NOT NULL THEN 'مؤيد بفاتورة/جهة' ELSE 'بدون جهة/فاتورة مرفقة' END,
      coalesce(ex.entry_id, ex.id),
      ex.version
    FROM app.expenses ex
    WHERE ex.company_id = c
      AND ex.expense_date >= v_from AND ex.expense_date <= v_to
      AND ((v_mode = 'expenses_supported' AND ex.party_id IS NOT NULL) OR (v_mode = 'expenses_unsupported' AND ex.party_id IS NULL))
      AND (p_after IS NULL OR ex.id > p_after)
    ORDER BY ex.expense_date DESC, ex.no DESC
    LIMIT 201;

  ELSIF v_mode = 'cancelled' THEN
    RETURN QUERY
    SELECT
      co.id, co.entity_type, coalesce(co.reference_no, 'CANCEL'), co.cancelled_at::date,
      co.description,
      co.amount,
      co.status,
      (co.status = 'restored'),
      co.restore_note,
      co.entity_id,
      1
    FROM app.cancelled_operations co
    WHERE co.company_id = c
      AND co.cancelled_at::date >= v_from AND co.cancelled_at::date <= v_to
      AND (p_after IS NULL OR co.id > p_after)
    ORDER BY co.cancelled_at DESC
    LIMIT 201;
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION app.report_audit_controls(text, date, date, uuid) TO qayd_app;
