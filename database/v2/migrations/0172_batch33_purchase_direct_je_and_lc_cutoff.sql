-- الدفعة 33: دمج قيد فاتورة الشراء المباشرة في قيد واحد، تمييز بيانات قيود الاستلام والتكاليف الإضافية،
-- منع ترحيل سند التكاليف الإضافية قبل تاريخ فاتورة الشراء (Cutoff Guard)، وإرجاع إجمالي التكاليف الإضافية الموزّعة على الفاتورة.
SET LOCAL ROLE qayd_owner;

-- 1. إضافة الصفة الشرطية direct لحدث purchase_invoice (direct=yes للمباشرة، direct=no لمطابقة الاستلام GRNI)
ALTER TABLE app.accounting_event_sources NO FORCE ROW LEVEL SECURITY;
ALTER TABLE app.template_rule_lines NO FORCE ROW LEVEL SECURITY;
ALTER TABLE app.template_rule_conditions NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.accounting_event_sources (event_key, key, kind, "values")
VALUES ('purchase_invoice', 'direct', 'attribute', '{yes,no}')
ON CONFLICT (event_key, key) DO NOTHING;

-- المجموعة 1 (direct = no): المسار الوسيط عبر بضاعة مستلمة لم تُفوتر (grni) لفواتير الاستلام ومتعددة المخازن/الدفعات
INSERT INTO app.template_rule_conditions (template_key, version, event_key, group_no, attribute, operator, "values")
SELECT 'general', v, 'purchase_invoice', 1, 'direct', 'eq', '{no}'
FROM generate_series(1, 2) AS v
ON CONFLICT DO NOTHING;

-- المجموعة 2 (direct = yes): قيد مباشر واحد من المخزون (+ الضريبة) إلى الذمم الدائنة
INSERT INTO app.template_rule_lines (template_key, version, event_key, line_no, group_no, side, amount_source, role, locked)
SELECT 'general', v, 'purchase_invoice', x.line_no, 2, x.side, x.amount_source, x.role, r.control_kind IS NOT NULL
FROM (VALUES
  (4, 'debit',  'goods', 'inventory'),
  (5, 'debit',  'tax',   'tax_recoverable'),
  (6, 'credit', 'total', 'payables')
) AS x (line_no, side, amount_source, role)
JOIN app.posting_roles r ON r.key = x.role
CROSS JOIN generate_series(1, 2) AS v
ON CONFLICT DO NOTHING;

INSERT INTO app.template_rule_conditions (template_key, version, event_key, group_no, attribute, operator, "values")
SELECT 'general', v, 'purchase_invoice', 2, 'direct', 'eq', '{yes}'
FROM generate_series(1, 2) AS v
ON CONFLICT DO NOTHING;

ALTER TABLE app.accounting_event_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE app.template_rule_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE app.template_rule_conditions FORCE ROW LEVEL SECURITY;

-- برهان سلامة وتوازن قاعدة purchase_invoice في القالبين 1 و2
DO $$
DECLARE
  t record;
  bad text;
BEGIN
  FOR t IN SELECT s.template_key, s.version, s.event_key FROM app.template_rule_sets s
           WHERE s.event_key = 'purchase_invoice' LOOP
    bad := app_private.rule_problem(t.event_key, app_private.template_lines(t.template_key, t.version, t.event_key),
      (SELECT coalesce(jsonb_agg(jsonb_build_object('group', k.group_no, 'attribute', k.attribute, 'operator', k.operator, 'values', to_jsonb(k."values"))), '[]'::jsonb)
       FROM app.template_rule_conditions k WHERE k.template_key = t.template_key AND k.version = t.version AND k.event_key = t.event_key));
    IF bad IS NOT NULL OR app_private.rule_unbalanced(t.event_key, app_private.template_lines(t.template_key, t.version, t.event_key)) THEN
      RAISE EXCEPTION 'template rule % % % is invalid (%)', t.template_key, t.version, t.event_key, coalesce(bad, 'unbalanced');
    END IF;
  END LOOP;
END $$;

