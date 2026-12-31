SET LOCAL ROLE qayd_owner;

-- إصلاحات الدفعة 1 من التدقيق الحي (Batch 1 — P0 / P1 / P2 / P3):
-- F-01 (P0): الحفاظ على سعر شريحة الكميات (store_order_lines.unit_price) عند إنشاء سطور الحجز (app.reservation_lines) في التحويل التلقائي واليدوي مع إبقاء reservation_lines غير قابل للتعديل (append-only) ومنع تلاعب العملاء الخارجيين بالأسعار.
-- F-02 (P1): منع الكميات الكسرية لأصناف العدّ (مثل قطعة) في فواتير المبيعات (sales.save) عبر دالة تحقق موحّدة app_private.assert_unit_qty.
-- F-03 (P2): رفض كود الخصم المستنفد أو غير الصالح صراحةً (422 VALIDATION field=promo_code) بدلاً من إسقاطه صمتاً في create_public_store_order.
-- F-08 (P3): الحفاظ على السعر والتصنيف الحاليين عند تعديل الصنف عبر catalog.update_product دون تمرير price أو category.

-- 1) دالة مساعدة موحّدة للتحقق من قابلية الوحدة للكسور (F-02)
CREATE OR REPLACE FUNCTION app_private.assert_unit_qty(p_company uuid, p_variant uuid, p_unit text, p_qty numeric) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_unit text;
  v_allow_frac boolean := false;
BEGIN
  IF p_qty IS NULL OR p_qty = trunc(p_qty) THEN
    RETURN;
  END IF;

  IF nullif(btrim(coalesce(p_unit, '')), '') IS NOT NULL THEN
    v_unit := btrim(p_unit);
  ELSE
    SELECT p.base_unit INTO v_unit
    FROM app.product_variants v
    JOIN app.products p ON p.company_id = v.company_id AND p.id = v.product_id
    WHERE v.company_id = p_company AND v.id = p_variant;
  END IF;

  IF v_unit IS NULL THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM app.unit_names un
    WHERE un.company_id = p_company
      AND un.name = v_unit
      AND un.status = 'active'
      AND un.kind IN ('weight', 'length', 'volume')
  ) INTO v_allow_frac;

  IF NOT v_allow_frac THEN
    PERFORM app_private.invalid('qty');
  END IF;
END $$;

-- 2) تحديث do_sales_save لتطبيق منع الكسور على أصناف العدّ (F-02)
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
  v_ln jsonb;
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
  -- F-02: منع الكميات الكسرية لأصناف العدّ (قطعة/علبة...)
  FOR v_ln IN SELECT jsonb_array_elements(v_lines) LOOP
    PERFORM app_private.assert_unit_qty(c, (v_ln ->> 'variant')::uuid, v_ln ->> 'unit', (v_ln ->> 'qty')::numeric);
  END LOOP;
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

