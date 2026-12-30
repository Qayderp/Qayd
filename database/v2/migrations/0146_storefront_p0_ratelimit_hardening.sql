-- الترحيل 0146: الدفعة 1 (P0) — تحصين حدود معدل الطلبات (Rate-Limiting) في المتجر العام
-- يغلق F-01 (تجاوز الحد بتدوير الهاتف) وF-02 (تغطية promo/validate وorders/track وcart وwaitlist + منع تكرار قائمة الانتظار).
SET LOCAL ROLE qayd_owner;

-- 1. منع تكرار طلبات قائمة الانتظار المفتوحة لنفس الزبون والصنف والتنويعة
CREATE UNIQUE INDEX store_waitlist_dedup_waiting_idx
  ON app.store_waitlist (
    company_id,
    product_id,
    coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    customer_phone
  )
  WHERE status = 'waiting';

-- 2. F-01: فصل دلو IP عن دلو رقم الهاتف في create_public_store_order (آمن لـ CGNAT ويمنع تدوير الأرقام)
CREATE OR REPLACE FUNCTION app.create_public_store_order(p_slug text, p_payload jsonb, p_ip_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  s app.store_settings;
  v_name text := btrim(coalesce(p_payload ->> 'customer_name', ''));
  v_phone text := app_private.norm_phone(coalesce(p_payload ->> 'customer_phone', ''));
  v_phone2 text := CASE WHEN nullif(btrim(coalesce(p_payload ->> 'customer_phone2', '')), '') IS NOT NULL THEN app_private.norm_phone(p_payload ->> 'customer_phone2') END;
  v_fulfill text := coalesce(nullif(btrim(p_payload ->> 'fulfillment'), ''), 'courier');
  v_city smallint := CASE WHEN p_payload ? 'city_id' AND nullif(p_payload ->> 'city_id', '') IS NOT NULL THEN (p_payload ->> 'city_id')::smallint END;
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
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  SELECT * INTO s FROM app.store_settings WHERE company_id = c AND is_enabled = true;
  IF NOT FOUND THEN RAISE EXCEPTION 'store not found' USING ERRCODE = 'P0002'; END IF;

  -- حماية مزدوجة مستقلة: (أ) سقف على مستوى IP لمنع تدوير الهواتف (20/10د) + (ب) سقف على مستوى رقم الهاتف (10/10د)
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

  -- سعر الشحن للمدينة
  IF v_fulfill = 'courier' THEN
    SELECT sr.fee INTO v_fee FROM app.store_shipping_rates sr WHERE sr.company_id = c AND sr.city_id = v_city AND sr.is_active = true;
    IF NOT FOUND THEN
      IF NOT EXISTS (SELECT 1 FROM app.cities ci WHERE ci.id = v_city) THEN PERFORM app_private.invalid('city_id'); END IF;
      v_fee := 0;
    END IF;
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

    SELECT p.id AS product_id, p.name AS product_name, v.id AS variant_id,
           coalesce(v.label, p.base_unit) AS variant_label,
           coalesce(v.price, p.price, 0) AS unit_price
    INTO v_var
    FROM app.product_variants v
    JOIN app.products p ON p.company_id = v.company_id AND p.id = v.product_id
    JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
    WHERE v.company_id = c AND v.id = (v_item ->> 'variant_id')::uuid
      AND v.status = 'active' AND p.status = 'active' AND sp.show_in_storefront = true;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'product unavailable' USING ERRCODE = 'P0002', DETAIL = 'VARIANT_UNAVAILABLE';
    END IF;

    v_unit_price := v_var.unit_price;
    v_line_total := round(v_qty * v_unit_price, 3);
    v_subtotal := v_subtotal + v_line_total;

    INSERT INTO app.store_order_lines (
      company_id, order_id, line_no, product_id, variant_id, product_name, variant_label, qty, unit_price, line_total
    ) VALUES (
      c, v_order_id, v_line_no, v_var.product_id, v_var.variant_id, v_var.product_name, v_var.variant_label, v_qty, v_unit_price, v_line_total
    );

    v_res_lines := v_res_lines || jsonb_build_object('variant', v_var.variant_id, 'qty', v_qty);
  END LOOP;

  IF s.free_shipping_threshold IS NOT NULL AND v_subtotal >= s.free_shipping_threshold THEN
    v_free_ship := true;
  END IF;

  IF v_promo_code <> '' THEN
    SELECT * INTO v_promo FROM app.store_promo_codes x
    WHERE x.company_id = c AND x.code = v_promo_code AND x.is_active = true
    FOR UPDATE;
    IF FOUND AND (v_promo.expires_at IS NULL OR v_promo.expires_at > now())
       AND (v_promo.max_uses IS NULL OR v_promo.used_count < v_promo.max_uses)
       AND v_subtotal >= v_promo.min_order_amount THEN
      IF v_promo.discount_type = 'percent' THEN
        v_discount := round(v_subtotal * (v_promo.discount_value / 100.0), 3);
      ELSIF v_promo.discount_type = 'fixed' THEN
        v_discount := least(v_subtotal, v_promo.discount_value);
      ELSIF v_promo.discount_type = 'free_shipping' THEN
        v_free_ship := true;
      END IF;
      UPDATE app.store_promo_codes SET used_count = used_count + 1, updated_at = now()
      WHERE company_id = c AND id = v_promo.id;
    ELSE
      v_promo_code := '';
    END IF;
  END IF;

  IF v_free_ship THEN v_fee := 0; END IF;
  v_total := greatest(0::numeric, v_subtotal - v_discount + v_fee);

  UPDATE app.store_orders
  SET promo_code = nullif(v_promo_code, ''), subtotal = v_subtotal, discount_amount = v_discount, delivery_fee = v_fee, total = v_total
  WHERE company_id = c AND id = v_order_id;

  IF nullif(btrim(coalesce(p_payload ->> 'session_key', '')), '') IS NOT NULL THEN
    UPDATE app.store_abandoned_carts SET status = 'recovered', updated_at = now()
    WHERE company_id = c AND session_key = btrim(p_payload ->> 'session_key') AND status IN ('open', 'contacted');
  END IF;

  IF s.order_mode = 'auto_reserve' AND s.default_branch_id IS NOT NULL AND s.default_warehouse_id IS NOT NULL AND s.auto_reserve_actor_id IS NOT NULL THEN
    BEGIN
      PERFORM app_private.sign_storefront_context(c, s.auto_reserve_actor_id);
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
        'waitlist', true
      )), NULL);
      v_res_id := (v_res ->> 'id')::uuid;
      v_status := 'converted';
      UPDATE app.store_orders SET status = v_status, reservation_id = v_res_id, updated_at = now()
      WHERE company_id = c AND id = v_order_id;
    EXCEPTION WHEN OTHERS THEN
      v_auto_note := left('تعذر الحجز التلقائي وتم حفظ الطلب للمراجعة: ' || SQLERRM, 240);
      UPDATE app.store_orders SET auto_reserve_note = v_auto_note, updated_at = now()
      WHERE company_id = c AND id = v_order_id;
    END;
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
    'reserved_directly', (v_res_id IS NOT NULL)
  );