-- 2. تحديث app_private.do_purchase_post:
--    - الفاتورة المباشرة (بلا استلام، مخزن واحد، دفعة واحدة، قاعدة قالب): قيد واحد مباشر (المخزون إلى الذمم الدائنة) بدون توسيط GRNI
--    - الفواتير المرتبطة باستلام أو متعددة المخازن/الدفعات: الإبقاء على GRNI مع تمييز البيان بوضوح
CREATE OR REPLACE FUNCTION app_private.do_purchase_post(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  d app.purchase_invoices;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  v_lines jsonb;
  v_adv jsonb;
  v_base_cur text;
  pol app.fx_rate_policies;
  v_at timestamptz;
  v_rate numeric(20,10) := 1;
  v_rate_type text;
  v_ref numeric(20,10);
  v_ref_type text;
  v_dev numeric(9,3);
  v_tol numeric(9,3) := 0;
  v_need_mfa boolean := false;
  v_goods numeric(18,3) := 0;
  v_tax numeric(18,3) := 0;
  v_total numeric(18,3) := 0;
  v_adv_total numeric(18,3) := 0;
  v_portions jsonb := '[]'::jsonb;
  v_left_tax numeric(18,3);
  v_ptax numeric(18,3);
  v_gbase numeric(18,3) := 0;
  v_vals numeric[];
  v_devs numeric[];
  v_rem numeric(18,3);
  v_n integer;
  i integer;
  x jsonb;
  a jsonb;
  it app.open_items;
  pt jsonb;
  v_wh uuid;
  f numeric;
  bq numeric;
  spec boolean;
  acc jsonb := '{}'::jsonb;
  cur jsonb;
  lots jsonb;
  lot jsonb;
  ser jsonb;
  l jsonb := '[]'::jsonb;
  v_key text;
  v_doc uuid;
  v_vdoc uuid;
  v_inv jsonb;
  w record;
  v_terms smallint;
  v_due date;
  v_year integer;
  v_no bigint;
  v_desc text;
  v_entry uuid;
  v_item uuid;
  v_pay jsonb;
  v_ver integer;
  -- B3/B4 المطابقة الثلاثية وفروق §11
  v_gr app.purchase_receipts;
  v_grl app.purchase_receipt_lines;
  v_eff_pr numeric(18,6);
  v_ldev numeric(9,3);
  v_gr_val numeric(18,3);
  v_diff numeric(18,3);
  v_on_hand numeric(18,3);
  v_cur_val numeric(18,3);
  v_rem_q numeric(18,3);
  v_inv_part numeric(18,3);
  v_var_part numeric(18,3);
  v_adj_acc jsonb := '{}'::jsonb;
  v_adj_lines jsonb := '[]'::jsonb;
  v_rl_sums jsonb := '{}'::jsonb;
  v_rl_key text;
  -- الدفعة 33: دمج قيد الفاتورة المباشرة
  v_has_receipt boolean := false;
  v_direct_wh_count integer := 0;
  v_direct_wh uuid;
  v_direct_single boolean := false;
  v_pi_attrs jsonb;
  v_pi_ctx jsonb;
BEGIN
  d := app_private.guard_purchase(p ->> 'invoice', p -> 'version');
  IF d.status <> 'draft' THEN
    RAISE EXCEPTION 'invoice is %', d.status USING ERRCODE = 'QDSTA', DETAIL = 'ALREADY_POSTED';
  END IF;
  IF d.supplier_id IS NULL THEN PERFORM app_private.invalid('supplier'); END IF;
  IF d.doc_date > app_private.op_date(p_op) THEN PERFORM app_private.invalid_why('date', 'FUTURE_DATE', NULL); END IF;
  IF d.supplier_no IS NULL AND EXISTS (SELECT 1 FROM app.document_ui_settings s WHERE s.company_id = c AND s.doc_kind = 'purchase_invoice'
      AND coalesce((s.settings ->> 'require_supplier_no')::boolean, false)) THEN
    PERFORM app_private.invalid_why('supplier_no', 'SUPPLIER_NO_REQUIRED', NULL);
  END IF;
  SELECT coalesce((s.settings ->> 'match_tolerance_pct')::numeric, 0) INTO v_tol
  FROM app.document_ui_settings s WHERE s.company_id = c AND s.doc_kind = 'purchase_invoice';
  v_tol := coalesce(v_tol, 0);

  v_lines := app_private.purchase_lines(coalesce(d.body -> 'lines', '[]'::jsonb), true);
  IF jsonb_array_length(v_lines) = 0 THEN PERFORM app_private.invalid_why('lines', 'NO_LINES', NULL); END IF;
  v_adv := coalesce(d.body -> 'advances', '[]'::jsonb);

  -- العملة والسعر (D12–D14)
  SELECT base_currency INTO v_base_cur FROM app.companies WHERE id = c;
  IF d.currency <> v_base_cur THEN
    SELECT * INTO pol FROM app.fx_rate_policies y WHERE y.company_id = c AND y.currency = d.currency;
    IF pol.id IS NULL THEN
      RAISE EXCEPTION 'no fx policy for %', d.currency USING ERRCODE = 'QDSTA', DETAIL = 'FX_POLICY_MISSING';
    END IF;
    v_at := app_private.doc_rate_at(d.doc_date)::timestamptz;
    IF coalesce(d.rate_basis, pol.rate_type) IN ('official', 'market') THEN
      v_rate_type := coalesce(d.rate_basis, pol.rate_type);
      v_rate := (app_private.fx_rate_of(c, d.currency, v_at, v_rate_type)).rate;
    ELSE
      v_rate := (d.body ->> 'rate')::numeric;
      IF v_rate IS NULL OR v_rate <= 0 THEN PERFORM app_private.invalid('rate'); END IF;
      BEGIN
        v_ref := (app_private.fx_rate_of(c, d.currency, v_at, 'market')).rate;
        v_ref_type := 'market';
      EXCEPTION WHEN SQLSTATE 'QDSTA' THEN
        v_ref := (app_private.fx_rate_of(c, d.currency, v_at, pol.rate_type)).rate;
        v_ref_type := pol.rate_type;
      END;
      v_rate_type := v_ref_type;
      v_dev := round(abs(v_rate - v_ref) / v_ref * 100, 3);
      IF v_dev > pol.max_deviation_pct THEN
        IF v_reason IS NULL OR char_length(v_reason) < 3 THEN
          RAISE EXCEPTION 'actual rate deviates % pct', v_dev USING ERRCODE = 'QDSTA', DETAIL = 'FX_RATE_DEVIATION';
        END IF;
        v_need_mfa := true;
      END IF;
    END IF;
  END IF;

  -- رقم المورد (D10)
  IF d.supplier_no_key IS NOT NULL THEN
    d.no_year := CASE WHEN coalesce((SELECT s.renumbers_yearly FROM app.supplier_profiles s WHERE s.company_id = c AND s.party_id = d.supplier_id), false)
                      THEN extract(year FROM d.doc_date)::smallint ELSE 0 END;
    PERFORM pg_advisory_xact_lock(hashtextextended(c::text || d.supplier_id::text || d.supplier_no_key || d.no_year::text, 0));
    IF EXISTS (SELECT 1 FROM app.purchase_invoices y WHERE y.company_id = c AND y.supplier_id = d.supplier_id AND y.supplier_no_key = d.supplier_no_key
               AND y.no_year = d.no_year AND y.status = 'posted' AND y.id <> d.id) THEN
      RAISE EXCEPTION 'duplicate supplier invoice' USING ERRCODE = 'QDSTA', DETAIL = 'DUPLICATE_SUPPLIER_INVOICE';
    END IF;
  END IF;

  -- المبالغ بعملة الفاتورة
  FOR x IN SELECT jsonb_array_elements(v_lines) LOOP
    v_goods := v_goods + round((x ->> 'qty')::numeric * (x ->> 'price')::numeric, 3) - (x ->> 'discount')::numeric;
    v_tax := v_tax + (x ->> 'tax')::numeric;
  END LOOP;
  v_total := v_goods + v_tax;
  IF v_total <= 0 THEN PERFORM app_private.invalid_why('lines', 'ZERO_TOTAL', NULL); END IF;

  -- الدفعات المقدمة
  FOR a IN SELECT jsonb_array_elements(v_adv) LOOP
    IF jsonb_typeof(a) <> 'object' OR (a - '{item,amount}'::text[]) <> '{}'::jsonb THEN PERFORM app_private.invalid('advances'); END IF;
    BEGIN
      SELECT * INTO it FROM app.open_items o WHERE o.company_id = c AND o.id = (a ->> 'item')::uuid FOR UPDATE;
    EXCEPTION WHEN invalid_text_representation THEN
      PERFORM app_private.invalid('advances');
    END;
    IF it.id IS NULL OR it.party_id <> d.supplier_id OR it.side <> 'debit' OR it.currency <> d.currency OR it.open_tx <= 0
       OR NOT EXISTS (SELECT 1 FROM app.accounts ac WHERE ac.company_id = c AND ac.id = it.account_id AND ac.control_kind = 'payable') THEN
      PERFORM app_private.invalid('advances');
    END IF;
    f := app_private.money_arg(a -> 'amount', 'advances');
    IF f IS NULL OR f <= 0 OR f > it.open_tx THEN PERFORM app_private.invalid('advances'); END IF;
    v_adv_total := v_adv_total + f;
    v_portions := v_portions || jsonb_build_array(jsonb_build_object('item', it.id, 'rate', it.rate, 'total', f, 'account', it.account_id));
  END LOOP;
  IF v_adv_total > v_total THEN PERFORM app_private.invalid_why('advances', 'ADVANCE_EXCEEDS', NULL); END IF;
  IF v_total - v_adv_total > 0 THEN
    v_portions := v_portions || jsonb_build_array(jsonb_build_object('rate', v_rate, 'total', v_total - v_adv_total));
  END IF;
  v_left_tax := v_tax;
  v_n := jsonb_array_length(v_portions);
  FOR i IN 0 .. v_n - 1 LOOP
    pt := v_portions -> i;
    v_ptax := CASE WHEN i = v_n - 1 THEN v_left_tax ELSE least(v_left_tax, round(v_tax * (pt ->> 'total')::numeric / v_total, 3)) END;
    v_left_tax := v_left_tax - v_ptax;
    pt := pt || jsonb_build_object('tax', v_ptax, 'goods', (pt ->> 'total')::numeric - v_ptax);
    v_portions := jsonb_set(v_portions, ARRAY[i::text], pt);
    v_gbase := v_gbase + round(((pt ->> 'total')::numeric - v_ptax) * (pt ->> 'rate')::numeric, 3);
  END LOOP;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_portions) e WHERE (e ->> 'goods')::numeric < 0) THEN
    PERFORM app_private.invalid_why('advances', 'ADVANCE_EXCEEDS', NULL);
  END IF;

  -- قيمة كل سطر بالأساس (توزيع أساس البضاعة بأكبر باقٍ)
  v_n := jsonb_array_length(v_lines);
  v_vals := array_fill(0::numeric, ARRAY[v_n]);
  v_devs := array_fill(NULL::numeric, ARRAY[v_n]);
  IF v_goods > 0 THEN
    v_rem := v_gbase;
    FOR i IN 1 .. v_n LOOP
      x := v_lines -> (i - 1);
      v_vals[i] := trunc(v_gbase * (round((x ->> 'qty')::numeric * (x ->> 'price')::numeric, 3) - (x ->> 'discount')::numeric) / v_goods, 3);
      v_rem := v_rem - v_vals[i];
    END LOOP;
    FOR i IN SELECT o.n FROM (SELECT g.n, (v_gbase * (round(((v_lines -> (g.n - 1)) ->> 'qty')::numeric * ((v_lines -> (g.n - 1)) ->> 'price')::numeric, 3)
                 - ((v_lines -> (g.n - 1)) ->> 'discount')::numeric) / v_goods) AS share FROM generate_series(1, v_n) g (n)) o
              ORDER BY o.share - trunc(o.share, 3) DESC, o.n LOOP
      EXIT WHEN v_rem <= 0;
      v_vals[i] := v_vals[i] + 0.001;
      v_rem := v_rem - 0.001;
    END LOOP;
  END IF;

  -- المطابقة الثلاثية للسطور المرتبطة باستلام (B3–B4)، وتجميع سطور المخزون للسطور المباشرة فقط
  FOR i IN 1 .. v_n LOOP
    x := v_lines -> (i - 1);
    IF x ->> 'receipt' IS NOT NULL THEN
      v_has_receipt := true;
      SELECT * INTO v_gr FROM app.purchase_receipts r WHERE r.company_id = c AND r.id = (x ->> 'receipt')::uuid FOR UPDATE;
      SELECT * INTO v_grl FROM app.purchase_receipt_lines rl WHERE rl.company_id = c AND rl.receipt_id = v_gr.id AND rl.line_no = (x ->> 'receipt_line')::smallint FOR UPDATE;
      IF v_gr.id IS NULL OR v_gr.status <> 'posted' OR v_gr.supplier_id <> d.supplier_id OR v_gr.currency <> d.currency OR v_grl.receipt_id IS NULL THEN
        PERFORM app_private.invalid_why('lines', 'LINE_INVALID', i);
      END IF;
      v_rl_key := v_gr.id::text || ':' || v_grl.line_no::text;
      v_rl_sums := jsonb_set(v_rl_sums, ARRAY[v_rl_key], to_jsonb(coalesce((v_rl_sums ->> v_rl_key)::numeric, 0) + (x ->> 'qty')::numeric));
      IF (v_rl_sums ->> v_rl_key)::numeric > v_grl.qty - v_grl.invoiced_qty THEN
        RAISE EXCEPTION 'invoice qty exceeds uninvoiced receipt qty' USING ERRCODE = 'QDSTA', DETAIL = 'RECEIPT_QTY_EXCEEDED';
      END IF;
      v_eff_pr := (round((x ->> 'qty')::numeric * (x ->> 'price')::numeric, 3) - (x ->> 'discount')::numeric) / (x ->> 'qty')::numeric;
      v_ldev := CASE WHEN v_grl.price > 0 THEN round(abs(v_eff_pr - v_grl.price) / v_grl.price * 100, 3) ELSE 0 END;
      v_devs[i] := v_ldev;
      IF v_ldev > v_tol THEN
        IF v_reason IS NULL OR char_length(v_reason) < 3 THEN
          RAISE EXCEPTION '3-way match price deviation % pct', v_ldev USING ERRCODE = 'QDSTA', DETAIL = 'MATCH_PRICE_DEVIATION';
        END IF;
        v_need_mfa := true;
      END IF;
    ELSE
      v_wh := coalesce((x ->> 'warehouse')::uuid, d.warehouse_id);
      f := coalesce((SELECT u.factor FROM app.variant_units u WHERE u.company_id = c AND u.id = (x ->> 'unit')::uuid), 1);
      bq := ((x ->> 'qty')::numeric + (x ->> 'bonus')::numeric) * f;
      IF round(bq, 3) <> bq THEN PERFORM app_private.invalid_why('lines', 'LINE_INVALID', i); END IF;
      SELECT pr.track_serial AND pr.valuation = 'specific' INTO spec FROM app.product_variants v JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id
      WHERE v.company_id = c AND v.id = (x ->> 'variant')::uuid;
      v_key := v_wh::text || ':' || (x ->> 'variant');
      cur := coalesce(acc -> v_key, jsonb_build_object('warehouse', v_wh, 'variant', x ->> 'variant', 'qty', 0, 'value', 0, 'lots', '{}'::jsonb, 'serials', '[]'::jsonb));
      lots := cur -> 'lots';
      FOR lot IN SELECT jsonb_array_elements(x -> 'lots') LOOP
        lots := jsonb_set(lots, ARRAY[app_private.norm_lot_no(lot ->> 'lot_no')], jsonb_build_object('lot_no', lot ->> 'lot_no',
          'expiry', coalesce(lots -> app_private.norm_lot_no(lot ->> 'lot_no') -> 'expiry', lot -> 'expiry'),
          'qty', coalesce((lots -> app_private.norm_lot_no(lot ->> 'lot_no') ->> 'qty')::numeric, 0) + (lot ->> 'qty')::numeric));
      END LOOP;
      SELECT coalesce(jsonb_agg(jsonb_build_object('sn', s #>> '{}') || CASE WHEN spec THEN jsonb_build_object('unit_cost', round(v_vals[i] / bq, 3)) ELSE '{}' END), '[]')
      INTO ser FROM jsonb_array_elements(x -> 'serials') s;
      acc := jsonb_set(acc, ARRAY[v_key], cur || jsonb_build_object('qty', (cur ->> 'qty')::numeric + bq, 'value', (cur ->> 'value')::numeric + v_vals[i],
        'lots', lots, 'serials', (cur -> 'serials') || ser));
    END IF;
  END LOOP;

  IF v_need_mfa THEN
    PERFORM app_private.require_second_factor();
  END IF;

  -- الرقم والوصف
  v_year := extract(year FROM d.doc_date)::integer;
  v_no := app_private.next_document_no(d.branch_id, 'purchase_invoice', v_year);
  v_desc := 'فاتورة شراء ' || app_private.document_number(d.branch_id, 'purchase_invoice', v_year, v_no)
    || coalesce(' · رقم المورد ' || d.supplier_no, '');

  -- 1) السطور المباشرة: إدخال مخزون + تحديد هل ندمج القيد في قيد واحد مباشر أم نستخدم GRNI
  FOR v_key, cur IN SELECT e.key, e.value FROM jsonb_each(acc) e ORDER BY e.key LOOP
    l := l || jsonb_build_array(jsonb_build_object('warehouse', cur -> 'warehouse', 'variant', cur -> 'variant', 'qty', cur -> 'qty', 'value', cur -> 'value')
      || CASE WHEN cur -> 'lots' <> '{}'::jsonb THEN jsonb_build_object('lots', (SELECT jsonb_agg(CASE WHEN e.value -> 'expiry' = 'null'::jsonb THEN e.value - 'expiry' ELSE e.value END ORDER BY e.key) FROM jsonb_each(cur -> 'lots') e)) ELSE '{}' END
      || CASE WHEN jsonb_array_length(cur -> 'serials') > 0 THEN jsonb_build_object('serials', cur -> 'serials') ELSE '{}' END);
  END LOOP;
  IF jsonb_array_length(l) > 0 THEN
    FOR v_wh IN SELECT DISTINCT (e ->> 'warehouse')::uuid FROM jsonb_array_elements(l) e LOOP
      PERFORM app_private.require_stock('procurement.invoice', v_wh, (SELECT jsonb_agg(e) FROM jsonb_array_elements(l) e WHERE (e ->> 'warehouse')::uuid = v_wh));
    END LOOP;
    v_doc := app_private.new_id();
    PERFORM app_private.stock_apply(v_doc, 'purchase_receipt', false, l);
    PERFORM app_private.stock_document(v_doc, 'purchase_receipt', d.branch_id, p_op, NULL);

    SELECT count(DISTINCT (e ->> 'warehouse')::uuid)::int, min((e ->> 'warehouse'))::uuid
    INTO v_direct_wh_count, v_direct_wh
    FROM jsonb_array_elements(l) e;

    v_direct_single := (NOT v_has_receipt)
      AND v_direct_wh_count = 1
      AND jsonb_array_length(v_portions) = 1
      AND (app_private.effective_rules(c, 'purchase_invoice', d.doc_date)).source = 'template';

    IF NOT v_direct_single THEN
      FOR w IN SELECT (e ->> 'warehouse')::uuid AS wh, sum((e ->> 'value')::numeric) AS v FROM jsonb_array_elements(l) e GROUP BY 1 HAVING sum((e ->> 'value')::numeric) > 0 ORDER BY 1 LOOP
        SELECT jsonb_object_agg(r.key, w.wh) INTO v_inv FROM app.posting_roles r WHERE r.control_kind = 'inventory';
        PERFORM app_private.ledger_post(p_op, 'purchase_receipt', 'purchase_invoice', d.id, d.doc_date, d.branch_id,
          jsonb_build_object('amount', w.v), '{}', jsonb_build_object('warehouses', v_inv, 'description', v_desc || ' · استلام مخزون'));
      END LOOP;
    END IF;
  END IF;

  -- 2) السطور المرتبطة باستلام: تحديث invoiced_qty وتسوية فروق السعر والصرف (§11)
  FOR i IN 1 .. v_n LOOP
    x := v_lines -> (i - 1);
    CONTINUE WHEN x ->> 'receipt' IS NULL;
    SELECT * INTO v_gr FROM app.purchase_receipts r WHERE r.company_id = c AND r.id = (x ->> 'receipt')::uuid;
    SELECT * INTO v_grl FROM app.purchase_receipt_lines rl WHERE rl.company_id = c AND rl.receipt_id = v_gr.id AND rl.line_no = (x ->> 'receipt_line')::smallint;
    UPDATE app.purchase_receipt_lines SET invoiced_qty = invoiced_qty + (x ->> 'qty')::numeric
    WHERE company_id = c AND receipt_id = v_gr.id AND line_no = v_grl.line_no;

    v_gr_val := round(v_grl.value_base * (x ->> 'qty')::numeric / v_grl.qty, 3);
    v_diff := v_vals[i] - v_gr_val;
    IF v_diff <> 0 THEN
      bq := (x ->> 'qty')::numeric * v_grl.factor;
      SELECT coalesce(s.on_hand, 0), coalesce(s.value, 0) INTO v_on_hand, v_cur_val
      FROM app.stock_balances s WHERE s.company_id = c AND s.warehouse_id = v_gr.warehouse_id AND s.variant_id = v_grl.variant_id;
      v_rem_q := least(bq, coalesce(v_on_hand, 0));
      v_inv_part := CASE WHEN bq > 0 THEN round(v_diff * v_rem_q / bq, 3) ELSE 0 END;
      IF v_inv_part < 0 AND abs(v_inv_part) > coalesce(v_cur_val, 0) THEN
        v_inv_part := -coalesce(v_cur_val, 0);
      END IF;
      v_var_part := v_diff - v_inv_part;
      IF v_inv_part <> 0 THEN
        v_key := v_gr.warehouse_id::text || ':' || v_grl.variant_id::text;
        v_adj_acc := jsonb_set(v_adj_acc, ARRAY[v_key], jsonb_build_object('warehouse', v_gr.warehouse_id, 'variant', v_grl.variant_id,
          'value', coalesce((v_adj_acc -> v_key ->> 'value')::numeric, 0) + v_inv_part));
        SELECT jsonb_object_agg(r.key, v_gr.warehouse_id) INTO v_inv FROM app.posting_roles r WHERE r.control_kind = 'inventory';
        PERFORM app_private.ledger_post(p_op, 'purchase_variance', 'purchase_invoice', d.id, d.doc_date, d.branch_id,
          jsonb_build_object('amount', abs(v_inv_part)),
          jsonb_build_object('target', 'inventory', 'direction', CASE WHEN v_inv_part > 0 THEN 'debit' ELSE 'credit' END),
          jsonb_build_object('warehouses', v_inv, 'description', v_desc || ' (فرق مخزون)'));
      END IF;
      IF v_var_part <> 0 THEN
        PERFORM app_private.ledger_post(p_op, 'purchase_variance', 'purchase_invoice', d.id, d.doc_date, d.branch_id,
          jsonb_build_object('amount', abs(v_var_part)),
          jsonb_build_object('target', 'variance', 'direction', CASE WHEN v_var_part > 0 THEN 'debit' ELSE 'credit' END),
          jsonb_build_object('description', v_desc || ' (فرق شراء)'));
      END IF;
    END IF;
  END LOOP;

  SELECT coalesce(jsonb_agg(e.value ORDER BY e.key), '[]'::jsonb) INTO v_adj_lines
  FROM jsonb_each(v_adj_acc) e WHERE (e.value ->> 'value')::numeric <> 0;
  IF jsonb_array_length(v_adj_lines) > 0 THEN
    v_vdoc := app_private.new_id();
    PERFORM app_private.stock_cost_adjust(v_vdoc, v_adj_lines, false);
    PERFORM app_private.stock_document(v_vdoc, 'cost_adjust', d.branch_id, p_op, NULL);
  END IF;

  -- 3) قيد الفاتورة (مباشر للمخزون أو عبر GRNI) + تخصيص الدفعات المقدمة + السداد النقدي
  SELECT s.payment_terms_days INTO v_terms FROM app.supplier_profiles s WHERE s.company_id = c AND s.party_id = d.supplier_id;
  v_due := coalesce(d.due_date, d.doc_date + coalesce(v_terms, 0));
  IF v_direct_single THEN
    SELECT jsonb_object_agg(r.key, v_direct_wh) INTO v_inv FROM app.posting_roles r WHERE r.control_kind = 'inventory';
    v_pi_attrs := jsonb_build_object('direct', 'yes');
  ELSE
    v_pi_attrs := jsonb_build_object('direct', 'no');
  END IF;
  FOR pt IN SELECT jsonb_array_elements(v_portions) LOOP
    v_pi_ctx := app_private.subledger_context(NULL, NULL, d.supplier_id)
      || jsonb_build_object(
           'currency', d.currency,
           'due_date', v_due,
           'description', CASE
             WHEN v_direct_single THEN v_desc
             WHEN v_has_receipt THEN v_desc || ' · مطابقة استلام'
             ELSE v_desc || ' · إثبات ذمة المورد'
           END
         )
      || CASE WHEN v_direct_single THEN jsonb_build_object('warehouses', v_inv) ELSE '{}' END
      || CASE WHEN d.currency <> v_base_cur THEN jsonb_strip_nulls(jsonb_build_object('rate', (pt ->> 'rate')::numeric, 'rate_type', v_rate_type)) ELSE '{}' END;
    v_entry := app_private.ledger_post(p_op, 'purchase_invoice', 'purchase_invoice', d.id, d.doc_date, d.branch_id,
      jsonb_build_object('goods', (pt ->> 'goods')::numeric, 'tax', (pt ->> 'tax')::numeric, 'total', (pt ->> 'total')::numeric),
      v_pi_attrs, v_pi_ctx);
    SELECT o.id INTO v_item FROM app.open_items o WHERE o.company_id = c AND o.entry_id = v_entry AND o.party_id = d.supplier_id AND o.side = 'credit' ORDER BY o.line_no LIMIT 1;
    IF pt ? 'item' THEN
      PERFORM app_private.allocate_items(p_op, (pt ->> 'item')::uuid, v_item, (pt ->> 'total')::numeric, 'payment', NULL, 'advances', d.branch_id);
    ELSIF d.settlement = 'cash' THEN
      IF d.treasury_id IS NULL OR (SELECT t.currency FROM app.treasuries t WHERE t.company_id = c AND t.id = d.treasury_id) <> d.currency THEN
        PERFORM app_private.invalid_why('treasury', 'CURRENCY_MISMATCH', NULL);
      END IF;
      v_pay := app_private.payment(p_op, jsonb_build_object('party', d.supplier_id, 'branch', d.branch_id, 'date', d.doc_date::text,
        'splits', jsonb_build_array(jsonb_build_object('treasury', d.treasury_id, 'amount', (pt ->> 'total')::numeric, 'channel', 'cash')),
        'allocations', jsonb_build_array(jsonb_build_object('item', v_item, 'amount', (pt ->> 'total')::numeric)),
        'reason', coalesce(v_reason, v_desc),
        '_fx', CASE WHEN d.currency <> v_base_cur THEN jsonb_strip_nulls(jsonb_build_object('rate', (pt ->> 'rate')::numeric, 'rate_type', v_rate_type)) ELSE '{}' END),
        'disburse');
      IF v_pay ->> 'type' IS DISTINCT FROM 'payment' THEN
        RAISE EXCEPTION 'cash payment needs approval' USING ERRCODE = 'QDSTA', DETAIL = 'PAYMENT_APPROVAL_REQUIRED';
      END IF;
      d.payment_id := (v_pay ->> 'id')::uuid;
    END IF;
  END LOOP;

  INSERT INTO app.purchase_invoice_lines (company_id, invoice_id, line_no, variant_id, unit_id, factor, qty, bonus_qty, price, discount, tax, net_tx, value_base, warehouse_id, note, receipt_id, receipt_line_no, price_deviation_pct, match_override_reason)
  SELECT c, d.id, g.n, (e ->> 'variant')::uuid, (e ->> 'unit')::uuid,
    coalesce((SELECT u.factor FROM app.variant_units u WHERE u.company_id = c AND u.id = (e ->> 'unit')::uuid), 1),
    (e ->> 'qty')::numeric, (e ->> 'bonus')::numeric, (e ->> 'price')::numeric, (e ->> 'discount')::numeric, (e ->> 'tax')::numeric,
    round((e ->> 'qty')::numeric * (e ->> 'price')::numeric, 3) - (e ->> 'discount')::numeric, v_vals[g.n],
    coalesce((e ->> 'warehouse')::uuid, d.warehouse_id), e ->> 'note',
    (e ->> 'receipt')::uuid, (e ->> 'receipt_line')::smallint, v_devs[g.n],
    CASE WHEN v_devs[g.n] IS NOT NULL AND v_devs[g.n] > v_tol THEN v_reason END
  FROM generate_series(1, v_n) g (n) CROSS JOIN LATERAL (SELECT v_lines -> (g.n - 1) AS e) z;

  UPDATE app.purchase_invoices y SET status = 'posted', rate = v_rate, ref_rate = v_ref, ref_rate_type = v_ref_type, deviation_pct = v_dev,
    no_year = d.no_year, goods_tx = v_goods, tax_tx = v_tax, total_tx = v_total, goods_base = v_gbase,
    total_base = v_gbase + (SELECT coalesce(sum(round((e ->> 'tax')::numeric * (e ->> 'rate')::numeric, 3)), 0) FROM jsonb_array_elements(v_portions) e),
    advance_tx = v_adv_total, due_date = v_due, year = v_year, no = v_no, stock_document_id = v_doc, variance_stock_document_id = v_vdoc,
    payment_id = d.payment_id, posted_by = app.user_id(), posted_at = now(), post_reason = v_reason, updated_by = app.user_id()
  WHERE y.company_id = c AND y.id = d.id RETURNING y.version INTO v_ver;
  PERFORM app_private.record_company_event(c, app.user_id(), 'purchase_invoice_posted', d.id);
  RETURN app_private.res('purchase_invoice', d.id, v_ver);
