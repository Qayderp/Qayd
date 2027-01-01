-- الدفعة 18 (الترحيل 0164): وحدة الأصول الثابتة والإهلاك الشهري والاستبعاد وفق المعيار الدولي IAS 16
-- يشمل: سجل الأصول الثابتة، جدول تشغيل الإهلاك الشهري بمنع التكرار (company_id, asset_id, period_ym)،
-- قيود الإهلاك والاستبعاد المتوازنة (مع تحديث رصيد الخزينة عند البيع)، وقراءات لوحة التحكم.
SET LOCAL ROLE qayd_owner;

-- =============================================================================
-- 1) جدول الأصول الثابتة (app.fixed_assets) — معزول بالكامل بـ FORCE RLS
-- =============================================================================
CREATE TABLE app.fixed_assets (
  company_id               uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id                       uuid NOT NULL DEFAULT app_private.new_id(),
  asset_code               text NOT NULL CHECK (asset_code = btrim(asset_code) AND char_length(asset_code) BETWEEN 1 AND 40),
  name                     text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 160),
  category                 text NOT NULL DEFAULT 'معدات' CHECK (char_length(btrim(category)) BETWEEN 1 AND 80),
  branch_id                uuid NOT NULL,
  cost_center_id           uuid,
  custodian                text CHECK (custodian IS NULL OR char_length(custodian) <= 120),
  location                 text CHECK (location IS NULL OR char_length(location) <= 160),
  acquisition_date         date NOT NULL,
  ready_date               date NOT NULL,
  acquisition_cost         numeric(18,3) NOT NULL CHECK (acquisition_cost > 0),
  salvage_value            numeric(18,3) NOT NULL DEFAULT 0 CHECK (salvage_value >= 0 AND salvage_value < acquisition_cost),
  useful_life_months       integer NOT NULL CHECK (useful_life_months BETWEEN 1 AND 1200),
  depreciation_method      text NOT NULL DEFAULT 'straight_line' CHECK (depreciation_method IN ('straight_line', 'declining_balance')),
  declining_rate_pct       numeric(6,3) CHECK (declining_rate_pct IS NULL OR (declining_rate_pct > 0 AND declining_rate_pct <= 100)),
  accumulated_depreciation numeric(18,3) NOT NULL DEFAULT 0 CHECK (accumulated_depreciation >= 0),
  asset_account_id         uuid NOT NULL,
  accum_depr_account_id    uuid NOT NULL,
  depr_expense_account_id  uuid NOT NULL,
  status                   text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'fully_depreciated', 'disposed')),
  disposed_at              date,
  disposal_proceeds        numeric(18,3) CHECK (disposal_proceeds IS NULL OR disposal_proceeds >= 0),
  disposal_gain_loss       numeric(18,3),
  disposal_entry_id        uuid,
  notes                    text CHECK (notes IS NULL OR char_length(notes) <= 500),
  version                  integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by               uuid NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, asset_code),
  CHECK (ready_date >= acquisition_date),
  CHECK (accumulated_depreciation <= acquisition_cost - salvage_value),
  FOREIGN KEY (company_id, branch_id) REFERENCES app.branches (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, cost_center_id) REFERENCES app.cost_centers (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, asset_account_id) REFERENCES app.accounts (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, accum_depr_account_id) REFERENCES app.accounts (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, depr_expense_account_id) REFERENCES app.accounts (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, disposal_entry_id) REFERENCES app.journal_entries (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

ALTER TABLE app.fixed_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.fixed_assets FORCE ROW LEVEL SECURITY;
CREATE POLICY fixed_assets_tenant ON app.fixed_assets
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());

CREATE INDEX fixed_assets_status_ready_idx ON app.fixed_assets (company_id, status, ready_date);
CREATE INDEX fixed_assets_branch_idx ON app.fixed_assets (company_id, branch_id, status);

