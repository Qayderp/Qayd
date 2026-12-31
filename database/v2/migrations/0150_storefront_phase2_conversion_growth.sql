-- الترحيل 0150: المرحلة الثانية (التحويل والنمو) — عروض الكميات المجمّعة + تقييمات الزبائن الموثقة
-- 1) app.store_product_tiers (تسعير الكميات/الجملة لكل صنف مع تطبيق إلزامي في الخادم)
-- 2) app.store_product_reviews (تقييمات الزبائن 1..5 مع توثيق الشراء تلقائياً واعتماد إداري)
-- 3) تحديث get_public_storefront_bundle + create_public_store_order + read_store_settings
SET LOCAL ROLE qayd_owner;

-- 1. جدول شرائح أسعار الكميات للمتجر (Quantity / Bundle Tiers)
CREATE TABLE app.store_product_tiers (
  company_id uuid NOT NULL REFERENCES app.companies(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT app_private.new_id(),
  product_id uuid NOT NULL,
  min_qty numeric(12,3) NOT NULL CHECK (min_qty >= 2),
  unit_price numeric(12,3) NOT NULL CHECK (unit_price >= 0),
  label text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, product_id, min_qty),
  FOREIGN KEY (company_id, product_id) REFERENCES app.products(company_id, id) ON DELETE CASCADE
);

CREATE INDEX store_product_tiers_prod_idx
  ON app.store_product_tiers (company_id, product_id, min_qty)
  WHERE is_active = true;