-- 3) تحديث do_reservations_reserve لقبول unit_price حصراً عبر الجسر الموثوق من المتجر الإلكتروني (F-01)
CREATE OR REPLACE FUNCTION app_private.do_reservations_reserve(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  b uuid := (p ->> 'branch')::uuid;
  w uuid := (p ->> 'warehouse')::uuid;
  cu uuid := (p ->> 'customer')::uuid;
  r uuid := app_private.new_id();
  l jsonb := '[]';
  x jsonb;
  i integer := 0;
  pol record;
  ver timestamptz;
  st text;
  why text;
  y integer := app_private.company_year();
  v_allow_price boolean := (current_setting('app.storefront_price_override', true) = '1');
BEGIN
  IF jsonb_typeof(p -> 'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(p -> 'lines') = 0 THEN
    PERFORM app_private.invalid('lines');
  END IF;
  FOR x IN SELECT jsonb_array_elements(p -> 'lines') LOOP
    i := i + 1;
    IF jsonb_typeof(x) IS DISTINCT FROM 'object'
       OR (CASE WHEN v_allow_price THEN (x - '{variant,qty,unit_price}'::text[]) ELSE (x - '{variant,qty}'::text[]) END) <> '{}'::jsonb
       OR jsonb_typeof(x -> 'variant') IS DISTINCT FROM 'string' THEN
      PERFORM app_private.invalid('lines');
    END IF;
    l := l || jsonb_build_object(
      'warehouse', w,
      'variant', x ->> 'variant',
      'qty', app_private.qty_arg(x -> 'qty', false),
      'line', i,
      'unit_price', CASE WHEN v_allow_price AND x ? 'unit_price' AND jsonb_typeof(x -> 'unit_price') <> 'null' THEN app_private.money_arg(x -> 'unit_price', 'lines') ELSE NULL END
    );
  END LOOP;
  PERFORM app_private.require('reservations.create', b, NULL, NULL, app_private.variant_activities(l));
  IF NOT EXISTS (SELECT 1 FROM app.branch_warehouses x WHERE x.company_id = c AND x.branch_id = b AND x.warehouse_id = w) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF (SELECT count(DISTINCT e ->> 'variant') FROM jsonb_array_elements(l) e) <> i THEN
    PERFORM app_private.invalid('lines');
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(l) e (variant uuid) LEFT JOIN app.product_variants v ON v.company_id = c AND v.id = e.variant WHERE v.id IS NULL) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(l) e (variant uuid) JOIN app.product_variants v ON v.company_id = c AND v.id = e.variant
       JOIN app.products pr ON pr.company_id = c AND pr.id = v.product_id WHERE pr.kind = 'service') THEN
    PERFORM app_private.invalid('lines');
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(l) e (variant uuid) JOIN app.product_variants v ON v.company_id = c AND v.id = e.variant
       JOIN app.products pr ON pr.company_id = c AND pr.id = v.product_id WHERE v.status <> 'active' OR pr.status <> 'active') THEN
    RAISE EXCEPTION 'inactive variant' USING ERRCODE = 'QDSTA';
  END IF;
  SELECT g.verified INTO ver FROM app_private.guard_customer(cu, 'customers.view') g;
  SELECT * INTO pol FROM app_private.policy_of(c, app_private.current_policy(c));
  INSERT INTO app.reservation_lines (company_id, reservation_id, line_no, variant_id, qty, unit_price)
  SELECT c, r, e.line, e.variant, e.qty, coalesce(e.unit_price, v.price, pr.price)
  FROM jsonb_to_recordset(l) e (variant uuid, qty numeric, line smallint, unit_price numeric)
  JOIN app.product_variants v ON v.company_id = c AND v.id = e.variant
  JOIN app.products pr ON pr.company_id = c AND pr.id = v.product_id;
  IF ver IS NULL AND (SELECT count(*) FROM app.reservations x WHERE x.company_id = c AND x.customer_id = cu AND x.hold_status IN ('held', 'confirmed')) >= pol.unverified_open_max THEN
    st := 'waitlisted';
    why := 'unverified_cap';
  ELSE
    PERFORM app_private.lock_stock(c, l);
    st := CASE WHEN app_private.claims_add(c, 'reservation', r, NULL, NULL, l, NOT coalesce((p ->> 'waitlist')::boolean, false)) THEN 'held' ELSE 'waitlisted' END;
    why := CASE WHEN st = 'waitlisted' THEN 'not_available' END;
  END IF;
  INSERT INTO app.reservations (company_id, id, branch_id, year, no, warehouse_id, customer_id, source, policy_id, hold_status, confirm_by, created_by)
  VALUES (c, r, b, y, app_private.next_document_no(b, 'reservation', y), w, cu, p ->> 'source', pol.id, st,
    CASE WHEN st = 'held' THEN now() + make_interval(hours => pol.hold_hours) END, app.user_id());
  INSERT INTO app.customer_branches (company_id, customer_id, branch_id) VALUES (c, cu, b) ON CONFLICT DO NOTHING;
  PERFORM app_private.reservation_event(c, r, CASE WHEN st = 'held' THEN 'reserved' ELSE 'waitlisted' END, app.user_id(), why);
  PERFORM app_private.record_company_event(c, app.user_id(), 'reservation_created', r);
  RETURN app_private.res('reservation', r, 1);
