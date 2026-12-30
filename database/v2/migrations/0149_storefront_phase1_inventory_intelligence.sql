SET ROLE qayd_owner;

-- ====================================================================================================
-- ترحيل 0149: ذكاء المخزون والكتالوج للمتجر (المرحلة 1)
-- 1) سياسة الأصناف النافدة (out_of_stock_policy: push_bottom | show | hide)
-- 2) التحكم على مستوى المتغير + مخزون الأمان للـ POS (app.store_variant_settings + store.set_variant)
-- 3) رادار «توفّر للتو!» في قائمة الانتظار (read_store_recovery + read_store_settings.stats)
-- 4) إرجاع شجرة التصنيفات الأبوية مع الماركات في حزمة المتجر العام (get_public_storefront_bundle)
-- ====================================================================================================

-- 1. عمود سياسة الأصناف النافدة في إعدادات المتجر
ALTER TABLE app.store_settings
  ADD COLUMN IF NOT EXISTS out_of_stock_policy text NOT NULL DEFAULT 'push_bottom'
  CHECK (out_of_stock_policy IN ('push_bottom', 'show', 'hide'));

-- 2. جدول إعدادات المتغيرات للمتجر (إخفاء متغير للمتجر فقط + مخزون أمان للـ POS)
CREATE TABLE IF NOT EXISTS app.store_variant_settings (
  company_id         uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  variant_id         uuid NOT NULL,
  show_in_storefront boolean NOT NULL DEFAULT true,
  safety_stock       numeric(14,3) NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, variant_id),
  FOREIGN KEY (company_id, variant_id) REFERENCES app.product_variants (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

ALTER TABLE app.store_variant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.store_variant_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant ON app.store_variant_settings;
CREATE POLICY tenant ON app.store_variant_settings
  FOR ALL TO qayd_app, qayd_owner
  USING (company_id = (SELECT app.company_id()))
  WITH CHECK (company_id = (SELECT app.company_id()));

-- 3. تحديث حساب الكمية المتاحة للمتجر ليحترم إخفاء المتغير ومخزون الأمان
CREATE OR REPLACE FUNCTION app_private.store_available_qty(p_company uuid, p_variant uuid, p_warehouse uuid) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
  SELECT CASE
    WHEN coalesce((SELECT svs.show_in_storefront FROM app.store_variant_settings svs
                   WHERE svs.company_id = p_company AND svs.variant_id = p_variant), true) = false
    THEN 0::numeric
    ELSE greatest(0::numeric,
      coalesce((SELECT sum(s.on_hand) FROM app.stock_balances s
        WHERE s.company_id = p_company AND s.variant_id = p_variant AND (p_warehouse IS NULL OR s.warehouse_id = p_warehouse)), 0)
      - coalesce((SELECT sum(sc.open) FROM app.stock_claims sc
        WHERE sc.company_id = p_company AND sc.variant_id = p_variant AND (p_warehouse IS NULL OR sc.warehouse_id = p_warehouse)
          AND sc.open > 0 AND (sc.expires_at IS NULL OR sc.expires_at > now())), 0)
      - coalesce((SELECT svs.safety_stock FROM app.store_variant_settings svs
        WHERE svs.company_id = p_company AND svs.variant_id = p_variant), 0)
    )
  END
$$;

-- 4. قراءة متغيرات صنف معين مع الرصيد الفعلي ومخزون الأمان والمتاح للمتجر
CREATE OR REPLACE FUNCTION app.list_store_product_variants(p_product uuid)
RETURNS TABLE (
  id uuid, sku text, label text, price numeric,
  raw_available_qty numeric, safety_stock numeric, store_available_qty numeric,
  show_in_storefront boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_wh uuid;
BEGIN
  PERFORM app_private.require_any('catalog.view');
  SELECT default_warehouse_id INTO v_wh FROM app.store_settings WHERE company_id = c;
  RETURN QUERY
  SELECT
    v.id,
    v.sku,
    coalesce(v.label, p.base_unit),
    coalesce(v.price, p.price, 0),
    greatest(0::numeric,
      coalesce((SELECT sum(sb.on_hand) FROM app.stock_balances sb
        WHERE sb.company_id = c AND sb.variant_id = v.id AND (v_wh IS NULL OR sb.warehouse_id = v_wh)), 0)
      - coalesce((SELECT sum(sc.open) FROM app.stock_claims sc
        WHERE sc.company_id = c AND sc.variant_id = v.id AND (v_wh IS NULL OR sc.warehouse_id = v_wh)
          AND sc.open > 0 AND (sc.expires_at IS NULL OR sc.expires_at > now())), 0)
    ) AS raw_avail,
    coalesce(svs.safety_stock, 0::numeric) AS s_stock,
    app_private.store_available_qty(c, v.id, v_wh) AS st_avail,
    coalesce(svs.show_in_storefront, true) AS st_show
  FROM app.product_variants v
  JOIN app.products p ON p.company_id = v.company_id AND p.id = v.product_id
  LEFT JOIN app.store_variant_settings svs ON svs.company_id = v.company_id AND svs.variant_id = v.id
  WHERE v.company_id = c AND v.product_id = p_product AND v.status = 'active'
  ORDER BY v.id;
END $$;
GRANT EXECUTE ON FUNCTION app.list_store_product_variants(uuid) TO qayd_app;

-- 5. أمر حفظ إعدادات المتغير للمتجر (store.set_variant)
CREATE OR REPLACE FUNCTION app_private.do_store_set_variant(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_var uuid := (p ->> 'variant')::uuid;
  v_vis boolean := coalesce((p ->> 'visible')::boolean, true);
  v_safe numeric := coalesce((p ->> 'safety_stock')::numeric, 0);
BEGIN
  PERFORM app_private.require('catalog.manage');
  IF v_safe < 0 THEN PERFORM app_private.invalid('safety_stock'); END IF;
  IF NOT EXISTS (SELECT 1 FROM app.product_variants v WHERE v.company_id = c AND v.id = v_var AND v.status = 'active') THEN
    PERFORM app_private.invalid('variant');
  END IF;

  INSERT INTO app.store_variant_settings (company_id, variant_id, show_in_storefront, safety_stock, updated_at)
  VALUES (c, v_var, v_vis, v_safe, now())
  ON CONFLICT (company_id, variant_id) DO UPDATE SET
    show_in_storefront = CASE WHEN p ? 'visible' THEN EXCLUDED.show_in_storefront ELSE app.store_variant_settings.show_in_storefront END,
    safety_stock = CASE WHEN p ? 'safety_stock' THEN EXCLUDED.safety_stock ELSE app.store_variant_settings.safety_stock END,
    updated_at = now();

  PERFORM app_private.record_company_event(c, app.user_id(), 'store_variant_updated', v_var);
  RETURN app_private.res('store_variant', v_var, 1);
END $$;

-- 6. تحديث do_store_save_settings لدعم out_of_stock_policy
CREATE OR REPLACE FUNCTION app_private.do_store_save_settings(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  u uuid := app.user_id();
  v_slug text := lower(btrim(coalesce(p ->> 'slug', '')));
  v_enabled boolean := coalesce((p ->> 'enabled')::boolean, false);
  v_branch uuid := nullif(p ->> 'branch', '')::uuid;
  v_wh uuid := nullif(p ->> 'warehouse', '')::uuid;
  v_mode text := coalesce(nullif(btrim(p ->> 'order_mode'), ''), 'review');
  v_oos text := coalesce(nullif(btrim(p ->> 'out_of_stock_policy'), ''), 'push_bottom');
  v_ver integer;
BEGIN
  PERFORM app_private.require('company.manage');
  IF v_slug !~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$' THEN PERFORM app_private.invalid('slug'); END IF;
  IF v_mode NOT IN ('review', 'auto_reserve') THEN PERFORM app_private.invalid('order_mode'); END IF;
  IF v_oos NOT IN ('push_bottom', 'show', 'hide') THEN PERFORM app_private.invalid('out_of_stock_policy'); END IF;
  IF v_branch IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.branches b WHERE b.company_id = c AND b.id = v_branch) THEN PERFORM app_private.invalid('branch'); END IF;
  IF v_wh IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.warehouses w WHERE w.company_id = c AND w.id = v_wh) THEN PERFORM app_private.invalid('warehouse'); END IF;
  IF v_mode = 'auto_reserve' AND (v_branch IS NULL OR v_wh IS NULL) THEN PERFORM app_private.invalid('warehouse'); END IF;

  IF EXISTS (SELECT 1 FROM app.store_slugs s WHERE s.slug = v_slug AND s.company_id <> c) THEN
    RAISE EXCEPTION 'slug already in use' USING ERRCODE = '23505', DETAIL = 'SLUG_TAKEN';
  END IF;

  INSERT INTO app.store_settings (
    company_id, slug, is_enabled, store_name, tagline, whatsapp_phone,
    instagram_url, facebook_url, tiktok_url, currency_label,
    default_branch_id, default_warehouse_id, order_mode, auto_reserve_actor_id,
    free_shipping_threshold, meta_pixel_id, out_of_stock_policy, theme_config
  ) VALUES (
    c, v_slug, v_enabled,
    nullif(btrim(p ->> 'store_name'), ''),
    nullif(btrim(p ->> 'tagline'), ''),
    nullif(btrim(p ->> 'whatsapp_phone'), ''),
    nullif(btrim(p ->> 'instagram_url'), ''),
    nullif(btrim(p ->> 'facebook_url'), ''),
    nullif(btrim(p ->> 'tiktok_url'), ''),
    coalesce(nullif(btrim(p ->> 'currency_label'), ''), 'د.ل'),
    v_branch, v_wh, v_mode,
    CASE WHEN v_mode = 'auto_reserve' THEN u ELSE NULL END,
    CASE WHEN p ? 'free_shipping_threshold' AND p ->> 'free_shipping_threshold' IS NOT NULL THEN (p ->> 'free_shipping_threshold')::numeric ELSE NULL END,
    nullif(btrim(p ->> 'meta_pixel_id'), ''),
    v_oos,
    coalesce(p -> 'theme_config', '{}'::jsonb)
  )
  ON CONFLICT (company_id) DO UPDATE SET
    slug = EXCLUDED.slug,
    is_enabled = EXCLUDED.is_enabled,
    store_name = coalesce(EXCLUDED.store_name, app.store_settings.store_name),
    tagline = coalesce(EXCLUDED.tagline, app.store_settings.tagline),
    whatsapp_phone = CASE WHEN p ? 'whatsapp_phone' THEN EXCLUDED.whatsapp_phone ELSE app.store_settings.whatsapp_phone END,
    instagram_url = CASE WHEN p ? 'instagram_url' THEN EXCLUDED.instagram_url ELSE app.store_settings.instagram_url END,
    facebook_url = CASE WHEN p ? 'facebook_url' THEN EXCLUDED.facebook_url ELSE app.store_settings.facebook_url END,
    tiktok_url = CASE WHEN p ? 'tiktok_url' THEN EXCLUDED.tiktok_url ELSE app.store_settings.tiktok_url END,
    currency_label = coalesce(EXCLUDED.currency_label, app.store_settings.currency_label),
    default_branch_id = CASE WHEN p ? 'branch' THEN EXCLUDED.default_branch_id ELSE app.store_settings.default_branch_id END,
    default_warehouse_id = CASE WHEN p ? 'warehouse' THEN EXCLUDED.default_warehouse_id ELSE app.store_settings.default_warehouse_id END,
    order_mode = EXCLUDED.order_mode,
    auto_reserve_actor_id = CASE WHEN EXCLUDED.order_mode = 'auto_reserve' THEN u ELSE NULL END,
    free_shipping_threshold = CASE WHEN p ? 'free_shipping_threshold' THEN EXCLUDED.free_shipping_threshold ELSE app.store_settings.free_shipping_threshold END,
    meta_pixel_id = CASE WHEN p ? 'meta_pixel_id' THEN EXCLUDED.meta_pixel_id ELSE app.store_settings.meta_pixel_id END,
    out_of_stock_policy = CASE WHEN p ? 'out_of_stock_policy' THEN EXCLUDED.out_of_stock_policy ELSE app.store_settings.out_of_stock_policy END,
    theme_config = CASE WHEN p ? 'theme_config' THEN EXCLUDED.theme_config ELSE app.store_settings.theme_config END,
    version = app.store_settings.version + 1,
    updated_at = now()
  RETURNING version INTO v_ver;

  INSERT INTO app.store_slugs (company_id, slug, is_enabled, updated_at)
  VALUES (c, v_slug, v_enabled, now())
  ON CONFLICT (company_id) DO UPDATE SET slug = EXCLUDED.slug, is_enabled = EXCLUDED.is_enabled, updated_at = now();

  PERFORM app_private.record_company_event(c, u, 'store_settings_saved', c);
  RETURN app_private.res('store_settings', c, v_ver) || jsonb_build_object('slug', v_slug, 'is_enabled', v_enabled);
END $$;

-- تسجيل الأمر الجديد وتحديث مفاتيح store.save_settings
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
UPDATE app.command_types
SET payload_keys = '{slug,enabled,store_name,tagline,whatsapp_phone,instagram_url,facebook_url,tiktok_url,currency_label,branch,warehouse,order_mode,free_shipping_threshold,meta_pixel_id,out_of_stock_policy,theme_config}'
WHERE type = 'store.save_settings' AND version = 1;

INSERT INTO app.command_types (type, version, scope, handler, permission, scope_source, risk, requires_reason, needs_version, locks_company, max_lines, payload_keys, audited, audit_kind, audit_key, audit_fields, operator_ok)
VALUES ('store.set_variant', 1, 'company', 'do_store_set_variant', 'catalog.manage', 'company', 'normal', false, false, false, 1,
        '{variant,visible,safety_stock}', true, NULL, NULL, '{}', false)
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- 7. تحديث read_store_settings لإضافة out_of_stock_policy وعدّاد رادار التوفر restocked_waitlist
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
    PERFORM app_private.require_any('catalog.view');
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

-- 8. تحديث read_store_recovery برادار «توفّر للتو!» (available_qty + is_restocked)
CREATE OR REPLACE FUNCTION app.read_store_recovery() RETURNS TABLE (carts jsonb, waitlist jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_wh uuid;
BEGIN
  IF NOT (app_private.can('reservations.view') OR app_private.can('catalog.view')) THEN
    PERFORM app_private.require_any('reservations.view');
  END IF;
  SELECT default_warehouse_id INTO v_wh FROM app.store_settings WHERE company_id = c;

  RETURN QUERY SELECT coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', sub.id, 'session_key', sub.session_key,
        'customer_name', sub.customer_name, 'customer_phone', sub.customer_phone,
        'city_name', sub.city_name, 'items', sub.items, 'subtotal', sub.subtotal,
        'status', sub.status, 'updated_at', sub.updated_at
      ) ORDER BY sub.updated_at DESC)
      FROM (
        SELECT ac.id, ac.session_key, ac.customer_name, ac.customer_phone,
               ci.name AS city_name, ac.items, ac.subtotal, ac.status, ac.updated_at
        FROM app.store_abandoned_carts ac
        LEFT JOIN app.cities ci ON ci.id = ac.city_id
        WHERE ac.company_id = c
        ORDER BY ac.updated_at DESC
        LIMIT 200
      ) sub
    ), '[]'::jsonb), coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', sub.id, 'product_id', sub.product_id, 'product_name', sub.product_name,
        'variant_id', sub.variant_id, 'variant_label', sub.variant_label,
        'customer_name', sub.customer_name, 'customer_phone', sub.customer_phone,
        'status', sub.status, 'available_qty', sub.avail_qty,
        'is_restocked', (sub.status = 'waiting' AND sub.avail_qty > 0),
        'created_at', sub.created_at
      ) ORDER BY (sub.status = 'waiting' AND sub.avail_qty > 0) DESC, sub.created_at DESC)
      FROM (
        SELECT wl.id, wl.product_id, p.name AS product_name,
               wl.variant_id, v.label AS variant_label,
               wl.customer_name, wl.customer_phone, wl.status, wl.created_at,
               CASE
                 WHEN wl.variant_id IS NOT NULL THEN app_private.store_available_qty(c, wl.variant_id, v_wh)
                 ELSE coalesce((
                   SELECT sum(app_private.store_available_qty(c, pv.id, v_wh))
                   FROM app.product_variants pv
                   WHERE pv.company_id = c AND pv.product_id = wl.product_id AND pv.status = 'active'
                 ), 0)
               END AS avail_qty
        FROM app.store_waitlist wl
        JOIN app.products p ON p.company_id = wl.company_id AND p.id = wl.product_id
        LEFT JOIN app.product_variants v ON v.company_id = wl.company_id AND v.id = wl.variant_id
        WHERE wl.company_id = c
        ORDER BY wl.created_at DESC
        LIMIT 200
      ) sub
    ), '[]'::jsonb);
END $$;

-- 9. تحديث حزمة المتجر العام (Variant Visibility + Safety Stock + Out-of-Stock Policy + شجرة التصنيفات)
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
  visible_products AS (
    SELECT pp.*, coalesce(pvs.total_avail, 0) AS total_avail, coalesce(pvs.variants, '[]'::jsonb) AS variants
    FROM pub_products pp
    JOIN prod_variants pvs ON pvs.product_id = pp.id AND pvs.var_count > 0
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
        'variants', vp.variants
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

-- 10. تحديث create_public_store_order لمنع طلب متغير مخفي واحترام مخزون الأمان في auto_reserve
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

  -- احترام مخزون الأمان (safety_stock) في auto_reserve مع الإبقاء على البديل الآمن F-04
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