END $$;

-- 3. F-02: حماية /promo/validate بـ Rate-Limit (20 محاولة / 5 دقائق لكل IP)
DROP FUNCTION app.validate_public_promo(text, text, numeric);
CREATE FUNCTION app.validate_public_promo(p_slug text, p_code text, p_subtotal numeric, p_ip_hash text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  pr app.store_promo_codes;
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_sub numeric := greatest(0::numeric, coalesce(p_subtotal, 0));
  v_disc numeric := 0;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  IF NOT app_private.store_rate_hit(c, 'promo:ip:' || coalesce(nullif(p_ip_hash, ''), 'anon'), 20, 300) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT_PROMO';
  END IF;

  SELECT * INTO pr FROM app.store_promo_codes x
  WHERE x.company_id = c AND x.code = v_code AND x.is_active = true;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'كود الخصم غير موجود أو غير مفعّل');
  END IF;
  IF pr.expires_at IS NOT NULL AND pr.expires_at <= now() THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'انتهت صلاحية كود الخصم');
  END IF;
  IF pr.max_uses IS NOT NULL AND pr.used_count >= pr.max_uses THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'وصل كود الخصم للحد الأقصى للاستخدام');
  END IF;
  IF v_sub < pr.min_order_amount THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'الحد الأدنى للطلب لهذا الكود هو ' || pr.min_order_amount::text);
  END IF;

  IF pr.discount_type = 'percent' THEN
    v_disc := round(v_sub * (pr.discount_value / 100.0), 3);
  ELSIF pr.discount_type = 'fixed' THEN
    v_disc := least(v_sub, pr.discount_value);
  END IF;

  RETURN jsonb_build_object(
    'valid', true,
    'code', pr.code,
    'discount_type', pr.discount_type,
    'discount_value', pr.discount_value,
    'discount_amount', v_disc,
    'free_shipping', (pr.discount_type = 'free_shipping')
  );