-- =============================================================================
-- 2) جداول تشغيل وسطور الإهلاك الشهري (app.depreciation_runs & app.depreciation_lines)
-- =============================================================================
CREATE TABLE app.depreciation_runs (
  company_id   uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id           uuid NOT NULL DEFAULT app_private.new_id(),
  period_ym    text NOT NULL CHECK (period_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  run_date     date NOT NULL,
  branch_id    uuid NOT NULL,
  assets_count integer NOT NULL DEFAULT 0 CHECK (assets_count >= 0),
  total_amount numeric(18,3) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  entry_id     uuid,
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, branch_id) REFERENCES app.branches (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, entry_id) REFERENCES app.journal_entries (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

ALTER TABLE app.depreciation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.depreciation_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY depreciation_runs_tenant ON app.depreciation_runs
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());

CREATE INDEX depreciation_runs_period_idx ON app.depreciation_runs (company_id, period_ym DESC, id DESC);

CREATE TABLE app.depreciation_lines (
  company_id   uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id           uuid NOT NULL DEFAULT app_private.new_id(),
  run_id       uuid NOT NULL,
  asset_id     uuid NOT NULL,
  period_ym    text NOT NULL CHECK (period_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  amount       numeric(18,3) NOT NULL CHECK (amount > 0),
  accum_before numeric(18,3) NOT NULL CHECK (accum_before >= 0),
  accum_after  numeric(18,3) NOT NULL CHECK (accum_after > accum_before),
  nbv_after    numeric(18,3) NOT NULL CHECK (nbv_after >= 0),
  entry_id     uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, asset_id, period_ym),
  FOREIGN KEY (company_id, run_id) REFERENCES app.depreciation_runs (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, asset_id) REFERENCES app.fixed_assets (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, entry_id) REFERENCES app.journal_entries (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

ALTER TABLE app.depreciation_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.depreciation_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY depreciation_lines_tenant ON app.depreciation_lines
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());

CREATE INDEX depreciation_lines_asset_idx ON app.depreciation_lines (company_id, asset_id, period_ym DESC);

-- =============================================================================
-- 3) دالة مساعدة لترحيل قيد محاسبي متوازن للأصول الثابتة (إهلاك / استبعاد)
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.post_asset_journal(
  p_op uuid,
  p_branch uuid,
  p_date date,
  p_lines jsonb,
  p_desc text,
  p_reason text,
  p_source_type text,
  p_source_id uuid
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_cur text;
  v_period uuid;
  v_no bigint;
  v_seq smallint;
  v_entry uuid := app_private.new_id();
  v_sum numeric(18,3);
  v_cnt integer;
  v_has_tr boolean := false;
  v_lock_lines jsonb;
  v_line jsonb;
  v_line_no smallint := 0;
BEGIN
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' THEN
    PERFORM app_private.invalid('lines');
  END IF;

  SELECT count(*), coalesce(sum((x ->> 'amount')::numeric(18,3)), 0)
  INTO v_cnt, v_sum
  FROM jsonb_array_elements(p_lines) x;

  IF v_cnt < 2 OR v_sum <> 0 THEN
    RAISE EXCEPTION 'unbalanced asset journal entry (sum=%)', v_sum USING ERRCODE = 'QDBAL';
  END IF;

  PERFORM app_private.lock_period_shared(c);
  v_period := app_private.check_posting_date(c, p_date, 'manual', ARRAY[p_branch]);
  SELECT x.base_currency INTO v_cur FROM app.companies x WHERE x.id = c;

  SELECT
    coalesce(bool_or(NULLIF(x ->> 'treasury_id', '') IS NOT NULL), false),
    coalesce(jsonb_agg(jsonb_build_object(
      'account_id', (x ->> 'account_id')::uuid,
      'amount', (x ->> 'amount')::numeric(18,3),
      'amount_tx', (x ->> 'amount')::numeric(18,3),
      'currency', v_cur,
      'treasury_id', NULLIF(x ->> 'treasury_id', '')::uuid,
      'party_id', NULL
    )), '[]'::jsonb)
  INTO v_has_tr, v_lock_lines
  FROM jsonb_array_elements(p_lines) x;

  PERFORM app_private.lock_subledgers(c, v_cur, v_lock_lines);

  v_no := app_private.next_document_no(p_branch, 'journal', extract(year FROM p_date)::int);
  SELECT coalesce(max(e.entry_seq), 0)::smallint + 1 INTO v_seq
  FROM app.journal_entries e WHERE e.company_id = c AND e.operation_id = p_op;

  INSERT INTO app.journal_entries (
    company_id, id, book, kind, branch_id, year, no, entry_date, period_id,
    actor_id, operation_id, entry_seq, source_type, source_id, description, reason
  ) VALUES (
    c, v_entry, 'main', 'manual', p_branch, extract(year FROM p_date)::smallint, v_no, p_date, v_period,
    app.user_id(), p_op, v_seq,
    p_source_type, p_source_id,
    left(p_desc, 300),
    left(CASE WHEN char_length(coalesce(p_reason, '')) >= 3 THEN p_reason ELSE 'قيد أصول ثابتة IAS 16' END, 300)
  );

  FOR v_line IN SELECT x FROM jsonb_array_elements(p_lines) x LOOP
    v_line_no := v_line_no + 1;
    INSERT INTO app.journal_lines (
      company_id, entry_id, line_no, book, entry_date, account_id,
      amount, currency, amount_tx, rate, branch_id, cost_center_id, treasury_id, memo
    ) VALUES (
      c, v_entry, v_line_no, 'main', p_date,
      (v_line ->> 'account_id')::uuid,
      (v_line ->> 'amount')::numeric(18,3),
      v_cur,
      (v_line ->> 'amount')::numeric(18,3),
      1,
      p_branch,
      NULLIF(v_line ->> 'cost_center_id', '')::uuid,
      NULLIF(v_line ->> 'treasury_id', '')::uuid,
      left(coalesce(NULLIF(v_line ->> 'memo', ''), p_desc), 200)
    );
  END LOOP;

  PERFORM app_private.apply_subledgers(c, v_entry, v_cur, false, v_has_tr);
  RETURN v_entry;
END $$;

-- =============================================================================
-- 4) تسجيل أوامر الأصول الثابتة في app.command_types
-- =============================================================================
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (
  type, version, scope, handler, permission, scope_source, risk,
  requires_reason, needs_version, locks_company, max_lines, payload_keys,
  audited, audit_kind, audit_key, audit_fields
) VALUES
  (
    'assets.save', 1, 'company', 'do_assets_save', 'accounting.rules.manage', 'company', 'normal',
    false, false, false, 1,
    '{id,asset_code,name,category,branch,cost_center,custodian,location,acquisition_date,ready_date,acquisition_cost,salvage_value,useful_life_months,depreciation_method,declining_rate_pct,asset_account,accum_depr_account,depr_expense_account,notes}',
    true, NULL, NULL, '{}'
  ),
  (
    'assets.run_depreciation', 1, 'company', 'do_assets_run_depreciation', 'journal.post', 'entity', 'high',
    false, false, false, 1,
    '{period_ym,branch,date,reason}',
    true, NULL, NULL, '{}'
  ),
  (
    'assets.dispose', 1, 'company', 'do_assets_dispose', 'journal.post', 'entity', 'high',
    false, false, false, 1,
    '{asset,date,proceeds,treasury,gain_loss_account,reason}',
    true, NULL, NULL, '{}'
  )
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- =============================================================================
-- 5) أمر حفظ / تعديل أصل ثابت (assets.save)
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.do_assets_save(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := NULLIF(p ->> 'id', '')::uuid;
  v_code text := btrim(coalesce(p ->> 'asset_code', ''));
  v_name text := btrim(coalesce(p ->> 'name', ''));
  v_cat text := coalesce(NULLIF(btrim(coalesce(p ->> 'category', '')), ''), 'معدات');
  v_branch uuid := (p ->> 'branch')::uuid;
  v_cc uuid := NULLIF(p ->> 'cost_center', '')::uuid;
  v_custodian text := NULLIF(btrim(coalesce(p ->> 'custodian', '')), '');
  v_location text := NULLIF(btrim(coalesce(p ->> 'location', '')), '');
  v_acq_date date := app_private.date_arg(p ->> 'acquisition_date', 'acquisition_date');
  v_ready_date date := coalesce(
    CASE WHEN NULLIF(p ->> 'ready_date', '') IS NOT NULL THEN app_private.date_arg(p ->> 'ready_date', 'ready_date') END,
    v_acq_date
  );
  v_cost numeric(18,3) := round((p ->> 'acquisition_cost')::numeric, 3);
  v_salvage numeric(18,3) := round(coalesce(NULLIF(p ->> 'salvage_value', '')::numeric, 0), 3);
  v_life integer := (p ->> 'useful_life_months')::integer;
  v_method text := coalesce(NULLIF(btrim(coalesce(p ->> 'depreciation_method', '')), ''), 'straight_line');
  v_decl_rate numeric(6,3) := CASE WHEN NULLIF(p ->> 'declining_rate_pct', '') IS NOT NULL THEN round((p ->> 'declining_rate_pct')::numeric, 3) END;
  v_asset_acc uuid := (p ->> 'asset_account')::uuid;
  v_accum_acc uuid := (p ->> 'accum_depr_account')::uuid;
  v_exp_acc uuid := (p ->> 'depr_expense_account')::uuid;
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  v_existing app.fixed_assets;
  v_new_id uuid;
  v_ver integer;
BEGIN
  PERFORM app_private.require_any('accounting.rules.manage');

  IF char_length(v_code) NOT BETWEEN 1 AND 40 THEN PERFORM app_private.invalid('asset_code'); END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 160 THEN PERFORM app_private.invalid('name'); END IF;
  IF v_ready_date < v_acq_date THEN PERFORM app_private.invalid('ready_date'); END IF;
  IF v_cost <= 0 THEN PERFORM app_private.invalid('acquisition_cost'); END IF;
  IF v_salvage < 0 OR v_salvage >= v_cost THEN PERFORM app_private.invalid('salvage_value'); END IF;
  IF v_life < 1 OR v_life > 1200 THEN PERFORM app_private.invalid('useful_life_months'); END IF;
  IF v_method NOT IN ('straight_line', 'declining_balance') THEN PERFORM app_private.invalid('depreciation_method'); END IF;
  IF v_decl_rate IS NOT NULL AND (v_decl_rate <= 0 OR v_decl_rate > 100) THEN PERFORM app_private.invalid('declining_rate_pct'); END IF;

  -- التحقق من صلاحية الحسابات الثلاثة في دليل الحسابات (حسابات ترحيل نشطة)
  IF NOT EXISTS (SELECT 1 FROM app.accounts a WHERE a.company_id = c AND a.id = v_asset_acc AND a.is_posting = true AND a.status = 'active' AND a.type = 'asset') THEN
    PERFORM app_private.invalid('asset_account');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.accounts a WHERE a.company_id = c AND a.id = v_accum_acc AND a.is_posting = true AND a.status = 'active' AND a.type = 'asset') THEN
    PERFORM app_private.invalid('accum_depr_account');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.accounts a WHERE a.company_id = c AND a.id = v_exp_acc AND a.is_posting = true AND a.status = 'active' AND a.type = 'expense') THEN
    PERFORM app_private.invalid('depr_expense_account');
  END IF;

  IF v_id IS NULL THEN
    v_new_id := app_private.new_id();
    INSERT INTO app.fixed_assets (
      company_id, id, asset_code, name, category, branch_id, cost_center_id,
      custodian, location, acquisition_date, ready_date,
      acquisition_cost, salvage_value, useful_life_months,
      depreciation_method, declining_rate_pct,
      asset_account_id, accum_depr_account_id, depr_expense_account_id,
      notes, created_by
    ) VALUES (
      c, v_new_id, v_code, v_name, v_cat, v_branch, v_cc,
      v_custodian, v_location, v_acq_date, v_ready_date,
      v_cost, v_salvage, v_life,
      v_method, v_decl_rate,
      v_asset_acc, v_accum_acc, v_exp_acc,
      v_notes, app.user_id()
    );
    v_ver := 1;
    PERFORM app_private.record_company_event(c, app.user_id(), 'fixed_asset_created', v_new_id);
  ELSE
    SELECT * INTO v_existing FROM app.fixed_assets f WHERE f.company_id = c AND f.id = v_id FOR UPDATE;
    IF v_existing.id IS NULL THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_existing.status = 'disposed' THEN
      RAISE EXCEPTION 'asset is disposed' USING ERRCODE = 'QDSTA', DETAIL = 'ALREADY_DISPOSED';
    END IF;
    -- لا يجوز تعديل تكلفة الاقتناء أو تاريخ الجاهزية بعد بدء الإهلاك؛ التعديلات الأخرى بأثر مستقبلي (IAS 8)
    IF v_existing.accumulated_depreciation > 0 AND v_cost <> v_existing.acquisition_cost THEN
      PERFORM app_private.invalid('acquisition_cost');
    END IF;
    IF v_existing.accumulated_depreciation > (v_cost - v_salvage) THEN
      PERFORM app_private.invalid('salvage_value');
    END IF;

    UPDATE app.fixed_assets
    SET asset_code = v_code,
        name = v_name,
        category = v_cat,
        branch_id = v_branch,
        cost_center_id = v_cc,
        custodian = v_custodian,
        location = v_location,
        acquisition_date = v_acq_date,
        ready_date = v_ready_date,
        acquisition_cost = v_cost,
        salvage_value = v_salvage,
        useful_life_months = v_life,
        depreciation_method = v_method,
        declining_rate_pct = v_decl_rate,
        asset_account_id = v_asset_acc,
        accum_depr_account_id = v_accum_acc,
        depr_expense_account_id = v_exp_acc,
        status = CASE WHEN accumulated_depreciation >= (v_cost - v_salvage) THEN 'fully_depreciated' ELSE 'active' END,
        notes = v_notes,
        version = version + 1,
        updated_at = now()
    WHERE company_id = c AND id = v_id
    RETURNING version INTO v_ver;

    v_new_id := v_id;
    PERFORM app_private.record_company_event(c, app.user_id(), 'fixed_asset_updated', v_new_id);
  END IF;

  RETURN jsonb_build_object(
    'type', 'fixed_asset',
    'id', v_new_id,
    'assetCode', v_code,
    'version', v_ver
  );
