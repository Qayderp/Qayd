SET LOCAL ROLE qayd_owner;

-- ====================================================================================================
-- ترحيل 0152: فهارس Tier M المركّبة + إصلاح الترقيم بالمؤشر (Keyset Pagination) — الدفعة 2 (F-04 & F-05)
-- 1) F-04: 11 فهرساً مركّباً/جزئياً مستهدفاً على الجداول المتنامية لمطابقة أنماط WHERE + ORDER BY الفعلية
--          دون الإفراط في الفهرسة ودون المساس بأي سياسة FORCE RLS.
-- 2) F-05a: إصلاح خلل الترقيم بالمؤشر في app.list_store_orders (كان o.id > p_after مع ORDER BY created_at DESC
--           مما يعيد الصفحة الأولى بدلاً من الصفحة الثانية ويجبر Postgres على Sort كامل).
-- 3) F-05b: سقف أمان (LIMIT 500) على حزمة المتجر العام get_public_storefront_bundle مع مؤشر products_truncated
--           لحماية متاجر Tier M من تضخم الاستجابة غير المحدود تحت شبكات Slow 4G.
-- ====================================================================================================

-- 1. F-04: فهارس مركّبة وجزئية على الجداول المتنامية (Tier M: 100k–5M صف/سنة)
CREATE INDEX IF NOT EXISTS sales_invoices_date_id_idx
  ON app.sales_invoices (company_id, doc_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS sales_invoices_status_id_idx
  ON app.sales_invoices (company_id, status, id DESC);

CREATE INDEX IF NOT EXISTS purchase_invoices_date_id_idx
  ON app.purchase_invoices (company_id, doc_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS purchase_invoices_status_id_idx
  ON app.purchase_invoices (company_id, status, id DESC);

CREATE INDEX IF NOT EXISTS expenses_date_id_idx
  ON app.expenses (company_id, expense_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS expenses_status_id_idx
  ON app.expenses (company_id, status, id DESC);

CREATE INDEX IF NOT EXISTS store_orders_status_id_idx
  ON app.store_orders (company_id, status, id DESC);

CREATE INDEX IF NOT EXISTS store_abandoned_carts_company_updated_idx
  ON app.store_abandoned_carts (company_id, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS store_waitlist_company_created_idx
  ON app.store_waitlist (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS store_product_settings_visible_idx
  ON app.store_product_settings (company_id, product_id)
  WHERE show_in_storefront = true;

CREATE INDEX IF NOT EXISTS stock_claims_open_var_idx
  ON app.stock_claims (company_id, variant_id, warehouse_id)
  WHERE open > 0;

-- 2. F-05a: إصلاح Keyset Pagination وترتيب UUIDv7 التنازلي في app.list_store_orders
CREATE OR REPLACE FUNCTION app.list_store_orders(p_q text, p_status text, p_after uuid)
RETURNS TABLE (
  id uuid, order_no text, status text, customer_name text, customer_phone text,
  fulfillment text, city_id smallint, city_name text, area text, street text, landmark text,
  note text, promo_code text, subtotal numeric, discount_amount numeric, delivery_fee numeric, total numeric,
  reservation_id uuid, reservation_no bigint, auto_reserve_note text,
  lines jsonb, created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  q text := nullif(lower(btrim(p_q)), '');
BEGIN
  PERFORM app_private.require_any('reservations.view');
  RETURN QUERY
  SELECT
    o.id, o.order_no, o.status, o.customer_name, o.customer_phone,
    o.fulfillment, o.city_id, ci.name, o.area, o.street, o.landmark,
    o.note, o.promo_code, o.subtotal, o.discount_amount, o.delivery_fee, o.total,
    o.reservation_id, r.no, o.auto_reserve_note,
    coalesce((SELECT jsonb_agg(jsonb_build_object(
      'line_no', l.line_no, 'product_id', l.product_id, 'variant_id', l.variant_id,
      'product_name', l.product_name, 'variant_label', l.variant_label,
      'qty', l.qty, 'unit_price', l.unit_price, 'line_total', l.line_total
    ) ORDER BY l.line_no) FROM app.store_order_lines l WHERE l.company_id = c AND l.order_id = o.id), '[]'::jsonb),
    o.created_at
  FROM app.store_orders o
  LEFT JOIN app.cities ci ON ci.id = o.city_id
  LEFT JOIN app.reservations r ON r.company_id = o.company_id AND r.id = o.reservation_id
  WHERE o.company_id = c
    AND (p_after IS NULL OR o.id < p_after)
    AND (p_status IS NULL OR p_status = '' OR o.status = p_status)
    AND (q IS NULL OR lower(o.order_no) LIKE '%' || q || '%' OR lower(o.customer_name) LIKE '%' || q || '%' OR o.customer_phone LIKE '%' || q || '%')
  ORDER BY o.id DESC
  LIMIT 101;
END $$;

GRANT EXECUTE ON FUNCTION app.list_store_orders(text, text, uuid) TO qayd_app;

-- 3. F-05b: سقف أمان (LIMIT 500) على حزمة المتجر العام مع إشارة products_truncated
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
  v_total_visible integer := 0;
  v_cap constant integer := 500;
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
  capped_products AS (
    SELECT vp.*
    FROM visible_products vp
    ORDER BY
      CASE WHEN v_oos = 'push_bottom' THEN (CASE WHEN vp.total_avail > 0 THEN 0 ELSE 1 END) ELSE 0 END,
      vp.is_featured DESC, vp.sort_order, vp.name, vp.id
    LIMIT v_cap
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
    (SELECT count(*)::int FROM visible_products),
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
        vp.is_featured DESC, vp.sort_order, vp.name, vp.id)
      FROM capped_products vp
    ), '[]'::jsonb)
  INTO v_total_visible, v_categories, v_brands, v_products;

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
    'products', v_products,
    'products_truncated', v_total_visible > v_cap
  );
END $$;

GRANT EXECUTE ON FUNCTION app.get_public_storefront_bundle(text) TO qayd_app;
