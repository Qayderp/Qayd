-- الدفعة 25 (الترحيل 0165): إصلاحات التدقيق الجنائي والأدائي (P0/P1)
-- 1) إصلاح دالة تشغيل الإهلاك الشهري (assets.run_depreciation) بإرجاع المفتاح الإلزامي 'id' المطلوب من app.run_command.
-- 2) إضافة فهارس المفاتيح الأجنبية الناقصة (20 مفتاحاً أجنبياً عبر 19 فهرساً غير مكرر) لتحسين أداء الفحوصات والربط على مستوى Tier M.
SET LOCAL ROLE qayd_owner;

-- =============================================================================
-- 1) [BUG-01 / P0] إصلاح app_private.do_assets_run_depreciation
--    إضافة 'id' في كائن JSONB المُرجَع لتوافق التحقق في app.run_command (result ->> 'id' IS NOT NULL).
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
    'id', coalesce((v_runs_out -> 0 ->> 'runId')::uuid, p_op),
    'type', 'depreciation_run',
    'periodYm', v_period_ym,
    'runDate', v_run_date,
    'assetsCount', v_grand_cnt,
    'totalAmount', v_grand_total,
    'runs', v_runs_out
  );
END $$;

-- =============================================================================
-- 2) [BUG-04 / P1] فهرسة كافة المفاتيح الأجنبية غير المفهرسة في المخطط app
-- =============================================================================
CREATE INDEX IF NOT EXISTS courier_remittances_reversed_by_idx
  ON app.courier_remittances (reversed_by);

CREATE INDEX IF NOT EXISTS depreciation_lines_company_entry_idx
  ON app.depreciation_lines (company_id, entry_id);

CREATE INDEX IF NOT EXISTS depreciation_lines_company_run_idx
  ON app.depreciation_lines (company_id, run_id);

CREATE INDEX IF NOT EXISTS depreciation_runs_company_branch_idx
  ON app.depreciation_runs (company_id, branch_id);

CREATE INDEX IF NOT EXISTS depreciation_runs_company_entry_idx
  ON app.depreciation_runs (company_id, entry_id);

CREATE INDEX IF NOT EXISTS fixed_assets_company_accum_depr_account_idx
  ON app.fixed_assets (company_id, accum_depr_account_id);

CREATE INDEX IF NOT EXISTS fixed_assets_company_asset_account_idx
  ON app.fixed_assets (company_id, asset_account_id);

CREATE INDEX IF NOT EXISTS fixed_assets_company_cost_center_idx
  ON app.fixed_assets (company_id, cost_center_id);

CREATE INDEX IF NOT EXISTS fixed_assets_company_depr_expense_account_idx
  ON app.fixed_assets (company_id, depr_expense_account_id);

CREATE INDEX IF NOT EXISTS fixed_assets_company_disposal_entry_idx
  ON app.fixed_assets (company_id, disposal_entry_id);

-- يغطي المفتاحين الأجنبيين (company_id) و (company_id, token_id) معاً ببادئة مشتركة
CREATE INDEX IF NOT EXISTS public_share_token_index_company_token_idx
  ON app.public_share_token_index (company_id, token_id);

CREATE INDEX IF NOT EXISTS store_abandoned_carts_city_idx
  ON app.store_abandoned_carts (city_id);

CREATE INDEX IF NOT EXISTS store_orders_city_idx
  ON app.store_orders (city_id);

CREATE INDEX IF NOT EXISTS store_product_reviews_company_order_idx
  ON app.store_product_reviews (company_id, order_id);

CREATE INDEX IF NOT EXISTS store_settings_auto_reserve_actor_idx
  ON app.store_settings (auto_reserve_actor_id);

CREATE INDEX IF NOT EXISTS store_settings_company_default_branch_idx
  ON app.store_settings (company_id, default_branch_id);

CREATE INDEX IF NOT EXISTS store_settings_company_default_warehouse_idx
  ON app.store_settings (company_id, default_warehouse_id);

CREATE INDEX IF NOT EXISTS store_shipping_rates_city_idx
  ON app.store_shipping_rates (city_id);

CREATE INDEX IF NOT EXISTS user_notification_states_user_idx
  ON app.user_notification_states (user_id);