ALTER TABLE app.store_product_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.store_product_tiers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.store_product_tiers
  USING (company_id = app.company_id())
  WITH CHECK (company_id = app.company_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON app.store_product_tiers TO qayd_app;

-- 2. جدول تقييمات الزبائن للمنتجات (Verified Customer Reviews)
CREATE TABLE app.store_product_reviews (
  company_id uuid NOT NULL REFERENCES app.companies(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT app_private.new_id(),
  product_id uuid NOT NULL,
  order_id uuid,
  customer_name text NOT NULL CHECK (char_length(customer_name) BETWEEN 2 AND 80),
  customer_phone text,
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment text,
  verified_purchase boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'hidden')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES app.products(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, order_id) REFERENCES app.store_orders(company_id, id) ON DELETE SET NULL
);

CREATE INDEX store_product_reviews_prod_idx
  ON app.store_product_reviews (company_id, product_id, status, created_at DESC);

CREATE INDEX store_product_reviews_status_idx
  ON app.store_product_reviews (company_id, status, created_at DESC);

ALTER TABLE app.store_product_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.store_product_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.store_product_reviews
  USING (company_id = app.company_id())
  WITH CHECK (company_id = app.company_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON app.store_product_reviews TO qayd_app;

-- 3. دالة مساعدة لحساب سعر الوحدة الفعلي حسب شرائح الكميات (تُطبق حصرياً في الخادم)
CREATE OR REPLACE FUNCTION app_private.store_tier_unit_price(
  p_co uuid, p_product uuid, p_qty numeric, p_base_price numeric
) RETURNS numeric
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_tier_price numeric;
BEGIN
  SELECT t.unit_price INTO v_tier_price
  FROM app.store_product_tiers t
  WHERE t.company_id = p_co
    AND t.product_id = p_product
    AND t.is_active = true
    AND t.min_qty <= p_qty
  ORDER BY t.min_qty DESC
  LIMIT 1;
  IF FOUND AND v_tier_price < p_base_price THEN
    RETURN v_tier_price;
  END IF;
  RETURN p_base_price;
END $$;

-- 4. قراءة شرائح الكميات لصنف محدد (لوحة الإدارة)
CREATE OR REPLACE FUNCTION app.list_store_product_tiers(p_product uuid)
RETURNS TABLE (
  id uuid, min_qty numeric, unit_price numeric, label text, is_active boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
BEGIN
  PERFORM app_private.require_any('catalog.view');
  RETURN QUERY
  SELECT t.id, t.min_qty, t.unit_price, coalesce(t.label, ''), t.is_active
  FROM app.store_product_tiers t
  WHERE t.company_id = c AND t.product_id = p_product
  ORDER BY t.min_qty ASC;
END $$;

GRANT EXECUTE ON FUNCTION app.list_store_product_tiers(uuid) TO qayd_app;

-- 5. أمر حفظ شرائح الكميات لصنف (store.set_product_tiers)
CREATE OR REPLACE FUNCTION app_private.do_store_set_product_tiers(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_prod uuid := (p ->> 'product')::uuid;
  v_tiers jsonb := coalesce(p -> 'tiers', '[]'::jsonb);
  v_item jsonb;
  v_min numeric;
  v_price numeric;
  v_lbl text;
  v_count int := 0;
BEGIN
  PERFORM app_private.require('catalog.manage');
  IF NOT EXISTS (SELECT 1 FROM app.products pr WHERE pr.company_id = c AND pr.id = v_prod AND pr.status = 'active') THEN
    PERFORM app_private.invalid('product');
  END IF;
  IF jsonb_typeof(v_tiers) IS DISTINCT FROM 'array' OR jsonb_array_length(v_tiers) > 10 THEN
    PERFORM app_private.invalid('tiers');
  END IF;

  DELETE FROM app.store_product_tiers WHERE company_id = c AND product_id = v_prod;

  FOR v_item IN SELECT jsonb_array_elements(v_tiers) LOOP
    v_min := round(coalesce((v_item ->> 'min_qty')::numeric, 0), 3);
    v_price := round(coalesce((v_item ->> 'unit_price')::numeric, -1), 3);
    v_lbl := nullif(btrim(coalesce(v_item ->> 'label', '')), '');
    IF v_min < 2 OR v_min > 999 THEN PERFORM app_private.invalid('min_qty'); END IF;
    IF v_price < 0 THEN PERFORM app_private.invalid('unit_price'); END IF;

    INSERT INTO app.store_product_tiers (company_id, product_id, min_qty, unit_price, label, is_active)
    VALUES (c, v_prod, v_min, v_price, left(v_lbl, 80), true)
    ON CONFLICT (company_id, product_id, min_qty) DO UPDATE SET
      unit_price = EXCLUDED.unit_price,
      label = EXCLUDED.label,
      is_active = true;
    v_count := v_count + 1;
  END LOOP;

  PERFORM app_private.record_company_event(c, app.user_id(), 'store_product_tiers_updated', v_prod);
  RETURN app_private.res('store_product_tiers', v_prod, 1) || jsonb_build_object('product', v_prod, 'tiers_count', v_count);
END $$;

-- 6. قراءة قائمة التقييمات للوحة الإدارة (app.list_store_reviews)
CREATE OR REPLACE FUNCTION app.list_store_reviews(p_status text, p_after uuid)
RETURNS TABLE (
  id uuid, product_id uuid, product_name text, customer_name text, customer_phone text,
  rating smallint, comment text, verified_purchase boolean, status text, created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
BEGIN
  IF NOT (app_private.can('reservations.view') OR app_private.can('catalog.view')) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT
    r.id, r.product_id, p.name, r.customer_name, coalesce(r.customer_phone, ''),
    r.rating, coalesce(r.comment, ''), r.verified_purchase, r.status, r.created_at
  FROM app.store_product_reviews r
  JOIN app.products p ON p.company_id = r.company_id AND p.id = r.product_id
  WHERE r.company_id = c
    AND (p_status IS NULL OR r.status = p_status)
    AND (p_after IS NULL OR r.id < p_after)
  ORDER BY (CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END), r.created_at DESC, r.id DESC
  LIMIT 101;
END $$;

GRANT EXECUTE ON FUNCTION app.list_store_reviews(text, uuid) TO qayd_app;

-- 7. أمر اعتماد أو إخفاء أو حذف تقييم (store.moderate_review)
CREATE OR REPLACE FUNCTION app_private.do_store_moderate_review(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'review')::uuid;
  v_st text := coalesce(p ->> 'status', '');
BEGIN
  PERFORM app_private.require_any('reservations.create');
  IF v_st NOT IN ('approved', 'hidden', 'delete') THEN PERFORM app_private.invalid('status'); END IF;

  IF v_st = 'delete' THEN
    DELETE FROM app.store_product_reviews WHERE company_id = c AND id = v_id;
  ELSE
    UPDATE app.store_product_reviews
    SET status = v_st, updated_at = now()
    WHERE company_id = c AND id = v_id;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;

  PERFORM app_private.record_company_event(c, app.user_id(), 'store_review_moderated', v_id);
  RETURN app_private.res('store_review', v_id, 1) || jsonb_build_object('status', v_st);
END $$;

-- تسجيل الأمرين الجديدين في command_types
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (type, version, scope, handler, permission, scope_source, risk, requires_reason, needs_version, locks_company, max_lines, payload_keys, audited, audit_kind, audit_key, audit_fields, operator_ok) VALUES
  ('store.set_product_tiers', 1, 'company', 'do_store_set_product_tiers', 'catalog.manage', 'company', 'normal', false, false, false, 10, '{product,tiers}', true, NULL, NULL, '{}', false),
  ('store.moderate_review', 1, 'company', 'do_store_moderate_review', 'reservations.create', 'company', 'normal', false, false, false, 1, '{review,status}', true, NULL, NULL, '{}', false)
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- 8. دالة عامة لإرسال تقييم زبون من واجهة المتجر (مع توثيق الشراء تلقائياً إن طابق رقم الطلب والهاتف)
CREATE OR REPLACE FUNCTION app.submit_public_store_review(p_slug text, p_payload jsonb, p_ip_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  s app.store_settings;
  v_prod uuid;
  v_name text := btrim(coalesce(p_payload ->> 'customer_name', ''));
  v_phone text := CASE WHEN nullif(btrim(coalesce(p_payload ->> 'customer_phone', '')), '') IS NOT NULL
                       THEN app_private.norm_phone(p_payload ->> 'customer_phone') END;
  v_order_no text := upper(btrim(coalesce(p_payload ->> 'order_no', '')));
  v_rating smallint := coalesce((p_payload ->> 'rating')::smallint, 0);
  v_comment text := left(nullif(btrim(coalesce(p_payload ->> 'comment', '')), ''), 500);
  v_order_id uuid;
  v_verified boolean := false;
  v_rev_id uuid := app_private.new_id();
  v_ip text := coalesce(nullif(p_ip_hash, ''), 'anon');
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  SELECT * INTO s FROM app.store_settings WHERE company_id = c AND is_enabled = true;
  IF NOT FOUND THEN RAISE EXCEPTION 'store not found' USING ERRCODE = 'P0002'; END IF;

  IF NOT app_private.store_rate_hit(c, 'rev:ip:' || v_ip, 10, 600) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT_IP';
  END IF;

  BEGIN
    v_prod := (p_payload ->> 'product_id')::uuid;
  EXCEPTION WHEN OTHERS THEN
    PERFORM app_private.invalid('product_id');
  END;

  IF NOT EXISTS (
    SELECT 1 FROM app.products p
    JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
    WHERE p.company_id = c AND p.id = v_prod AND p.status = 'active' AND sp.show_in_storefront = true
  ) THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'P0002';
  END IF;

  IF char_length(v_name) < 2 OR char_length(v_name) > 80 THEN PERFORM app_private.invalid('customer_name'); END IF;
  IF v_rating < 1 OR v_rating > 5 THEN PERFORM app_private.invalid('rating'); END IF;

  IF v_order_no <> '' AND v_phone IS NOT NULL THEN
    SELECT o.id INTO v_order_id
    FROM app.store_orders o
    WHERE o.company_id = c
      AND o.order_no = v_order_no
      AND o.customer_phone = v_phone
      AND o.status <> 'cancelled'
      AND EXISTS (
        SELECT 1 FROM app.store_order_lines l
        WHERE l.company_id = c AND l.order_id = o.id AND l.product_id = v_prod
      )
    LIMIT 1;
    IF FOUND THEN
      v_verified := true;
    END IF;
  END IF;

  INSERT INTO app.store_product_reviews (
    company_id, id, product_id, order_id, customer_name, customer_phone,
    rating, comment, verified_purchase, status
  ) VALUES (
    c, v_rev_id, v_prod, v_order_id, v_name, v_phone,
    v_rating, v_comment, v_verified, 'pending'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_rev_id,
    'verified_purchase', v_verified,
    'status', 'pending'
  );
END $$;

GRANT EXECUTE ON FUNCTION app.submit_public_store_review(text, jsonb, text) TO qayd_app;

-- 9. تحديث read_store_settings بإضافة pending_reviews إلى الإحصائيات
CREATE OR REPLACE FUNCTION app.read_store_settings() RETURNS TABLE (configured boolean, settings jsonb, stats jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  s app.store_settings;
  v_co_name text;
  v_stats jsonb;
  v_wh uuid;
BEGIN
  IF NOT (app_private.can('company.manage') OR app_private.can('catalog.view') OR app_private.can('reservations.view')) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT name INTO v_co_name FROM app.companies WHERE id = c;
  SELECT * INTO s FROM app.store_settings WHERE company_id = c;
  v_wh := s.default_warehouse_id;

  SELECT jsonb_build_object(
    'published_products', (SELECT count(*)::int FROM app.store_product_settings sp JOIN app.products p ON p.company_id = sp.company_id AND p.id = sp.product_id WHERE sp.company_id = c AND sp.show_in_storefront = true AND p.status = 'active'),
    'pending_orders', (SELECT count(*)::int FROM app.store_orders o WHERE o.company_id = c AND o.status = 'pending_review'),
    'converted_orders', (SELECT count(*)::int FROM app.store_orders o WHERE o.company_id = c AND o.status = 'converted'),
    'total_orders', (SELECT count(*)::int FROM app.store_orders o WHERE o.company_id = c),
    'active_promos', (SELECT count(*)::int FROM app.store_promo_codes pr WHERE pr.company_id = c AND pr.is_active = true AND (pr.expires_at IS NULL OR pr.expires_at > now())),
    'open_carts', (SELECT count(*)::int FROM app.store_abandoned_carts ac WHERE ac.company_id = c AND ac.status = 'open'),
    'waiting_list', (SELECT count(*)::int FROM app.store_waitlist wl WHERE wl.company_id = c AND wl.status = 'waiting'),
    'pending_reviews', (SELECT count(*)::int FROM app.store_product_reviews rv WHERE rv.company_id = c AND rv.status = 'pending'),
    'restocked_waitlist', (
      SELECT count(*)::int FROM app.store_waitlist wl
      WHERE wl.company_id = c AND wl.status = 'waiting'
        AND (
          CASE
            WHEN wl.variant_id IS NOT NULL THEN app_private.store_available_qty(c, wl.variant_id, v_wh) > 0
            ELSE EXISTS (
              SELECT 1 FROM app.product_variants v
              WHERE v.company_id = c AND v.product_id = wl.product_id AND v.status = 'active'
                AND app_private.store_available_qty(c, v.id, v_wh) > 0
            )
          END
        )
    )
  ) INTO v_stats;

  RETURN QUERY SELECT (s.company_id IS NOT NULL), jsonb_build_object(
    'slug', coalesce(s.slug, ''),
    'is_enabled', coalesce(s.is_enabled, false),
    'store_name', coalesce(s.store_name, v_co_name, 'متجر قيد'),
    'tagline', coalesce(s.tagline, ''),
    'whatsapp_phone', coalesce(s.whatsapp_phone, ''),
    'instagram_url', coalesce(s.instagram_url, ''),
    'facebook_url', coalesce(s.facebook_url, ''),
    'tiktok_url', coalesce(s.tiktok_url, ''),
    'currency_label', coalesce(s.currency_label, 'د.ل'),
    'default_branch_id', s.default_branch_id,
    'default_warehouse_id', s.default_warehouse_id,
    'order_mode', coalesce(s.order_mode, 'review'),
    'free_shipping_threshold', s.free_shipping_threshold,
    'meta_pixel_id', coalesce(s.meta_pixel_id, ''),
    'out_of_stock_policy', coalesce(s.out_of_stock_policy, 'push_bottom'),
    'theme_config', coalesce(s.theme_config, '{}'::jsonb)
  ), v_stats;
END $$;

-- 10. تحديث حزمة المتجر العام لتضمين شرائح الكميات والتقييمات المعتمدة لكل صنف
CREATE OR REPLACE FUNCTION app.get_public_storefront_bundle(p_slug text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  s app.store_settings;
  v_wh uuid;
  v_oos text;
  v_products jsonb;
  v_categories jsonb;
  v_brands jsonb;
  v_cities jsonb;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  SELECT * INTO s FROM app.store_settings WHERE company_id = c AND is_enabled = true;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'store not found' USING ERRCODE = 'P0002';
  END IF;
  v_wh := s.default_warehouse_id;
  v_oos := coalesce(s.out_of_stock_policy, 'push_bottom');

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'city_id', ci.id, 'name', ci.name, 'region', ci.region, 'fee', sr.fee, 'eta', coalesce(sr.eta_text, '')
  ) ORDER BY ci.id), '[]'::jsonb)
  INTO v_cities
  FROM app.store_shipping_rates sr
  JOIN app.cities ci ON ci.id = sr.city_id
  WHERE sr.company_id = c AND sr.is_active = true;

  WITH RECURSIVE pub_products AS (
    SELECT
      p.id, p.code, p.name, p.base_unit, p.category_id, p.brand_id,
      coalesce(p.price, 0) AS price, p.image_url,
      sp.compare_at_price, sp.badge, sp.is_featured, sp.sort_order,
      coalesce(sp.store_description, '') AS store_description,
      cat.name AS category_name,
      br.name AS brand_name
    FROM app.store_product_settings sp
    JOIN app.products p ON p.company_id = sp.company_id AND p.id = sp.product_id
    LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
    LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
    WHERE sp.company_id = c AND sp.show_in_storefront = true AND p.status = 'active' AND p.kind <> 'service'
  ),
  pub_variants AS (
    SELECT v.id, v.product_id, v.sku, v.label, v.price, pp.base_unit, pp.price AS prod_price,
           coalesce(svs.safety_stock, 0::numeric) AS safety_stock
    FROM app.product_variants v
    JOIN pub_products pp ON pp.id = v.product_id
    LEFT JOIN app.store_variant_settings svs ON svs.company_id = v.company_id AND svs.variant_id = v.id
    WHERE v.company_id = c AND v.status = 'active' AND coalesce(svs.show_in_storefront, true) = true
  ),
  bal AS (
    SELECT sb.variant_id, sum(sb.on_hand) AS on_hand
    FROM app.stock_balances sb
    JOIN pub_variants pv ON pv.id = sb.variant_id
    WHERE sb.company_id = c AND (v_wh IS NULL OR sb.warehouse_id = v_wh)
    GROUP BY sb.variant_id
  ),
  clm AS (
    SELECT sc.variant_id, sum(sc.open) AS open_qty
    FROM app.stock_claims sc
    JOIN pub_variants pv ON pv.id = sc.variant_id
    WHERE sc.company_id = c AND (v_wh IS NULL OR sc.warehouse_id = v_wh)
      AND sc.open > 0 AND (sc.expires_at IS NULL OR sc.expires_at > now())
    GROUP BY sc.variant_id
  ),
  var_attrs AS (
    SELECT
      vv.variant_id,
      jsonb_agg(jsonb_build_object('name', ad.name, 'value', av.value) ORDER BY ad.name) AS attributes
    FROM app.variant_values vv
    JOIN pub_variants pv ON pv.id = vv.variant_id
    JOIN app.attribute_values av ON av.company_id = vv.company_id AND av.id = vv.value_id
    JOIN app.attribute_definitions ad ON ad.company_id = av.company_id AND ad.id = av.definition_id
    WHERE vv.company_id = c
    GROUP BY vv.variant_id
  ),
  prod_variants AS (
    SELECT
      pv.product_id,
      sum(greatest(0::numeric, coalesce(b.on_hand, 0) - coalesce(cl.open_qty, 0) - pv.safety_stock)) AS total_avail,
      count(*)::int AS var_count,
      jsonb_agg(jsonb_build_object(
        'id', pv.id,
        'sku', pv.sku,
        'label', coalesce(pv.label, pv.base_unit),
        'price', coalesce(pv.price, pv.prod_price, 0),
        'available_qty', greatest(0::numeric, coalesce(b.on_hand, 0) - coalesce(cl.open_qty, 0) - pv.safety_stock),
        'attributes', coalesce(va.attributes, '[]'::jsonb)
      ) ORDER BY pv.id) AS variants
    FROM pub_variants pv
    LEFT JOIN bal b ON b.variant_id = pv.id
    LEFT JOIN clm cl ON cl.variant_id = pv.id
    LEFT JOIN var_attrs va ON va.variant_id = pv.id
    GROUP BY pv.product_id
  ),
  prod_tiers AS (
    SELECT
      t.product_id,
      jsonb_agg(jsonb_build_object(
        'min_qty', t.min_qty,
        'unit_price', t.unit_price,
        'label', coalesce(t.label, '')
      ) ORDER BY t.min_qty ASC) AS price_tiers
    FROM app.store_product_tiers t
    JOIN pub_products pp ON pp.id = t.product_id
    WHERE t.company_id = c AND t.is_active = true
    GROUP BY t.product_id
  ),
  prod_reviews AS (
    SELECT
      sub.product_id,
      round(avg(sub.rating)::numeric, 1) AS rating_avg,
      count(*)::int AS rating_count,
      coalesce(jsonb_agg(jsonb_build_object(
        'customer_name', sub.customer_name,
        'rating', sub.rating,
        'comment', coalesce(sub.comment, ''),
        'verified_purchase', sub.verified_purchase,
        'created_at', sub.created_at
      ) ORDER BY sub.created_at DESC) FILTER (WHERE sub.rn <= 10), '[]'::jsonb) AS reviews
    FROM (
      SELECT r.product_id, r.customer_name, r.rating, r.comment, r.verified_purchase, r.created_at,
             row_number() OVER (PARTITION BY r.product_id ORDER BY r.created_at DESC) AS rn
      FROM app.store_product_reviews r
      JOIN pub_products pp ON pp.id = r.product_id
      WHERE r.company_id = c AND r.status = 'approved'
    ) sub
    GROUP BY sub.product_id
  ),
  visible_products AS (
    SELECT pp.*, coalesce(pvs.total_avail, 0) AS total_avail, coalesce(pvs.variants, '[]'::jsonb) AS variants,
           coalesce(pt.price_tiers, '[]'::jsonb) AS price_tiers,
           pr.rating_avg, coalesce(pr.rating_count, 0) AS rating_count,
           coalesce(pr.reviews, '[]'::jsonb) AS reviews
    FROM pub_products pp
    JOIN prod_variants pvs ON pvs.product_id = pp.id AND pvs.var_count > 0
    LEFT JOIN prod_tiers pt ON pt.product_id = pp.id
    LEFT JOIN prod_reviews pr ON pr.product_id = pp.id
    WHERE v_oos <> 'hide' OR coalesce(pvs.total_avail, 0) > 0
  ),
  cat_tree AS (
    SELECT cat.id, cat.name, cat.parent_id, cat.depth
    FROM app.categories cat
    WHERE cat.company_id = c AND cat.status = 'active'
      AND EXISTS (SELECT 1 FROM visible_products vp WHERE vp.category_id = cat.id)
    UNION
    SELECT parent.id, parent.name, parent.parent_id, parent.depth
    FROM app.categories parent
    JOIN cat_tree ct ON ct.parent_id = parent.id
    WHERE parent.company_id = c AND parent.status = 'active'
  )
  SELECT
    coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', ct.id, 'name', ct.name, 'parent_id', ct.parent_id) ORDER BY ct.depth, ct.name)
      FROM cat_tree ct
    ), '[]'::jsonb),
    coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', br.id, 'name', br.name) ORDER BY br.name)
      FROM app.brands br
      WHERE br.company_id = c
        AND EXISTS (SELECT 1 FROM visible_products vp WHERE vp.brand_id = br.id)
    ), '[]'::jsonb),
    coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', vp.id,
        'code', vp.code,
        'name', vp.name,
        'category_id', vp.category_id,
        'category_name', vp.category_name,
        'brand_id', vp.brand_id,
        'brand_name', vp.brand_name,
        'price', vp.price,
        'compare_at_price', vp.compare_at_price,
        'badge', vp.badge,
        'is_featured', vp.is_featured,
        'description', vp.store_description,
        'image_url', CASE
          WHEN vp.image_url IS NOT NULL THEN '/api/v2/public/store/' || s.slug || '/media/' || substring(vp.image_url FROM '[^/]+$')
          ELSE NULL
        END,
        'variants', vp.variants,
        'price_tiers', vp.price_tiers,
        'rating_avg', vp.rating_avg,
        'rating_count', vp.rating_count,
        'reviews', vp.reviews
      ) ORDER BY
        CASE WHEN v_oos = 'push_bottom' THEN (CASE WHEN vp.total_avail > 0 THEN 0 ELSE 1 END) ELSE 0 END,
        vp.is_featured DESC, vp.sort_order, vp.name)
      FROM visible_products vp
    ), '[]'::jsonb)
  INTO v_categories, v_brands, v_products;

  RETURN jsonb_build_object(
    'store', jsonb_build_object(
      'slug', s.slug,
      'name', coalesce(s.store_name, 'متجر قيد'),
      'tagline', coalesce(s.tagline, ''),
      'whatsapp_phone', coalesce(s.whatsapp_phone, ''),
      'instagram_url', coalesce(s.instagram_url, ''),
      'facebook_url', coalesce(s.facebook_url, ''),
      'tiktok_url', coalesce(s.tiktok_url, ''),
      'currency_label', s.currency_label,
      'free_shipping_threshold', s.free_shipping_threshold,
      'meta_pixel_id', s.meta_pixel_id,
      'order_mode', s.order_mode,
      'out_of_stock_policy', v_oos,
      'theme', coalesce(s.theme_config, '{}'::jsonb)
    ),
    'categories', v_categories,
    'brands', v_brands,
    'shipping_cities', v_cities,
    'products', v_products
  );
END $$;

-- 11. تحديث create_public_store_order لتطبيق أسعار شرائح الكميات إلزامياً في الخادم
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

    -- تطبيق تسعير شرائح الكميات المجمّعة (إن وجدت)
    v_unit_price := app_private.store_tier_unit_price(c, v_var.product_id, v_qty, v_var.unit_price);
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
      v_promo_code := '';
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

RESET ROLE;