END $$;

-- 3. تحديث app_private.do_lc_post:
--    - منع ترحيل سند التكاليف الإضافية بتاريخ يسبق تاريخ أي فاتورة شراء مرتبطة (BEFORE_INVOICE_DATE)
--    - تمييز بيان قيدي السند في دفتر اليومية: «إثبات تكلفة (...)» مقابل «توزيع على المخزون» / «توزيع على تكلفة المبيعات»
CREATE OR REPLACE FUNCTION app_private.do_lc_post(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  d app.landed_costs;
  pol app.fx_rate_policies;
  v_base_cur text;
  v_at text;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  v_invs jsonb;
  v_lines jsonb;
  v_inv_ids uuid[] := '{}';
  v_inv_id uuid;
  v_pi_date date;
  v_year integer;
  v_no bigint;
  v_desc text;
  v_doc uuid := app_private.new_id();
  v_total_base numeric(14,3) := 0;
  v_total_inv numeric(14,3) := 0;
  v_total_cogs numeric(14,3) := 0;
  x jsonb;
  ct app.landed_cost_types;
  v_settle text;
  v_party uuid;
  v_treas uuid;
  v_t app.treasuries;
  v_cur text;
  v_basis text;
  v_rate numeric(18,8);
  v_rate_type text;
  v_ref numeric(18,8);
  v_dev numeric;
  v_amt_tx numeric(14,3);
  v_amt_base numeric(14,3);
  v_method text;
  v_line_no integer := 0;
  v_entry uuid;
  v_item uuid;
  v_pay jsonb;
  v_pay_id uuid;
  -- أهداف التوزيع (سطور الفواتير المرتبطة)
  v_targets jsonb := '[]'::jsonb;
  v_n_tgt integer;
  v_weights numeric[];
  v_w_sum numeric;
  v_shares numeric[];
  v_rem numeric(14,3);
  t_rec record;
  i integer;
  m jsonb;
  v_m_sum numeric(14,3);
  v_found boolean;
  -- Q11: توزيع المتبقي على المخازن الحالية والمباع على COGS
  v_var_totals jsonb := '{}'::jsonb;
  v_var_rem_ratio jsonb := '{}'::jsonb;
  v_on_hand numeric;
  v_ratio numeric;
  v_inv_share numeric(14,3);
  v_cogs_share numeric(14,3);
  v_wh_acc jsonb := '{}'::jsonb;
  v_wh_shares numeric[];
  v_wh_list jsonb;
  v_wh_n integer;
  v_wh_sum numeric;
  v_wh_rem numeric(14,3);
  v_key text;
  v_adj_lines jsonb := '[]'::jsonb;
  v_ser_list jsonb;
  v_ser_n integer;
  v_ser_base numeric(14,3);
  v_ser_rem numeric(14,3);
  v_ser_arr jsonb;
  w record;
  v_inv jsonb;
  v_has_adj boolean := false;
  v_ver integer;
BEGIN
  d := app_private.guard_lc(p ->> 'landed_cost', p -> 'version');
  IF d.status <> 'draft' THEN
    RAISE EXCEPTION 'landed cost is %', d.status USING ERRCODE = 'QDSTA', DETAIL = 'ALREADY_POSTED';
  END IF;
  IF v_reason IS NOT NULL AND char_length(v_reason) NOT BETWEEN 3 AND 300 THEN
    PERFORM app_private.invalid('reason');
  END IF;
  PERFORM app_private.ensure_landed_cost_types(c);

  v_invs := coalesce(d.body -> 'invoices', '[]'::jsonb);
  v_lines := coalesce(d.body -> 'lines', '[]'::jsonb);
  IF jsonb_typeof(v_invs) <> 'array' OR jsonb_array_length(v_invs) = 0 THEN
    PERFORM app_private.invalid('invoices');
  END IF;
  IF jsonb_typeof(v_lines) <> 'array' OR jsonb_array_length(v_lines) = 0 THEN
    PERFORM app_private.invalid('lines');
  END IF;

  -- فحص الفواتير المرتبطة وقفلها والتحقق من مبدأ القطع الزمني (Cutoff: لا تاريخ قبل الفاتورة)
  FOR x IN SELECT jsonb_array_elements(v_invs) LOOP
    v_inv_id := (x #>> '{}')::uuid;
    v_pi_date := NULL;
    SELECT pi.doc_date INTO v_pi_date
    FROM app.purchase_invoices pi
    WHERE pi.company_id = c AND pi.id = v_inv_id AND pi.status = 'posted'
    FOR SHARE;
    IF v_pi_date IS NULL THEN
      PERFORM app_private.invalid('invoices');
    END IF;
    IF d.doc_date < v_pi_date THEN
      PERFORM app_private.invalid_why('date', 'BEFORE_INVOICE_DATE', NULL);
    END IF;
    v_inv_ids := v_inv_ids || v_inv_id;
  END LOOP;

  -- جمع سطور الفواتير المستهدفة مع وزن وحجم المتغير
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'invoice_id', l.invoice_id, 'line_no', l.line_no, 'variant_id', l.variant_id,
    'value_base', l.value_base, 'qty_base', (l.qty + l.bonus_qty) * l.factor,
    'weight_kg', v.weight_kg, 'volume_m3', v.volume_m3,
    'track_serial_specific', (pr.track_serial AND pr.valuation = 'specific')
  ) ORDER BY l.invoice_id, l.line_no), '[]'::jsonb)
  INTO v_targets
  FROM app.purchase_invoice_lines l
  JOIN app.product_variants v ON v.company_id = l.company_id AND v.id = l.variant_id
  JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id
  WHERE l.company_id = c AND l.invoice_id = ANY (v_inv_ids);

  v_n_tgt := jsonb_array_length(v_targets);
  IF v_n_tgt = 0 THEN
    PERFORM app_private.invalid('invoices');
  END IF;

  -- حساب نسبة المتبقي في المخزون لكل متغير (Q11: مجموع الرصيد الحالي في كل المخازن مقسوماً على الكمية المشتراة في السند، بحد أقصى 1)
  FOR t_rec IN
    SELECT (e ->> 'variant_id')::uuid AS variant_id, sum((e ->> 'qty_base')::numeric) AS total_qty
    FROM jsonb_array_elements(v_targets) e GROUP BY 1
  LOOP
    SELECT coalesce(sum(sb.on_hand), 0) INTO v_on_hand
    FROM app.stock_balances sb WHERE sb.company_id = c AND sb.variant_id = t_rec.variant_id AND sb.on_hand > 0;
    v_ratio := CASE WHEN t_rec.total_qty <= 0 THEN 0 ELSE least(1::numeric, v_on_hand / t_rec.total_qty) END;
    v_var_rem_ratio := jsonb_set(v_var_rem_ratio, ARRAY[t_rec.variant_id::text], to_jsonb(v_ratio));
  END LOOP;

  SELECT co.base_currency INTO v_base_cur FROM app.companies co WHERE co.id = c;
  SELECT * INTO pol FROM app.fx_rate_policies f WHERE f.company_id = c;
  v_at := app_private.doc_rate_at(d.doc_date);

  -- الترقيم
  v_year := extract(year FROM d.doc_date)::integer;
  v_no := app_private.next_document_no(d.branch_id, 'landed_cost', v_year);
  v_desc := 'سند تكاليف إضافية ' || app_private.document_number(d.branch_id, 'landed_cost', v_year, v_no);

  -- ربط الفواتير
  INSERT INTO app.landed_cost_invoices (company_id, landed_cost_id, invoice_id)
  SELECT c, d.id, unnest(v_inv_ids);

  -- معالجة كل بند تكلفة: فحص IAS 2، السعر، القيد الأول (landed_cost_in)، والتوزيع
  FOR x IN SELECT jsonb_array_elements(v_lines) LOOP
    v_line_no := v_line_no + 1;
    SELECT * INTO ct FROM app.landed_cost_types t WHERE t.company_id = c AND t.code = x ->> 'cost_type' AND t.active;
    IF ct.code IS NULL THEN
      PERFORM app_private.invalid('lines');
    END IF;
    IF NOT ct.capitalizable THEN
      RAISE EXCEPTION 'landed cost type % is not capitalizable under IAS 2', ct.code USING ERRCODE = 'QDSTA', DETAIL = 'LC_NOT_CAPITALIZABLE';
    END IF;

    v_settle := coalesce(x ->> 'settlement', 'credit');
    v_party := CASE WHEN x ? 'party' AND x ->> 'party' IS NOT NULL THEN (x ->> 'party')::uuid END;
    v_treas := CASE WHEN x ? 'treasury' AND x ->> 'treasury' IS NOT NULL THEN (x ->> 'treasury')::uuid END;
    v_cur := upper(x ->> 'currency');
    v_basis := nullif(x ->> 'rate_basis', '');
    v_method := coalesce(x ->> 'method', 'value');
    v_amt_tx := (x ->> 'amount')::numeric(14,3);
    v_pay_id := NULL;

    -- B5: الآجل يلزمه مورد مسجل؛ النقدي جهته اختيارية ويلزمه خزينة بنفس العملة والفرع
    IF v_settle = 'credit' THEN
      IF v_party IS NULL OR v_treas IS NOT NULL THEN
        PERFORM app_private.invalid('lines');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM app.party_roles pr WHERE pr.company_id = c AND pr.party_id = v_party AND pr.role = 'supplier' AND pr.status = 'active') THEN
        PERFORM app_private.invalid('lines');
      END IF;
    ELSE
      IF v_treas IS NULL THEN
        PERFORM app_private.invalid('lines');
      END IF;
      SELECT * INTO v_t FROM app.treasuries t WHERE t.company_id = c AND t.id = v_treas AND t.status = 'active';
      IF v_t.id IS NULL OR v_t.branch_id <> d.branch_id OR v_t.currency <> v_cur THEN
        PERFORM app_private.invalid_why('lines', 'CURRENCY_MISMATCH', v_line_no);
      END IF;
      IF v_party IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.party_roles pr WHERE pr.company_id = c AND pr.party_id = v_party AND pr.role = 'supplier' AND pr.status = 'active') THEN
        PERFORM app_private.invalid('lines');
      END IF;
    END IF;

    -- سعر الصرف
    v_rate_type := NULL;
    IF v_cur = v_base_cur THEN
      v_rate := 1;
    ELSE
      IF coalesce(v_basis, pol.rate_type) IN ('official', 'market') THEN
        v_rate_type := coalesce(v_basis, pol.rate_type);
        v_rate := (app_private.fx_rate_of(c, v_cur, v_at, v_rate_type)).rate;
      ELSE
        v_rate := (x ->> 'rate')::numeric;
        IF v_rate IS NULL OR v_rate <= 0 THEN
          PERFORM app_private.invalid('lines');
        END IF;
        BEGIN
          v_ref := (app_private.fx_rate_of(c, v_cur, v_at, 'market')).rate;
          v_rate_type := 'market';
        EXCEPTION WHEN SQLSTATE 'QDSTA' THEN
          v_ref := (app_private.fx_rate_of(c, v_cur, v_at, pol.rate_type)).rate;
          v_rate_type := pol.rate_type;
        END;
        v_dev := round(abs(v_rate - v_ref) / v_ref * 100, 3);
        IF v_dev > pol.max_deviation_pct THEN
          IF v_reason IS NULL OR char_length(v_reason) < 3 THEN
            RAISE EXCEPTION 'actual rate deviates % pct', v_dev USING ERRCODE = 'QDSTA', DETAIL = 'FX_RATE_DEVIATION';
          END IF;
          PERFORM app_private.require_second_factor();
        END IF;
      END IF;
    END IF;

    v_amt_base := round(v_amt_tx * v_rate, 3);
    IF v_amt_base <= 0 THEN
      PERFORM app_private.invalid('lines');
    END IF;
    v_total_base := v_total_base + v_amt_base;

    -- قيد إثبات التكلفة في الحساب الوسيط (landed_cost_in)
    IF v_settle = 'credit' OR v_party IS NOT NULL THEN
      v_entry := app_private.ledger_post(p_op, 'landed_cost_in', 'landed_cost', d.id, d.doc_date, d.branch_id,
        jsonb_build_object('amount', v_amt_tx), jsonb_build_object('settlement', 'credit'),
        app_private.subledger_context(NULL, NULL, v_party) || jsonb_build_object('currency', v_cur, 'description', v_desc || ' · إثبات تكلفة (' || ct.name || ')')
        || CASE WHEN v_cur <> v_base_cur THEN jsonb_strip_nulls(jsonb_build_object('rate', v_rate, 'rate_type', v_rate_type)) ELSE '{}' END);
      IF v_settle = 'cash' THEN
        SELECT o.id INTO v_item FROM app.open_items o WHERE o.company_id = c AND o.entry_id = v_entry AND o.party_id = v_party AND o.side = 'credit' ORDER BY o.line_no LIMIT 1;
        v_pay := app_private.payment(p_op, jsonb_build_object('party', v_party, 'branch', d.branch_id, 'date', d.doc_date::text,
          'splits', jsonb_build_array(jsonb_build_object('treasury', v_treas, 'amount', v_amt_tx, 'channel', 'cash')),
          'allocations', jsonb_build_array(jsonb_build_object('item', v_item, 'amount', v_amt_tx)),
          'reason', coalesce(v_reason, v_desc),
          '_fx', CASE WHEN v_cur <> v_base_cur THEN jsonb_strip_nulls(jsonb_build_object('rate', v_rate, 'rate_type', v_rate_type)) ELSE '{}' END),
          'disburse');
        IF v_pay ->> 'type' IS DISTINCT FROM 'payment' THEN
          RAISE EXCEPTION 'cash payment needs approval' USING ERRCODE = 'QDSTA', DETAIL = 'PAYMENT_APPROVAL_REQUIRED';
        END IF;
        v_pay_id := (v_pay ->> 'id')::uuid;
      END IF;
    ELSE
      -- نقدي بلا جهة (B5): مباشرة من الخزينة إلى landed_cost_clearing
      PERFORM app_private.require('payments.disburse', d.branch_id);
      PERFORM app_private.ledger_post(p_op, 'landed_cost_in', 'landed_cost', d.id, d.doc_date, d.branch_id,
        jsonb_build_object('amount', v_amt_tx), jsonb_build_object('settlement', 'cash'),
        app_private.subledger_context(v_treas, NULL, NULL) || jsonb_build_object('currency', v_cur, 'description', v_desc || ' · إثبات تكلفة (' || ct.name || ')')
        || CASE WHEN v_cur <> v_base_cur THEN jsonb_strip_nulls(jsonb_build_object('rate', v_rate, 'rate_type', v_rate_type)) ELSE '{}' END);
    END IF;

    INSERT INTO app.landed_cost_lines (company_id, landed_cost_id, line_no, cost_type, party_id, settlement, treasury_id, payment_id,
      currency, rate_basis, rate, amount_tx, amount_base, method, note)
    VALUES (c, d.id, v_line_no, ct.code, v_party, v_settle, v_treas, v_pay_id, v_cur, v_basis, v_rate, v_amt_tx, v_amt_base, v_method, x ->> 'note');

    -- حساب نصيب كل سطر فاتورة حسب طريقة التوزيع
    v_shares := array_fill(0::numeric, ARRAY[v_n_tgt]);
    IF v_method = 'manual' THEN
      IF jsonb_typeof(x -> 'manual') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'manual allocation required' USING ERRCODE = 'QDSTA', DETAIL = 'MANUAL_SUM_MISMATCH';
      END IF;
      v_m_sum := 0;
      FOR m IN SELECT jsonb_array_elements(x -> 'manual') LOOP
        v_found := false;
        FOR i IN 1 .. v_n_tgt LOOP
          IF ((v_targets -> (i - 1)) ->> 'invoice_id') = (m ->> 'invoice')
             AND (((v_targets -> (i - 1)) ->> 'line_no')::int) = ((m ->> 'line_no')::int) THEN
            v_shares[i] := v_shares[i] + app_private.money_arg(m -> 'amount', 'lines');
            v_m_sum := v_m_sum + app_private.money_arg(m -> 'amount', 'lines');
            v_found := true;
            EXIT;
          END IF;
        END LOOP;
        IF NOT v_found THEN
          PERFORM app_private.invalid('lines');
        END IF;
      END LOOP;
      IF v_m_sum <> v_amt_base THEN
        RAISE EXCEPTION 'manual allocation sum % <> line base %', v_m_sum, v_amt_base USING ERRCODE = 'QDSTA', DETAIL = 'MANUAL_SUM_MISMATCH';
      END IF;
    ELSE
      v_weights := array_fill(0::numeric, ARRAY[v_n_tgt]);
      v_w_sum := 0;
      FOR i IN 1 .. v_n_tgt LOOP
        IF v_method = 'value' THEN
          v_weights[i] := ((v_targets -> (i - 1)) ->> 'value_base')::numeric;
        ELSIF v_method = 'qty' THEN
          v_weights[i] := ((v_targets -> (i - 1)) ->> 'qty_base')::numeric;
        ELSIF v_method = 'weight' THEN
          IF (v_targets -> (i - 1)) -> 'weight_kg' = 'null'::jsonb OR (v_targets -> (i - 1)) ->> 'weight_kg' IS NULL THEN
            RAISE EXCEPTION 'variant missing weight_kg' USING ERRCODE = 'QDSTA', DETAIL = 'MEASURE_MISSING';
          END IF;
          v_weights[i] := ((v_targets -> (i - 1)) ->> 'qty_base')::numeric * ((v_targets -> (i - 1)) ->> 'weight_kg')::numeric;
        ELSIF v_method = 'volume' THEN
          IF (v_targets -> (i - 1)) -> 'volume_m3' = 'null'::jsonb OR (v_targets -> (i - 1)) ->> 'volume_m3' IS NULL THEN
            RAISE EXCEPTION 'variant missing volume_m3' USING ERRCODE = 'QDSTA', DETAIL = 'MEASURE_MISSING';
          END IF;
          v_weights[i] := ((v_targets -> (i - 1)) ->> 'qty_base')::numeric * ((v_targets -> (i - 1)) ->> 'volume_m3')::numeric;
        END IF;
        v_w_sum := v_w_sum + v_weights[i];
      END LOOP;
      IF v_w_sum <= 0 THEN
        PERFORM app_private.invalid('lines');
      END IF;
      v_rem := v_amt_base;
      FOR i IN 1 .. v_n_tgt LOOP
        v_shares[i] := trunc(v_amt_base * v_weights[i] / v_w_sum, 3);
        v_rem := v_rem - v_shares[i];
      END LOOP;
      FOR i IN SELECT o.n FROM (SELECT g.n, (v_amt_base * v_weights[g.n] / v_w_sum) AS sh FROM generate_series(1, v_n_tgt) g (n)) o
               ORDER BY o.sh - trunc(o.sh, 3) DESC, o.n LOOP
        EXIT WHEN v_rem <= 0;
        v_shares[i] := v_shares[i] + 0.001;
        v_rem := v_rem - 0.001;
      END LOOP;
    END IF;

    -- تقسيم نصيب كل سطر فاتورة بين المخزون المتبقي وتكلفة المبيعات (COGS)
    FOR i IN 1 .. v_n_tgt LOOP
      v_ratio := (v_var_rem_ratio ->> ((v_targets -> (i - 1)) ->> 'variant_id'))::numeric;
      v_inv_share := round(v_shares[i] * v_ratio, 3);
      v_cogs_share := v_shares[i] - v_inv_share;
      v_total_inv := v_total_inv + v_inv_share;
      v_total_cogs := v_total_cogs + v_cogs_share;

      INSERT INTO app.landed_cost_allocations (company_id, landed_cost_id, cost_line_no, invoice_id, invoice_line_no, variant_id,
        total_base, inventory_base, cogs_base)
      VALUES (c, d.id, v_line_no, ((v_targets -> (i - 1)) ->> 'invoice_id')::uuid, ((v_targets -> (i - 1)) ->> 'line_no')::smallint,
        ((v_targets -> (i - 1)) ->> 'variant_id')::uuid, v_shares[i], v_inv_share, v_cogs_share);

      -- تجميع نصيب المخزون لكل متغير لتوزيعه على المخازن الحالية (Q11)
      IF v_inv_share > 0 THEN
        v_key := (v_targets -> (i - 1)) ->> 'variant_id';
        v_var_totals := jsonb_set(v_var_totals, ARRAY[v_key],
          to_jsonb(coalesce((v_var_totals ->> v_key)::numeric, 0) + v_inv_share));
      END IF;
    END LOOP;
  END LOOP;

  -- توزيع نصيب المخزون لكل متغير على المخازن الحالية التي تحوي رصيداً (Q11)
  FOR t_rec IN SELECT e.key::uuid AS variant_id, (e.value #>> '{}')::numeric(14,3) AS inv_amt FROM jsonb_each(v_var_totals) e ORDER BY 1 LOOP
    SELECT coalesce(jsonb_agg(jsonb_build_object('warehouse', sb.warehouse_id, 'on_hand', sb.on_hand) ORDER BY sb.warehouse_id), '[]'::jsonb)
    INTO v_wh_list
    FROM app.stock_balances sb WHERE sb.company_id = c AND sb.variant_id = t_rec.variant_id AND sb.on_hand > 0;

    v_wh_n := jsonb_array_length(v_wh_list);
    IF v_wh_n = 0 THEN
      -- لم يبقَ رصيد وقت الترحيل -> يذهب إلى COGS
      v_total_inv := v_total_inv - t_rec.inv_amt;
      v_total_cogs := v_total_cogs + t_rec.inv_amt;
      CONTINUE;
    END IF;
    SELECT sum((e ->> 'on_hand')::numeric) INTO v_wh_sum FROM jsonb_array_elements(v_wh_list) e;
    v_wh_shares := array_fill(0::numeric, ARRAY[v_wh_n]);
    v_wh_rem := t_rec.inv_amt;
    FOR i IN 1 .. v_wh_n LOOP
      v_wh_shares[i] := trunc(t_rec.inv_amt * ((v_wh_list -> (i - 1)) ->> 'on_hand')::numeric / v_wh_sum, 3);
      v_wh_rem := v_wh_rem - v_wh_shares[i];
    END LOOP;
    FOR i IN SELECT o.n FROM (SELECT g.n, (t_rec.inv_amt * ((v_wh_list -> (g.n - 1)) ->> 'on_hand')::numeric / v_wh_sum) AS sh
               FROM generate_series(1, v_wh_n) g (n)) o ORDER BY o.sh - trunc(o.sh, 3) DESC, o.n LOOP
      EXIT WHEN v_wh_rem <= 0;
      v_wh_shares[i] := v_wh_shares[i] + 0.001;
      v_wh_rem := v_wh_rem - 0.001;
    END LOOP;

    FOR i IN 1 .. v_wh_n LOOP
      IF v_wh_shares[i] <= 0 THEN CONTINUE; END IF;
      -- تحديث تكلفة السيريال المحدد إن وُجد
      v_ser_arr := NULL;
      IF EXISTS (SELECT 1 FROM app.product_variants v JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id
                 WHERE v.company_id = c AND v.id = t_rec.variant_id AND pr.track_serial AND pr.valuation = 'specific') THEN
        SELECT coalesce(jsonb_agg(su.id ORDER BY su.id), '[]'::jsonb) INTO v_ser_list
        FROM app.serial_units su
        WHERE su.company_id = c AND su.variant_id = t_rec.variant_id
          AND su.warehouse_id = ((v_wh_list -> (i - 1)) ->> 'warehouse')::uuid AND su.disposition = 'stock';
        v_ser_n := jsonb_array_length(v_ser_list);
        IF v_ser_n > 0 THEN
          v_ser_base := trunc(v_wh_shares[i] / v_ser_n, 3);
          v_ser_rem := v_wh_shares[i] - v_ser_base * v_ser_n;
          v_ser_arr := '[]'::jsonb;
          FOR w IN SELECT g.n, (v_ser_list ->> (g.n - 1))::uuid AS uid FROM generate_series(1, v_ser_n) g (n) LOOP
            v_ser_arr := v_ser_arr || jsonb_build_array(jsonb_build_object('unit', w.uid,
              'delta', v_ser_base + CASE WHEN v_ser_rem >= 0.001 THEN 0.001 ELSE 0 END));
            IF v_ser_rem >= 0.001 THEN v_ser_rem := v_ser_rem - 0.001; END IF;
          END LOOP;
        END IF;
      END IF;
      v_adj_lines := v_adj_lines || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'warehouse', ((v_wh_list -> (i - 1)) ->> 'warehouse')::uuid,
        'variant', t_rec.variant_id,
        'value', v_wh_shares[i],
        'serials', v_ser_arr
      )));
    END LOOP;
  END LOOP;

  -- تطبيق cost_adjust وترحيل قيود landed_cost_alloc
  IF jsonb_array_length(v_adj_lines) > 0 THEN
    v_has_adj := true;
    FOR w IN SELECT DISTINCT (e ->> 'warehouse')::uuid AS wh FROM jsonb_array_elements(v_adj_lines) e ORDER BY 1 LOOP
      PERFORM app_private.require('procurement.landed_cost', NULL, w.wh);
    END LOOP;
    PERFORM app_private.stock_cost_adjust(v_doc, v_adj_lines, false);
    PERFORM app_private.stock_document(v_doc, 'cost_adjust', d.branch_id, p_op, NULL);
    FOR w IN SELECT (e ->> 'warehouse')::uuid AS wh, sum((e ->> 'value')::numeric) AS v
             FROM jsonb_array_elements(v_adj_lines) e GROUP BY 1 HAVING sum((e ->> 'value')::numeric) > 0 ORDER BY 1 LOOP
      SELECT jsonb_object_agg(r.key, w.wh) INTO v_inv FROM app.posting_roles r WHERE r.control_kind = 'inventory';
      PERFORM app_private.ledger_post(p_op, 'landed_cost_alloc', 'landed_cost', d.id, d.doc_date, d.branch_id,
        jsonb_build_object('amount', w.v), jsonb_build_object('target', 'inventory'),
        jsonb_build_object('warehouses', v_inv, 'description', v_desc || ' · توزيع على المخزون'));
    END LOOP;
  END IF;

  IF v_total_cogs > 0 THEN
    PERFORM app_private.ledger_post(p_op, 'landed_cost_alloc', 'landed_cost', d.id, d.doc_date, d.branch_id,
      jsonb_build_object('amount', v_total_cogs), jsonb_build_object('target', 'cogs'),
      jsonb_build_object('description', v_desc || ' · توزيع على تكلفة المبيعات'));
  END IF;

  UPDATE app.landed_costs x SET status = 'posted', total_base = v_total_base, inventory_base = v_total_inv, cogs_base = v_total_cogs,
    year = v_year, no = v_no, stock_document_id = CASE WHEN v_has_adj THEN v_doc END,
    posted_by = app.user_id(), posted_at = now(), updated_by = app.user_id()
  WHERE x.company_id = c AND x.id = d.id RETURNING x.version INTO v_ver;
  PERFORM app_private.record_company_event(c, app.user_id(), 'landed_cost_posted', d.id);
  RETURN app_private.res('landed_cost', d.id, v_ver);