END $$;

-- =============================================================================
-- 6) أمر تشغيل الإهلاك الشهري (assets.run_depreciation)
--    يُرحّل قيداً متوازناً لكل فرع ويمنع الإهلاك المكرر بالقيد الفريد (company_id, asset_id, period_ym).
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.do_assets_run_depreciation(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_period_ym text := btrim(coalesce(p ->> 'period_ym', ''));
  v_branch_filter uuid := NULLIF(p ->> 'branch', '')::uuid;
  v_period_start date;
  v_period_end date;
  v_run_date date;
  v_reason text := coalesce(NULLIF(btrim(coalesce(p ->> 'reason', '')), ''), 'تشغيل الإهلاك الشهري للأصول الثابتة ' || v_period_ym);
  v_br record;
  v_a app.fixed_assets;
  v_depr_base numeric(18,3);
  v_remaining numeric(18,3);
  v_nbv numeric(18,3);
  v_rate numeric(10,6);
  v_raw numeric(18,3);
  v_amt numeric(18,3);
  v_accum_after numeric(18,3);
  v_run_id uuid;
  v_entry_id uuid;
  v_jlines jsonb;
  v_plan jsonb;
  v_pl jsonb;
  v_br_total numeric(18,3);
  v_br_cnt integer;
  v_runs_out jsonb := '[]'::jsonb;
  v_grand_total numeric(18,3) := 0;
  v_grand_cnt integer := 0;
BEGIN
  IF v_period_ym !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    PERFORM app_private.invalid('period_ym');
  END IF;

  v_period_start := to_date(v_period_ym || '-01', 'YYYY-MM-DD');
  v_period_end := (v_period_start + interval '1 month - 1 day')::date;
  v_run_date := coalesce(
    CASE WHEN NULLIF(p ->> 'date', '') IS NOT NULL THEN app_private.date_arg(p ->> 'date', 'date') END,
    v_period_end
  );

  IF v_branch_filter IS NOT NULL THEN
    PERFORM app_private.require_actor('journal.post', v_branch_filter);
  ELSE
    PERFORM app_private.require_any('journal.post');
  END IF;

  FOR v_br IN
    SELECT DISTINCT f.branch_id
    FROM app.fixed_assets f
    WHERE f.company_id = c
      AND f.status = 'active'
      AND f.ready_date <= v_period_end
      AND (v_branch_filter IS NULL OR f.branch_id = v_branch_filter)
      AND NOT EXISTS (
        SELECT 1 FROM app.depreciation_lines dl
        WHERE dl.company_id = c AND dl.asset_id = f.id AND dl.period_ym = v_period_ym
      )
    ORDER BY f.branch_id
  LOOP
    PERFORM app_private.require_actor('journal.post', v_br.branch_id);

    v_jlines := '[]'::jsonb;
    v_plan := '[]'::jsonb;
    v_br_total := 0;
    v_br_cnt := 0;

    FOR v_a IN
      SELECT * FROM app.fixed_assets f
      WHERE f.company_id = c
        AND f.branch_id = v_br.branch_id
        AND f.status = 'active'
        AND f.ready_date <= v_period_end
        AND NOT EXISTS (
          SELECT 1 FROM app.depreciation_lines dl
          WHERE dl.company_id = c AND dl.asset_id = f.id AND dl.period_ym = v_period_ym
        )
      ORDER BY f.asset_code, f.id
      FOR UPDATE
    LOOP
      v_depr_base := v_a.acquisition_cost - v_a.salvage_value;
      v_remaining := v_depr_base - v_a.accumulated_depreciation;
      IF v_remaining <= 0 THEN
        UPDATE app.fixed_assets
        SET status = 'fully_depreciated', version = version + 1, updated_at = now()
        WHERE company_id = c AND id = v_a.id;
        CONTINUE;
      END IF;

      IF v_a.depreciation_method = 'straight_line' THEN
        v_raw := round(v_depr_base / v_a.useful_life_months::numeric, 3);
      ELSE
        -- القسط المتناقص (الضعف السنوي افتراضياً إذا لم تُحدد نسبة)
        v_rate := coalesce(v_a.declining_rate_pct, LEAST(100.0, round(2400.0 / v_a.useful_life_months::numeric, 3)));
        v_nbv := v_a.acquisition_cost - v_a.accumulated_depreciation;
        v_raw := round(v_nbv * (v_rate / 100.0) / 12.0, 3);
      END IF;

      v_amt := LEAST(GREATEST(v_raw, 0.001), v_remaining);
      v_accum_after := round(v_a.accumulated_depreciation + v_amt, 3);

      v_jlines := v_jlines || jsonb_build_array(
        jsonb_build_object(
          'account_id', v_a.depr_expense_account_id,
          'amount', v_amt,
          'cost_center_id', v_a.cost_center_id,
          'memo', 'مصروف إهلاك ' || v_a.asset_code || ' — ' || v_a.name || ' (' || v_period_ym || ')'
        ),
        jsonb_build_object(
          'account_id', v_a.accum_depr_account_id,
          'amount', -v_amt,
          'cost_center_id', v_a.cost_center_id,
          'memo', 'مجمع إهلاك ' || v_a.asset_code || ' — ' || v_a.name || ' (' || v_period_ym || ')'
        )
      );

      v_plan := v_plan || jsonb_build_array(jsonb_build_object(
        'asset_id', v_a.id,
        'amount', v_amt,
        'accum_before', v_a.accumulated_depreciation,
        'accum_after', v_accum_after,
        'nbv_after', round(v_a.acquisition_cost - v_accum_after, 3),
        'fully', (v_accum_after >= v_depr_base)
      ));

      v_br_total := round(v_br_total + v_amt, 3);
      v_br_cnt := v_br_cnt + 1;
    END LOOP;

    IF v_br_cnt = 0 THEN
      CONTINUE;
    END IF;

    v_run_id := app_private.new_id();
    v_entry_id := app_private.post_asset_journal(
      p_op,
      v_br.branch_id,
      v_run_date,
      v_jlines,
      'قيد إهلاك الأصول الثابتة لفترة ' || v_period_ym,
      v_reason,
      'asset_depreciation',
      v_run_id
    );

    INSERT INTO app.depreciation_runs (
      company_id, id, period_ym, run_date, branch_id, assets_count, total_amount, entry_id, created_by
    ) VALUES (
      c, v_run_id, v_period_ym, v_run_date, v_br.branch_id, v_br_cnt, v_br_total, v_entry_id, app.user_id()
    );

    FOR v_pl IN SELECT x FROM jsonb_array_elements(v_plan) x LOOP
      INSERT INTO app.depreciation_lines (
        company_id, run_id, asset_id, period_ym, amount, accum_before, accum_after, nbv_after, entry_id
      ) VALUES (
        c, v_run_id, (v_pl ->> 'asset_id')::uuid, v_period_ym,
        (v_pl ->> 'amount')::numeric(18,3),
        (v_pl ->> 'accum_before')::numeric(18,3),
        (v_pl ->> 'accum_after')::numeric(18,3),
        (v_pl ->> 'nbv_after')::numeric(18,3),
        v_entry_id
      );

      UPDATE app.fixed_assets
      SET accumulated_depreciation = (v_pl ->> 'accum_after')::numeric(18,3),
          status = CASE WHEN (v_pl ->> 'fully')::boolean THEN 'fully_depreciated' ELSE 'active' END,
          version = version + 1,
          updated_at = now()
      WHERE company_id = c AND id = (v_pl ->> 'asset_id')::uuid;
    END LOOP;

    PERFORM app_private.record_company_event(c, app.user_id(), 'depreciation_run_posted', v_run_id);

    v_runs_out := v_runs_out || jsonb_build_array(jsonb_build_object(
      'runId', v_run_id,
      'branchId', v_br.branch_id,
      'entryId', v_entry_id,
      'assetsCount', v_br_cnt,
      'totalAmount', v_br_total
    ));
    v_grand_total := round(v_grand_total + v_br_total, 3);
    v_grand_cnt := v_grand_cnt + v_br_cnt;
  END LOOP;

  IF v_grand_cnt = 0 THEN
    RAISE EXCEPTION 'no eligible assets for period %', v_period_ym USING ERRCODE = 'QDSTA', DETAIL = 'NO_ELIGIBLE_ASSETS';
  END IF;

  RETURN jsonb_build_object(
    'type', 'depreciation_run',
    'periodYm', v_period_ym,
    'runDate', v_run_date,
    'assetsCount', v_grand_cnt,
    'totalAmount', v_grand_total,
    'runs', v_runs_out
  );
END $$;

-- =============================================================================
-- 7) أمر استبعاد / بيع أصل ثابت (assets.dispose) وفق IAS 16 §67-72
--    يثبت المتحصلات (إن وُجدت في الخزينة)، يغلق مجمع الإهلاك وتكلفة الأصل، ويثبت ربح أو خسارة الاستبعاد.
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.do_assets_dispose(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_asset_id uuid := (p ->> 'asset')::uuid;
  v_date date := app_private.date_arg(p ->> 'date', 'date');
  v_proceeds numeric(18,3) := round(coalesce(NULLIF(p ->> 'proceeds', '')::numeric, 0), 3);
  v_treasury_id uuid := NULLIF(p ->> 'treasury', '')::uuid;
  v_gl_acc uuid := NULLIF(p ->> 'gain_loss_account', '')::uuid;
  v_reason text := coalesce(NULLIF(btrim(coalesce(p ->> 'reason', '')), ''), 'استبعاد أصل ثابت وفق IAS 16');
  v_a app.fixed_assets;
  v_tr app.treasuries;
  v_cur text;
  v_nbv numeric(18,3);
  v_gain_loss numeric(18,3);
  v_lines jsonb := '[]'::jsonb;
  v_entry_id uuid;
BEGIN
  IF v_proceeds < 0 THEN
    PERFORM app_private.invalid('proceeds');
  END IF;

  SELECT * INTO v_a FROM app.fixed_assets f WHERE f.company_id = c AND f.id = v_asset_id FOR UPDATE;
  IF v_a.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM app_private.require_actor('journal.post', v_a.branch_id);

  IF v_a.status = 'disposed' THEN
    RAISE EXCEPTION 'asset already disposed' USING ERRCODE = 'QDSTA', DETAIL = 'ALREADY_DISPOSED';
  END IF;
  IF v_date < v_a.acquisition_date THEN
    PERFORM app_private.invalid('date');
  END IF;

  SELECT x.base_currency INTO v_cur FROM app.companies x WHERE x.id = c;
  v_nbv := round(v_a.acquisition_cost - v_a.accumulated_depreciation, 3);
  v_gain_loss := round(v_proceeds - v_nbv, 3);

  -- 1. متحصلات البيع في الخزينة (مدين)
  IF v_proceeds > 0 THEN
    IF v_treasury_id IS NULL THEN
      PERFORM app_private.invalid('treasury');
    END IF;
    SELECT * INTO v_tr FROM app.treasuries t WHERE t.company_id = c AND t.id = v_treasury_id AND t.status = 'active';
    IF v_tr.id IS NULL OR v_tr.currency <> v_cur THEN
      PERFORM app_private.invalid('treasury');
    END IF;
    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'account_id', v_tr.account_id,
      'amount', v_proceeds,
      'treasury_id', v_tr.id,
      'cost_center_id', v_a.cost_center_id,
      'memo', 'متحصلات بيع الأصل الثابت ' || v_a.asset_code || ' — ' || v_a.name
    ));
  END IF;

  -- 2. إقفال مجمع الإهلاك (مدين)
  IF v_a.accumulated_depreciation > 0 THEN
    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'account_id', v_a.accum_depr_account_id,
      'amount', v_a.accumulated_depreciation,
      'cost_center_id', v_a.cost_center_id,
      'memo', 'إقفال مجمع إهلاك الأصل ' || v_a.asset_code
    ));
  END IF;

  -- 3. إقفال التكلفة التاريخية للأصل الثابت (دائن)
  v_lines := v_lines || jsonb_build_array(jsonb_build_object(
    'account_id', v_a.asset_account_id,
    'amount', -v_a.acquisition_cost,
    'cost_center_id', v_a.cost_center_id,
    'memo', 'إلغاء الاعتراف بالأصل الثابت ' || v_a.asset_code || ' — ' || v_a.name
  ));

  -- 4. ربح (دائن) أو خسارة (مدين) استبعاد الأصول الثابتة
  IF v_gain_loss <> 0 THEN
    IF v_gl_acc IS NULL OR NOT EXISTS (
      SELECT 1 FROM app.accounts a
      WHERE a.company_id = c AND a.id = v_gl_acc AND a.is_posting = true AND a.status = 'active'
        AND a.type IN ('income', 'expense')
    ) THEN
      PERFORM app_private.invalid('gain_loss_account');
    END IF;
    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'account_id', v_gl_acc,
      'amount', -v_gain_loss,
      'cost_center_id', v_a.cost_center_id,
      'memo', CASE WHEN v_gain_loss > 0 THEN 'أرباح استبعاد أصل ثابت ' ELSE 'خسائر استبعاد أصل ثابت ' END || v_a.asset_code
    ));
  END IF;

  v_entry_id := app_private.post_asset_journal(
    p_op,
    v_a.branch_id,
    v_date,
    v_lines,
    'استبعاد الأصل الثابت ' || v_a.asset_code || ' — ' || v_a.name,
    v_reason,
    'asset_disposal',
    v_a.id
  );

  UPDATE app.fixed_assets
  SET status = 'disposed',
      disposed_at = v_date,
      disposal_proceeds = v_proceeds,
      disposal_gain_loss = v_gain_loss,
      disposal_entry_id = v_entry_id,
      version = version + 1,
      updated_at = now()
  WHERE company_id = c AND id = v_a.id;

  PERFORM app_private.record_company_event(c, app.user_id(), 'fixed_asset_disposed', v_a.id);

  RETURN jsonb_build_object(
    'type', 'fixed_asset_disposal',
    'id', v_a.id,
    'entryId', v_entry_id,
    'nbv', v_nbv,
    'proceeds', v_proceeds,
    'gainLoss', v_gain_loss
  );
