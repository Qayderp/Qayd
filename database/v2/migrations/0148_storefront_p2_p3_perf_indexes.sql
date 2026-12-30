SET ROLE qayd_owner;

-- ====================================================================================================
-- ترحيل 0148: تحسين أداء المتجر والفهارس الناقصة (F-08 & F-10)
-- 1) F-08a: إزالة استعلامات N+1 (store_available_qty و variant_values) من get_public_storefront_bundle
--           عبر تجميع مسبق بمجموعة CTEs واحدة متوافقة مع Supabase Free Tier.
-- 2) F-08b: تقييد read_store_recovery() بسقف LIMIT 200 للسلات المتروكة وقائمة الانتظار.
-- 3) F-10: إضافة الفهارس الناقصة للمفاتيح الأجنبية على store_order_lines و store_waitlist.
--          (ملاحظة: فهرسا products_name_trgm_idx و products_norm_name_trgm_idx غير مكررين؛
--           الأول لـ lower(name) في list_items/list_store_products والثاني لـ norm_value(name) في POS).
-- ====================================================================================================

-- 1. F-10: فهارس المفاتيح الأجنبية الناقصة على جداول المتجر
CREATE INDEX IF NOT EXISTS store_order_lines_product_idx
  ON app.store_order_lines (company_id, product_id);

CREATE INDEX IF NOT EXISTS store_order_lines_variant_idx
  ON app.store_order_lines (company_id, variant_id);

CREATE INDEX IF NOT EXISTS store_waitlist_product_idx
  ON app.store_waitlist (company_id, product_id);

CREATE INDEX IF NOT EXISTS store_waitlist_variant_idx
  ON app.store_waitlist (company_id, variant_id)
  WHERE variant_id IS NOT NULL;

-- 2. F-08a: حزمة المتجر العام بدون استعلامات N+1 (Set-Based Pre-Aggregation)
CREATE OR REPLACE FUNCTION app.get_public_storefront_bundle(p_slug text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  s app.store_settings;
  v_wh uuid;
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

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'city_id', ci.id, 'name', ci.name, 'region', ci.region, 'fee', sr.fee, 'eta', coalesce(sr.eta_text, '')
  ) ORDER BY ci.id), '[]'::jsonb)
  INTO v_cities
  FROM app.store_shipping_rates sr
  JOIN app.cities ci ON ci.id = sr.city_id
  WHERE sr.company_id = c AND sr.is_active = true;

  WITH pub_products AS (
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
    SELECT v.id, v.product_id, v.sku, v.label, v.price, pp.base_unit, pp.price AS prod_price
    FROM app.product_variants v
    JOIN pub_products pp ON pp.id = v.product_id
    WHERE v.company_id = c AND v.status = 'active'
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
      jsonb_agg(jsonb_build_object(
        'id', pv.id,
        'sku', pv.sku,
        'label', coalesce(pv.label, pv.base_unit),
        'price', coalesce(pv.price, pv.prod_price, 0),
        'available_qty', greatest(0::numeric, coalesce(b.on_hand, 0) - coalesce(cl.open_qty, 0)),
        'attributes', coalesce(va.attributes, '[]'::jsonb)
      ) ORDER BY pv.id) AS variants
    FROM pub_variants pv
    LEFT JOIN bal b ON b.variant_id = pv.id
    LEFT JOIN clm cl ON cl.variant_id = pv.id
    LEFT JOIN var_attrs va ON va.variant_id = pv.id
    GROUP BY pv.product_id
  )
  SELECT
    coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', cat.id, 'name', cat.name, 'parent_id', cat.parent_id) ORDER BY cat.depth, cat.name)
      FROM app.categories cat
      WHERE cat.company_id = c AND cat.status = 'active'
        AND EXISTS (SELECT 1 FROM pub_products pp WHERE pp.category_id = cat.id)
    ), '[]'::jsonb),
    coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', br.id, 'name', br.name) ORDER BY br.name)
      FROM app.brands br
      WHERE br.company_id = c
        AND EXISTS (SELECT 1 FROM pub_products pp WHERE pp.brand_id = br.id)
    ), '[]'::jsonb),
    coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', pp.id,
        'code', pp.code,
        'name', pp.name,
        'category_id', pp.category_id,
        'category_name', pp.category_name,
        'brand_id', pp.brand_id,
        'brand_name', pp.brand_name,
        'price', pp.price,
        'compare_at_price', pp.compare_at_price,
        'badge', pp.badge,
        'is_featured', pp.is_featured,
        'description', pp.store_description,
        'image_url', CASE
          WHEN pp.image_url IS NOT NULL THEN '/api/v2/public/store/' || s.slug || '/media/' || substring(pp.image_url FROM '[^/]+$')
          ELSE NULL
        END,
        'variants', coalesce(pvs.variants, '[]'::jsonb)
      ) ORDER BY pp.is_featured DESC, pp.sort_order, pp.name)
      FROM pub_products pp
      LEFT JOIN prod_variants pvs ON pvs.product_id = pp.id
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
      'theme', coalesce(s.theme_config, '{}'::jsonb)
    ),
    'categories', v_categories,
    'brands', v_brands,
    'shipping_cities', v_cities,
    'products', v_products
  );
END $$;

-- 3. F-08b: تقييد read_store_recovery() بسقف LIMIT 200 لتفادي سحب جداول غير محدودة
CREATE OR REPLACE FUNCTION app.read_store_recovery() RETURNS TABLE (carts jsonb, waitlist jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT (app_private.can('reservations.view') OR app_private.can('catalog.view')) THEN
    PERFORM app_private.require_any('reservations.view');
  END IF;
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
        'status', sub.status, 'created_at', sub.created_at
      ) ORDER BY sub.created_at DESC)
      FROM (
        SELECT wl.id, wl.product_id, p.name AS product_name,
               wl.variant_id, v.label AS variant_label,
               wl.customer_name, wl.customer_phone, wl.status, wl.created_at
        FROM app.store_waitlist wl
        JOIN app.products p ON p.company_id = wl.company_id AND p.id = wl.product_id
        LEFT JOIN app.product_variants v ON v.company_id = wl.company_id AND v.id = wl.variant_id
        WHERE wl.company_id = c
        ORDER BY wl.created_at DESC
        LIMIT 200
      ) sub
    ), '[]'::jsonb);
END $$;

RESET ROLE;