END $$;

-- 4) تحديث do_store_convert_order لتمرير سعر الشريحة عند التحويل اليدوي (F-01)
CREATE OR REPLACE FUNCTION app_private.do_store_convert_order(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'order')::uuid;
  o app.store_orders;
  s app.store_settings;
  v_branch uuid;
  v_wh uuid;
  v_lines jsonb;
  v_res jsonb;
  v_res_id uuid;
BEGIN
  SELECT * INTO o FROM app.store_orders WHERE company_id = c AND id = v_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF o.status = 'converted' AND o.reservation_id IS NOT NULL THEN
    RETURN app_private.res('store_order', o.id, o.version) || jsonb_build_object('reservation', o.reservation_id, 'already_converted', true);
  END IF;
  IF o.status = 'cancelled' THEN
    RAISE EXCEPTION 'order is cancelled' USING ERRCODE = 'QDSTA';
  END IF;

  SELECT * INTO s FROM app.store_settings WHERE company_id = c;
  v_branch := coalesce(nullif(p ->> 'branch', '')::uuid, s.default_branch_id);
  v_wh := coalesce(nullif(p ->> 'warehouse', '')::uuid, s.default_warehouse_id);
  IF v_branch IS NULL OR v_wh IS NULL THEN
    PERFORM app_private.invalid('warehouse');
  END IF;

  SELECT jsonb_agg(jsonb_build_object('variant', l.variant_id, 'qty', l.qty, 'unit_price', l.unit_price) ORDER BY l.line_no)
  INTO v_lines
  FROM app.store_order_lines l
  WHERE l.company_id = c AND l.order_id = o.id;

  IF v_lines IS NULL OR jsonb_array_length(v_lines) = 0 THEN
    PERFORM app_private.invalid('lines');
  END IF;

  PERFORM set_config('app.storefront_price_override', '1', true);
  BEGIN
    v_res := app_private.do_orders_create(p_op, jsonb_strip_nulls(jsonb_build_object(
      'branch', v_branch,
      'warehouse', v_wh,
      'name', o.customer_name,
      'phone', o.customer_phone,
      'phone2', o.customer_phone2,
      'source', 'storefront',
      'fulfillment', o.fulfillment,
      'city', o.city_id,
      'area', o.area,
      'street', o.street,
      'landmark', o.landmark,
      'discount', o.discount_amount,
      'fee', o.delivery_fee,
      'fee_payer', 'customer',
      'note', concat_ws(' | ', 'طلب متجر #' || o.order_no, o.note),
      'lines', v_lines,
      'waitlist', true
    )), NULL);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.storefront_price_override', '', true);
    RAISE;
  END;
  PERFORM set_config('app.storefront_price_override', '', true);

  v_res_id := (v_res ->> 'id')::uuid;

  UPDATE app.store_orders
  SET status = 'converted', reservation_id = v_res_id, auto_reserve_note = NULL, version = version + 1, updated_at = now()
  WHERE company_id = c AND id = o.id;

  PERFORM app_private.record_company_event(c, app.user_id(), 'store_order_converted', o.id);
  RETURN app_private.res('store_order', o.id, o.version + 1) || jsonb_build_object('reservation', v_res_id);
END $$;