END $$;

-- =============================================================================
-- 8) دوال القراءة لسجل الأصول الثابتة ودورات الإهلاك (ممنوحة لـ qayd_app)
-- =============================================================================
CREATE OR REPLACE FUNCTION app.list_fixed_assets(p_status text, p_branch uuid, p_after uuid)
RETURNS TABLE (
  id uuid,
  asset_code text,
  name text,
  category text,
  branch_id uuid,
  branch_name text,
  cost_center_id uuid,
  custodian text,
  location text,
  acquisition_date date,
  ready_date date,
  acquisition_cost numeric(18,3),
  salvage_value numeric(18,3),
  useful_life_months integer,
  depreciation_method text,
  declining_rate_pct numeric(6,3),
  accumulated_depreciation numeric(18,3),
  net_book_value numeric(18,3),
  asset_account_id uuid,
  accum_depr_account_id uuid,
  depr_expense_account_id uuid,
  status text,
  disposed_at date,
  disposal_proceeds numeric(18,3),
  disposal_gain_loss numeric(18,3),
  disposal_entry_id uuid,
  version integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT app_private.has_any_scope('{accounting.rules.manage,reports.finance,journal.post}') THEN
    PERFORM app_private.require_any('reports.finance');
  END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('active', 'fully_depreciated', 'disposed') THEN
    PERFORM app_private.invalid('status');
  END IF;

  RETURN QUERY
  SELECT
    f.id, f.asset_code, f.name, f.category, f.branch_id, b.name,
    f.cost_center_id, f.custodian, f.location, f.acquisition_date, f.ready_date,
    f.acquisition_cost, f.salvage_value, f.useful_life_months, f.depreciation_method, f.declining_rate_pct,
    f.accumulated_depreciation,
    round(f.acquisition_cost - f.accumulated_depreciation, 3)::numeric(18,3) AS net_book_value,
    f.asset_account_id, f.accum_depr_account_id, f.depr_expense_account_id,
    f.status, f.disposed_at, f.disposal_proceeds, f.disposal_gain_loss, f.disposal_entry_id, f.version
  FROM app.fixed_assets f
  JOIN app.branches b ON b.company_id = f.company_id AND b.id = f.branch_id
  WHERE f.company_id = c
    AND (p_status IS NULL OR f.status = p_status)
    AND (p_branch IS NULL OR f.branch_id = p_branch)
    AND (p_after IS NULL OR f.id < p_after)
  ORDER BY f.id DESC
  LIMIT 101;
END $$;

CREATE OR REPLACE FUNCTION app.read_fixed_asset(p_asset uuid)
RETURNS TABLE (id uuid, asset jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  f app.fixed_assets;
  v_hist jsonb;
BEGIN
  IF NOT app_private.has_any_scope('{accounting.rules.manage,reports.finance,journal.post}') THEN
    PERFORM app_private.require_any('reports.finance');
  END IF;

  SELECT * INTO f FROM app.fixed_assets x WHERE x.company_id = c AND x.id = p_asset;
  IF f.id IS NULL THEN
    RETURN;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', dl.id,
    'runId', dl.run_id,
    'periodYm', dl.period_ym,
    'amount', dl.amount,
    'accumBefore', dl.accum_before,
    'accumAfter', dl.accum_after,
    'nbvAfter', dl.nbv_after,
    'entryId', dl.entry_id,
    'createdAt', dl.created_at
  ) ORDER BY dl.period_ym DESC), '[]'::jsonb)
  INTO v_hist
  FROM app.depreciation_lines dl
  WHERE dl.company_id = c AND dl.asset_id = f.id;

  id := f.id;
  asset := jsonb_build_object(
    'id', f.id,
    'assetCode', f.asset_code,
    'name', f.name,
    'category', f.category,
    'branchId', f.branch_id,
    'branchName', (SELECT b.name FROM app.branches b WHERE b.company_id = c AND b.id = f.branch_id),
    'costCenterId', f.cost_center_id,
    'custodian', f.custodian,
    'location', f.location,
    'acquisitionDate', f.acquisition_date,
    'readyDate', f.ready_date,
    'acquisitionCost', f.acquisition_cost,
    'salvageValue', f.salvage_value,
    'usefulLifeMonths', f.useful_life_months,
    'depreciationMethod', f.depreciation_method,
    'decliningRatePct', f.declining_rate_pct,
    'accumulatedDepreciation', f.accumulated_depreciation,
    'netBookValue', round(f.acquisition_cost - f.accumulated_depreciation, 3),
    'assetAccountId', f.asset_account_id,
    'accumDeprAccountId', f.accum_depr_account_id,
    'deprExpenseAccountId', f.depr_expense_account_id,
    'status', f.status,
    'disposedAt', f.disposed_at,
    'disposalProceeds', f.disposal_proceeds,
    'disposalGainLoss', f.disposal_gain_loss,
    'disposalEntryId', f.disposal_entry_id,
    'notes', f.notes,
    'version', f.version,
    'depreciationHistory', v_hist
  );
  RETURN NEXT;