END $$;

-- 4. تحديث app.read_purchase_invoice لإرجاع إجمالي التكاليف الإضافية المرحّلة المخصّصة لهذه الفاتورة (links.landed_cost_base)
CREATE OR REPLACE FUNCTION app.read_purchase_invoice(p_invoice uuid)
RETURNS TABLE (id uuid, status text, number text, branch_id uuid, warehouse_id uuid, supplier_id uuid, supplier_name text, doc_date date, due_date date,
  currency text, rate_basis text, rate numeric, rate_reference text, ref_rate numeric, ref_rate_type text, deviation_pct numeric, supplier_no text,
  settlement text, treasury_id uuid, note text, advances jsonb, draft_rate numeric, lines jsonb, goods_tx numeric, tax_tx numeric, total_tx numeric,
  goods_base numeric, total_base numeric, advance_tx numeric, links jsonb, prev_id uuid, next_id uuid, posted_at timestamptz, reversed_at timestamptz,
  reversal_reason text, created_at timestamptz, version integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  d app.purchase_invoices;
BEGIN
  IF NOT app_private.has_any_scope('{procurement.view,procurement.invoice,procurement.landed_cost,procurement.return,procurement.return_draft}') THEN
    PERFORM app_private.require_any('procurement.view');
  END IF;
  SELECT * INTO d FROM app.purchase_invoices x WHERE x.company_id = c AND x.id = p_invoice;
  IF d.id IS NULL OR NOT app_private.can_any('{procurement.view,procurement.invoice,procurement.landed_cost,procurement.return,procurement.return_draft}', NULL, d.warehouse_id) THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT d.id, d.status, CASE WHEN d.no IS NOT NULL THEN app_private.document_number(d.branch_id, 'purchase_invoice', d.year, d.no) END,
    d.branch_id, d.warehouse_id, d.supplier_id, (SELECT pt.name FROM app.parties pt WHERE pt.company_id = c AND pt.id = d.supplier_id), d.doc_date, d.due_date,
    d.currency, d.rate_basis, d.rate, d.rate_reference, d.ref_rate, d.ref_rate_type, d.deviation_pct, d.supplier_no, d.settlement, d.treasury_id, d.note,
    coalesce(d.body -> 'advances', '[]'), (d.body ->> 'rate')::numeric,
    CASE WHEN d.status = 'draft' THEN
      (SELECT coalesce(jsonb_agg(e || jsonb_build_object('product_name', pr.name, 'cf', app_private.item_cf(pr.id), 'label', v.label, 'unit_name', u.unit,
         'factor', coalesce(u.factor, 1), 'base_unit', pr.base_unit, 'track_lot', pr.track_lot, 'track_serial', pr.track_serial) ORDER BY g.n), '[]')
       FROM jsonb_array_elements(coalesce(d.body -> 'lines', '[]')) WITH ORDINALITY AS g (e, n)
       LEFT JOIN app.product_variants v ON v.company_id = c AND v.id = (g.e ->> 'variant')::uuid
       LEFT JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id
       LEFT JOIN app.variant_units u ON u.company_id = c AND u.id = (g.e ->> 'unit')::uuid)
    ELSE
      (SELECT coalesce(jsonb_agg(jsonb_build_object('line_no', l.line_no, 'variant', l.variant_id, 'unit', l.unit_id, 'qty', l.qty, 'bonus', l.bonus_qty,
         'price', l.price, 'discount', l.discount, 'tax', l.tax, 'net', l.net_tx, 'value_base', l.value_base, 'warehouse', l.warehouse_id, 'note', l.note,
         'receipt', l.receipt_id, 'receipt_line', l.receipt_line_no, 'price_deviation_pct', l.price_deviation_pct, 'match_override_reason', l.match_override_reason,
         'returned_qty', coalesce((SELECT sum(rl.qty) FROM app.purchase_return_lines rl JOIN app.purchase_returns pr2 ON pr2.company_id = rl.company_id AND pr2.id = rl.return_id
            WHERE rl.company_id = c AND rl.invoice_id = d.id AND rl.invoice_line_no = l.line_no AND pr2.status = 'posted'), 0),
         'product_name', pr.name, 'cf', app_private.item_cf(pr.id), 'label', v.label, 'unit_name', u.unit, 'factor', l.factor, 'base_unit', pr.base_unit,
         'track_lot', pr.track_lot, 'track_serial', pr.track_serial) ORDER BY l.line_no), '[]')
       FROM app.purchase_invoice_lines l
       JOIN app.product_variants v ON v.company_id = l.company_id AND v.id = l.variant_id
       JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id
       LEFT JOIN app.variant_units u ON u.company_id = l.company_id AND u.id = l.unit_id
       WHERE l.company_id = c AND l.invoice_id = d.id)
    END,
    d.goods_tx, d.tax_tx, d.total_tx, d.goods_base, d.total_base, d.advance_tx,
    jsonb_build_object(
      'entries', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'kind', j.kind, 'event', j.event_key) ORDER BY j.entry_seq), '[]')
                  FROM app.journal_entries j WHERE j.company_id = c AND j.source_type = 'purchase_invoice' AND j.source_id = d.id),
      'payment', d.payment_id,
      'stock_document', d.stock_document_id,
      'reversal_stock_document', d.reversal_stock_document_id,
      'variance_stock_document', d.variance_stock_document_id,
      'receipts', (SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('id', gr.id, 'number', app_private.document_number(gr.branch_id, 'purchase_receipt', gr.year, gr.no), 'status', gr.status)), '[]')
                   FROM app.purchase_invoice_lines il JOIN app.purchase_receipts gr ON gr.company_id = il.company_id AND gr.id = il.receipt_id
                   WHERE il.company_id = c AND il.invoice_id = d.id AND il.receipt_id IS NOT NULL),
      'landed_costs', (SELECT count(*)::int FROM app.landed_cost_invoices lci JOIN app.landed_costs lc ON lc.company_id = lci.company_id AND lc.id = lci.landed_cost_id
                       WHERE lci.company_id = c AND lci.invoice_id = d.id AND lc.status <> 'reversed'),
      'landed_cost_base', (SELECT coalesce(sum(a.total_base), 0) FROM app.landed_cost_allocations a JOIN app.landed_costs lc ON lc.company_id = a.company_id AND lc.id = a.landed_cost_id
                           WHERE a.company_id = c AND a.invoice_id = d.id AND lc.status = 'posted'),
      'landed_cost_list', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', lc.id, 'number', CASE WHEN lc.no IS NOT NULL THEN app_private.document_number(lc.branch_id, 'landed_cost', lc.year, lc.no) END, 'status', lc.status, 'total_base', lc.total_base) ORDER BY lc.id DESC), '[]')
                           FROM app.landed_cost_invoices lci JOIN app.landed_costs lc ON lc.company_id = lci.company_id AND lc.id = lci.landed_cost_id
                           WHERE lci.company_id = c AND lci.invoice_id = d.id),
      'returns', (SELECT count(*)::int FROM app.purchase_returns pr WHERE pr.company_id = c AND pr.invoice_id = d.id AND pr.status <> 'reversed'),
      'return_list', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', pr.id, 'number', CASE WHEN pr.no IS NOT NULL THEN app_private.document_number(pr.branch_id, 'purchase_return', pr.year, pr.no) END, 'status', pr.status, 'total_tx', pr.total_tx) ORDER BY pr.id DESC), '[]')
                      FROM app.purchase_returns pr WHERE pr.company_id = c AND pr.invoice_id = d.id)),
    (SELECT x.id FROM app.purchase_invoices x WHERE x.company_id = c AND x.id > d.id AND app_private.can_any('{procurement.view,procurement.invoice,procurement.landed_cost,procurement.return,procurement.return_draft}', NULL, x.warehouse_id) ORDER BY x.id LIMIT 1),
    (SELECT x.id FROM app.purchase_invoices x WHERE x.company_id = c AND x.id < d.id AND app_private.can_any('{procurement.view,procurement.invoice,procurement.landed_cost,procurement.return,procurement.return_draft}', NULL, x.warehouse_id) ORDER BY x.id DESC LIMIT 1),
    d.posted_at, d.reversed_at, d.reversal_reason, d.created_at, d.version;
END $$;