END $$;
GRANT EXECUTE ON FUNCTION app.validate_public_promo(text, text, numeric, text) TO qayd_app;

-- 4. F-02: حماية /orders/track بـ Rate-Limit مزدوج (15 محاولة / 5 دقائق لكل IP + 10 محاولات لكل رقم طلب)
DROP FUNCTION app.track_public_store_order(text, text, text);
CREATE FUNCTION app.track_public_store_order(p_slug text, p_order_no text, p_phone text, p_ip_hash text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  v_no text := upper(btrim(coalesce(p_order_no, '')));
  v_phone text := app_private.norm_phone(coalesce(p_phone, ''));
  o record;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  IF NOT app_private.store_rate_hit(c, 'track:ip:' || coalesce(nullif(p_ip_hash, ''), 'anon'), 15, 300) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT_TRACK';
  END IF;
  IF v_no <> '' AND NOT app_private.store_rate_hit(c, 'track:no:' || left(v_no, 32), 10, 300) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT_TRACK_ORDER';
  END IF;

  IF v_no = '' OR v_phone IS NULL THEN
    RETURN jsonb_build_object('found', false);
  END IF;
  SELECT o1.*, ci.name AS city_name, r.hold_status AS reservation_status, r.stage AS reservation_stage
  INTO o
  FROM app.store_orders o1
  LEFT JOIN app.cities ci ON ci.id = o1.city_id
  LEFT JOIN app.reservations r ON r.company_id = o1.company_id AND r.id = o1.reservation_id
  WHERE o1.company_id = c AND o1.order_no = v_no AND o1.customer_phone = v_phone;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  RETURN jsonb_build_object(
    'found', true,
    'order_no', o.order_no,
    'status', o.status,
    'reservation_status', o.reservation_status,
    'reservation_stage', o.reservation_stage,
    'customer_name', o.customer_name,
    'city_name', o.city_name,
    'fulfillment', o.fulfillment,
    'subtotal', o.subtotal,
    'discount_amount', o.discount_amount,
    'delivery_fee', o.delivery_fee,
    'total', o.total,
    'created_at', o.created_at,
    'lines', coalesce((
      SELECT jsonb_agg(jsonb_build_object('product_name', l.product_name, 'variant_label', l.variant_label, 'qty', l.qty, 'unit_price', l.unit_price, 'line_total', l.line_total) ORDER BY l.line_no)
      FROM app.store_order_lines l WHERE l.company_id = c AND l.order_id = o.id
    ), '[]'::jsonb)
  );
END $$;
GRANT EXECUTE ON FUNCTION app.track_public_store_order(text, text, text, text) TO qayd_app;

-- 5. F-02: حماية /cart بـ Rate-Limit (20 طلباً / 5 دقائق لكل IP)
DROP FUNCTION app.capture_public_abandoned_cart(text, jsonb);
CREATE FUNCTION app.capture_public_abandoned_cart(p_slug text, p_payload jsonb, p_ip_hash text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  v_key text := btrim(coalesce(p_payload ->> 'session_key', ''));
  v_phone text := CASE WHEN nullif(btrim(coalesce(p_payload ->> 'customer_phone', '')), '') IS NOT NULL THEN app_private.norm_phone(p_payload ->> 'customer_phone') END;
  v_city smallint := CASE WHEN p_payload ? 'city_id' AND nullif(p_payload ->> 'city_id', '') IS NOT NULL THEN (p_payload ->> 'city_id')::smallint END;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  IF NOT app_private.store_rate_hit(c, 'cart:ip:' || coalesce(nullif(p_ip_hash, ''), 'anon'), 20, 300) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT_CART';
  END IF;
  IF char_length(v_key) < 4 OR char_length(v_key) > 80 THEN PERFORM app_private.invalid('session_key'); END IF;
  INSERT INTO app.store_abandoned_carts (company_id, id, session_key, customer_name, customer_phone, city_id, items, subtotal, status, updated_at)
  VALUES (
    c, app_private.new_id(), v_key,
    nullif(btrim(p_payload ->> 'customer_name'), ''),
    v_phone, v_city,
    coalesce(p_payload -> 'items', '[]'::jsonb),
    greatest(0::numeric, coalesce((p_payload ->> 'subtotal')::numeric, 0)),
    'open', now()
  )
  ON CONFLICT (company_id, session_key) DO UPDATE SET
    customer_name = coalesce(EXCLUDED.customer_name, app.store_abandoned_carts.customer_name),
    customer_phone = coalesce(EXCLUDED.customer_phone, app.store_abandoned_carts.customer_phone),
    city_id = coalesce(EXCLUDED.city_id, app.store_abandoned_carts.city_id),
    items = EXCLUDED.items,
    subtotal = EXCLUDED.subtotal,
    updated_at = now()
  WHERE app.store_abandoned_carts.status IN ('open', 'contacted');
  RETURN jsonb_build_object('ok', true);
END $$;
GRANT EXECUTE ON FUNCTION app.capture_public_abandoned_cart(text, jsonb, text) TO qayd_app;

-- 6. F-02: حماية /waitlist بـ Rate-Limit (10 طلبات / 10 دقائق لكل IP) + منع التكرار والتحقق من التنويعة
DROP FUNCTION app.join_public_waitlist(text, jsonb);
CREATE FUNCTION app.join_public_waitlist(p_slug text, p_payload jsonb, p_ip_hash text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  v_prod uuid := (p_payload ->> 'product_id')::uuid;
  v_var uuid := nullif(p_payload ->> 'variant_id', '')::uuid;
  v_phone text := app_private.norm_phone(coalesce(p_payload ->> 'customer_phone', ''));
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  IF NOT app_private.store_rate_hit(c, 'wait:ip:' || coalesce(nullif(p_ip_hash, ''), 'anon'), 10, 600) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT_WAITLIST';
  END IF;
  IF v_phone IS NULL THEN PERFORM app_private.invalid('customer_phone'); END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app.products p
    JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
    WHERE p.company_id = c AND p.id = v_prod AND p.status = 'active' AND sp.show_in_storefront = true
  ) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_var IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM app.product_variants v
    WHERE v.company_id = c AND v.id = v_var AND v.product_id = v_prod AND v.status = 'active'
  ) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO app.store_waitlist (company_id, id, product_id, variant_id, customer_name, customer_phone, status)
  VALUES (c, app_private.new_id(), v_prod, v_var, nullif(btrim(p_payload ->> 'customer_name'), ''), v_phone, 'waiting')
  ON CONFLICT (company_id, product_id, coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid), customer_phone)
  WHERE status = 'waiting'
  DO UPDATE SET
    customer_name = coalesce(EXCLUDED.customer_name, app.store_waitlist.customer_name),
    updated_at = now();

  RETURN jsonb_build_object('ok', true);
END $$;
GRANT EXECUTE ON FUNCTION app.join_public_waitlist(text, jsonb, text) TO qayd_app;