END $$;

CREATE OR REPLACE FUNCTION app.list_depreciation_runs(p_period text, p_after uuid)
RETURNS TABLE (
  id uuid,
  period_ym text,
  run_date date,
  branch_id uuid,
  branch_name text,
  assets_count integer,
  total_amount numeric(18,3),
  entry_id uuid,
  created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT app_private.has_any_scope('{accounting.rules.manage,reports.finance,journal.post}') THEN
    PERFORM app_private.require_any('reports.finance');
  END IF;
  IF p_period IS NOT NULL AND p_period !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    PERFORM app_private.invalid('period');
  END IF;

  RETURN QUERY
  SELECT
    r.id, r.period_ym, r.run_date, r.branch_id, b.name,
    r.assets_count, r.total_amount, r.entry_id, r.created_at
  FROM app.depreciation_runs r
  JOIN app.branches b ON b.company_id = r.company_id AND b.id = r.branch_id
  WHERE r.company_id = c
    AND (p_period IS NULL OR r.period_ym = p_period)
    AND (p_after IS NULL OR r.id < p_after)
  ORDER BY r.period_ym DESC, r.id DESC
  LIMIT 101;
END $$;

REVOKE ALL ON FUNCTION app.list_fixed_assets(text, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_fixed_assets(text, uuid, uuid) TO qayd_app;
REVOKE ALL ON FUNCTION app.read_fixed_asset(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.read_fixed_asset(uuid) TO qayd_app;
REVOKE ALL ON FUNCTION app.list_depreciation_runs(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_depreciation_runs(text, uuid) TO qayd_app;
