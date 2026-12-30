-- الترحيل 0147: الدفعة 2 (P1 + P2) — تصحيح منطق الشحن، الحجز المباشر التلقائي، الكميات الكسرية، وصلاحية الاسترداد
-- يغلق F-03 (رفض المدن غير المفعّلة للشحن)، F-04 (تفعيل البديل الآمن الفعلي في auto_reserve)،
-- F-06 (منع الكميات الكسرية لأصناف القطعة)، وF-07 (ترقية صلاحية store.update_recovery إلى reservations.create).
SET LOCAL ROLE qayd_owner;

-- 1. F-07: ترقية صلاحية تحديث السلات المتروكة وقائمة الانتظار من القراءة فقط (reservations.view) إلى الكتابة (reservations.create)
CREATE OR REPLACE FUNCTION app_private.do_store_update_recovery(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_kind text := coalesce(p ->> 'kind', '');
  v_id uuid := (p ->> 'id')::uuid;
  v_st text := coalesce(p ->> 'status', '');
BEGIN
  PERFORM app_private.require_any('reservations.create');
  IF v_kind = 'cart' THEN
    IF v_st NOT IN ('open', 'contacted', 'recovered', 'dismissed') THEN PERFORM app_private.invalid('status'); END IF;
    UPDATE app.store_abandoned_carts SET status = v_st, updated_at = now() WHERE company_id = c AND id = v_id;
  ELSIF v_kind = 'waitlist' THEN
    IF v_st NOT IN ('waiting', 'notified', 'converted', 'dismissed') THEN PERFORM app_private.invalid('status'); END IF;
    UPDATE app.store_waitlist SET status = v_st, updated_at = now() WHERE company_id = c AND id = v_id;
  ELSE
    PERFORM app_private.invalid('kind');
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM app_private.record_company_event(c, app.user_id(), 'store_recovery_updated', v_id);
  RETURN app_private.res('store_recovery', v_id, 1) || jsonb_build_object('kind', v_kind, 'status', v_st);
END $$;

ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
UPDATE app.command_types
SET permission = 'reservations.create'
WHERE type = 'store.update_recovery';
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- 2. F-03 + F-04 + F-06: تحصين create_public_store_order (مع الإبقاء الكامل على حماية F-01 من الترحيل 0146)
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
  v_allow_frac boolean;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  SELECT * INTO s FROM app.store_settings WHERE company_id = c AND is_enabled = true;
  IF NOT FOUND THEN RAISE EXCEPTION 'store not found' USING ERRCODE = 'P0002'; END IF;

  -- F-01: حماية مزدوجة مستقلة (IP + Phone)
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

  -- F-03: رفض أي مدينة غير مفعّلة للشحن في store_shipping_rates (يمنع استغلال التوصيل المجاني لمدن غير مغطاة)
  IF v_fulfill = 'courier' THEN
    SELECT sr.fee INTO v_fee
    FROM app.store_shipping_rates sr
    WHERE sr.company_id = c AND sr.city_id = v_city AND sr.is_active = true;
    IF NOT FOUND THEN
      PERFORM app_private.invalid('city_id');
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

    SELECT p.id AS product_id, p.name AS product_name, p.base_unit AS base_unit, v.id AS variant_id,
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

    -- F-06: منع الكميات الكسرية لأصناف القطعة/العد (السماح بالكسور فقط لوحدات الوزن/الطول/الحجم المعرّفة)
    IF v_qty <> trunc(v_qty) THEN
      SELECT EXISTS (
        SELECT 1 FROM app.unit_names un
        WHERE un.company_id = c AND un.name = v_var.base_unit AND un.status = 'active'
          AND un.kind IN ('weight', 'length', 'volume')
      ) INTO v_allow_frac;
      IF NOT v_allow_frac THEN
        PERFORM app_private.invalid('qty');
      END IF;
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

  -- F-04: تمرير waitlist=false لتفعيل البديل الآمن الفعلي (pending_review + auto_reserve_note) عند نفاد المخزون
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
        'waitlist', false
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