-- 5) تحديث create_public_store_order لإصلاح F-01 (سعر الشريحة في الحجز التلقائي) وF-03 (رفض الكوبون المستنفد صراحةً)
CREATE OR REPLACE FUNCTION app.create_public_store_order(p_slug text, p_payload jsonb, p_ip_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  s app.store_settings;
  v_name text := btrim(coalesce(p_payload ->> 'customer_name', ''));
  v_phone text := app_private.norm_phone(coalesce(p_payload ->> 'customer_phone', ''));
  v_phone2 text := CASE WHEN nullif(btrim(coalesce(p_payload ->> 'customer_phone2', '')), '') IS NOT NULL THEN app_private.norm_phone(p_payload ->> 'customer_phone2') END;
  v_fulfill text := coalesce(nullif(btrim(p_payload ->> 'fulfillment'), ''), 'courier');
  v_city smallint := CASE WHEN p_payload ? 'city_id' AND nullif(p_payload ->> 'city_id', '') IS NOT NULL THEN (p_payload ->> 'city_id')::smallint ELSE NULL END;
  v_items jsonb := p_payload -> 'items';
  v_item jsonb;
  v_line_no smallint := 0;
  v_order_id uuid := app_private.new_id();
  v_order_no text;
  v_subtotal numeric := 0;
  v_discount numeric := 0;
  v_fee numeric := 0;
  v_free_ship boolean := false;
  v_promo_code text := upper(btrim(coalesce(p_payload ->> 'promo_code', '')));
  v_promo app.store_promo_codes;
  v_total numeric;
  v_var record;
  v_qty numeric;
  v_unit_price numeric;
  v_line_total numeric;
  v_res_id uuid;
  v_auto_note text;
  v_status text := 'pending_review';
  v_res_lines jsonb := '[]'::jsonb;
  v_res jsonb;
  v_ip text := coalesce(nullif(p_ip_hash, ''), 'anon');
  v_allow_frac boolean := false;
  v_all_safe_ok boolean := true;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  SELECT * INTO s FROM app.store_settings WHERE company_id = c AND is_enabled = true;
  IF NOT FOUND THEN RAISE EXCEPTION 'store not found' USING ERRCODE = 'P0002'; END IF;

  IF NOT app_private.store_rate_hit(c, 'order:ip:' || v_ip, 20, 600) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT_IP';
  END IF;
  IF v_phone IS NOT NULL AND NOT app_private.store_rate_hit(c, 'order:ph:' || v_phone, 10, 600) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT_PHONE';
  END IF;

  IF char_length(v_name) < 2 OR char_length(v_name) > 120 THEN PERFORM app_private.invalid('customer_name'); END IF;
  IF v_phone IS NULL THEN PERFORM app_private.invalid('customer_phone'); END IF;
  IF v_fulfill NOT IN ('courier', 'pickup') THEN PERFORM app_private.invalid('fulfillment'); END IF;
  IF v_fulfill = 'courier' AND v_city IS NULL THEN PERFORM app_private.invalid('city_id'); END IF;
  IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' OR jsonb_array_length(v_items) = 0 OR jsonb_array_length(v_items) > 50 THEN
    PERFORM app_private.invalid('items');
  END IF;

  IF v_fulfill = 'courier' THEN
    SELECT sr.fee INTO v_fee
    FROM app.store_shipping_rates sr
    WHERE sr.company_id = c AND sr.city_id = v_city AND sr.is_active = true;
    IF NOT FOUND THEN PERFORM app_private.invalid('city_id'); END IF;
  END IF;

  v_order_no := 'ST-' || to_char(now(), 'YYMMDD') || '-' || upper(right(replace(v_order_id::text, '-', ''), 6));

  INSERT INTO app.store_orders (
    company_id, id, order_no, status, customer_name, customer_phone, customer_phone2,
    fulfillment, city_id, area, street, landmark, note, promo_code,
    subtotal, discount_amount, delivery_fee, total, source_ip_hash
  ) VALUES (
    c, v_order_id, v_order_no, 'pending_review', v_name, v_phone, v_phone2,
    v_fulfill, v_city,
    nullif(btrim(p_payload ->> 'area'), ''),
    nullif(btrim(p_payload ->> 'street'), ''),
    nullif(btrim(p_payload ->> 'landmark'), ''),
    nullif(btrim(p_payload ->> 'note'), ''),
    NULL, 0, 0, 0, 0, left(nullif(p_ip_hash, ''), 64)
  );

  FOR v_item IN SELECT jsonb_array_elements(v_items) LOOP
    v_line_no := v_line_no + 1;
    v_qty := round(coalesce((v_item ->> 'qty')::numeric, 0), 3);
    IF v_qty <= 0 OR v_qty > 999 THEN PERFORM app_private.invalid('qty'); END IF;

    SELECT p.id AS product_id, p.name AS product_name, p.base_unit AS base_unit, v.id AS variant_id,
           coalesce(v.label, p.base_unit) AS variant_label,
           coalesce(v.price, p.price, 0) AS unit_price
    INTO v_var
    FROM app.product_variants v
    JOIN app.products p ON p.company_id = v.company_id AND p.id = v.product_id
    JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
    LEFT JOIN app.store_variant_settings svs ON svs.company_id = v.company_id AND svs.variant_id = v.id
    WHERE v.company_id = c AND v.id = (v_item ->> 'variant_id')::uuid
      AND v.status = 'active' AND p.status = 'active'
      AND sp.show_in_storefront = true
      AND coalesce(svs.show_in_storefront, true) = true;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'product unavailable' USING ERRCODE = 'P0002', DETAIL = 'VARIANT_UNAVAILABLE';
    END IF;

    IF v_qty <> trunc(v_qty) THEN
      SELECT EXISTS (
        SELECT 1 FROM app.unit_names un
        WHERE un.company_id = c AND un.name = v_var.base_unit AND un.status = 'active'
          AND un.kind IN ('weight', 'length', 'volume')
      ) INTO v_allow_frac;
      IF NOT v_allow_frac THEN PERFORM app_private.invalid('qty'); END IF;
    END IF;

    IF app_private.store_available_qty(c, v_var.variant_id, s.default_warehouse_id) < v_qty THEN
      v_all_safe_ok := false;
    END IF;

    v_unit_price := app_private.store_tier_unit_price(c, v_var.product_id, v_qty, v_var.unit_price);
    v_line_total := round(v_qty * v_unit_price, 3);
    v_subtotal := v_subtotal + v_line_total;

    INSERT INTO app.store_order_lines (
      company_id, order_id, line_no, product_id, variant_id, product_name, variant_label, qty, unit_price, line_total
    ) VALUES (
      c, v_order_id, v_line_no, v_var.product_id, v_var.variant_id, v_var.product_name, v_var.variant_label, v_qty, v_unit_price, v_line_total
    );

    v_res_lines := v_res_lines || jsonb_build_object('variant', v_var.variant_id, 'qty', v_qty, 'unit_price', v_unit_price);
  END LOOP;

  IF s.free_shipping_threshold IS NOT NULL AND v_subtotal >= s.free_shipping_threshold THEN
    v_free_ship := true;
  END IF;

  -- F-03 (P2): رفض الكوبون المستنفد أو غير الصالح صراحةً بدلاً من إسقاطه صمتاً
  IF v_promo_code <> '' THEN
    SELECT * INTO v_promo FROM app.store_promo_codes x
    WHERE x.company_id = c AND x.code = v_promo_code AND x.is_active = true
      AND (x.expires_at IS NULL OR x.expires_at > now())
    FOR UPDATE;
    IF FOUND AND v_subtotal >= v_promo.min_order_amount AND (v_promo.max_uses IS NULL OR v_promo.used_count < v_promo.max_uses) THEN
      IF v_promo.discount_type = 'percent' THEN
        v_discount := round(v_subtotal * (v_promo.discount_value / 100.0), 3);
      ELSIF v_promo.discount_type = 'fixed' THEN
        v_discount := least(v_subtotal, v_promo.discount_value);
      ELSIF v_promo.discount_type = 'free_shipping' THEN
        v_free_ship := true;
      END IF;
      UPDATE app.store_promo_codes SET used_count = used_count + 1 WHERE company_id = c AND id = v_promo.id;
    ELSE
      PERFORM app_private.invalid('promo_code');
    END IF;
  END IF;

  IF v_free_ship THEN v_fee := 0; END IF;
  v_total := greatest(0::numeric, round(v_subtotal - v_discount + v_fee, 3));

  UPDATE app.store_orders SET
    promo_code = nullif(v_promo_code, ''),
    subtotal = v_subtotal,
    discount_amount = v_discount,
    delivery_fee = v_fee,
    total = v_total
  WHERE company_id = c AND id = v_order_id;

  IF nullif(btrim(coalesce(p_payload ->> 'session_key', '')), '') IS NOT NULL THEN
    UPDATE app.store_abandoned_carts SET status = 'recovered', updated_at = now()
    WHERE company_id = c AND session_key = btrim(p_payload ->> 'session_key') AND status IN ('open', 'contacted');
  END IF;

  IF s.order_mode = 'auto_reserve' AND s.default_branch_id IS NOT NULL AND s.default_warehouse_id IS NOT NULL AND s.auto_reserve_actor_id IS NOT NULL THEN
    IF NOT v_all_safe_ok THEN
      v_auto_note := 'طلب تلقائي تحول للمراجعة لاحترام مخزون الأمان أو نقص الرصيد';
      UPDATE app.store_orders SET auto_reserve_note = v_auto_note, updated_at = now()
      WHERE company_id = c AND id = v_order_id;
    ELSE
      BEGIN
        PERFORM app_private.sign_storefront_context(c, s.auto_reserve_actor_id);
        PERFORM set_config('app.storefront_price_override', '1', true);
        v_res := app_private.do_orders_create(app_private.new_id(), jsonb_strip_nulls(jsonb_build_object(
          'branch', s.default_branch_id,
          'warehouse', s.default_warehouse_id,
          'name', v_name,
          'phone', v_phone,
          'phone2', v_phone2,
          'source', 'storefront',
          'fulfillment', v_fulfill,
          'city', v_city,
          'area', nullif(btrim(p_payload ->> 'area'), ''),
          'street', nullif(btrim(p_payload ->> 'street'), ''),
          'landmark', nullif(btrim(p_payload ->> 'landmark'), ''),
          'discount', v_discount,
          'fee', v_fee,
          'fee_payer', 'customer',
          'note', concat_ws(' | ', 'طلب متجر مباشر #' || v_order_no, nullif(btrim(p_payload ->> 'note'), '')),
          'lines', v_res_lines,
          'waitlist', false
        )), NULL);
        PERFORM set_config('app.storefront_price_override', '', true);
        v_res_id := (v_res ->> 'id')::uuid;
        v_status := 'converted';
        UPDATE app.store_orders SET status = v_status, reservation_id = v_res_id, updated_at = now()
        WHERE company_id = c AND id = v_order_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM set_config('app.storefront_price_override', '', true);
        v_auto_note := left('تعذر الحجز التلقائي وتم حفظ الطلب للمراجعة: ' || SQLERRM, 240);
        UPDATE app.store_orders SET auto_reserve_note = v_auto_note, updated_at = now()
        WHERE company_id = c AND id = v_order_id;
      END;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_order_id,
    'order_no', v_order_no,
    'status', v_status,
    'subtotal', v_subtotal,
    'discount_amount', v_discount,
    'delivery_fee', v_fee,
    'total', v_total,
    'reserved_directly', v_res_id IS NOT NULL
  );
END $$;

GRANT EXECUTE ON FUNCTION app.create_public_store_order(text, jsonb, text) TO qayd_app;

-- 6) تحديث do_catalog_update_product للحفاظ على السعر والتصنيف الحاليين عند عدم تمريرهما (F-08)
CREATE OR REPLACE FUNCTION app_private.do_catalog_update_product(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE v uuid := (p ->> 'product')::uuid;
BEGIN
  PERFORM app_private.guard_product(v, p_expected);
  UPDATE app.products x SET
    name = p ->> 'name',
    category_id = CASE WHEN p ? 'category' THEN (p ->> 'category')::uuid ELSE x.category_id END,
    price = CASE WHEN p ? 'price' THEN app_private.money_arg(p -> 'price', 'price') ELSE x.price END,
    status = p ->> 'status',
    brand_id = CASE WHEN p ? 'brand' THEN app_private.brand_arg(p ->> 'brand') ELSE x.brand_id END
  WHERE x.company_id = app.company_id() AND x.id = v;
  PERFORM app_private.record_company_event(app.company_id(), app.user_id(), 'product_updated', v);
  RETURN app_private.res('product', v, p_expected + 1);
END $$;
