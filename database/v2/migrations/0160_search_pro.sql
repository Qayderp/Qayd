-- الترحيل 0160 (الدفعة 10): محرك البحث العربي الموحّد وفهارس pg_trgm وترقية دوال البحث والتقارير
-- 1. دالة app_private.norm_search(text) IMMUTABLE لتوحيد الهمزات (أإآٱ←ا) والتاء المربوطة (ة←ه)
--    والألف المقصورة (ى←ي) وحذف التشكيل والتطويل وتحويل الأرقام العربية/الفارسية إلى 0-9.
-- 2. ترقية app_private.q_match لاستخدام norm_search (ترفع دقة البحث العربي في +16 شاشة فوراً).
-- 3. فهارس pg_trgm GIN مطابقة لتعبير norm_search على الأصناف والمتغيرات والأطراف والعملاء والحسابات وطلبات المتجر.
-- 4. ترقية دوال البحث الأساسية والتقارير (pos_catalog, list_items, list_variants, list_balances,
--    list_store_catalog, list_store_orders, report_ledger_enhanced, report_journal_book)
--    مع الحفاظ الكامل على التواقيع والنتائج والصلاحيات وعزل RLS.
SET LOCAL ROLE qayd_owner;

-- 1. دالة التوحيد العربي الموحّدة (IMMUTABLE لقبولها في الفهارس الوظيفية GIN)
CREATE OR REPLACE FUNCTION app_private.norm_search(p text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, app, pg_temp AS $$
  SELECT btrim(
    regexp_replace(
      lower(
        translate(
          normalize(p, NFKC),
          'أإآٱةى٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹ًٌٍَُِّْٰـ',
          'ااااهي01234567890123456789'
        )
      ),
      '\s+', ' ', 'g'
    )
  )
$$;

-- 2. ترقية app_private.q_match لاستخدام التوحيد العربي الموحّد (تغطي الفواتير والسندات والمصروفات والطلبات والكشوف)
CREATE OR REPLACE FUNCTION app_private.q_match(p_q text, VARIADIC p_texts text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, app, pg_temp AS $$
  SELECT p_q IS NULL
    OR btrim(p_q) = ''
    OR app_private.norm_search(p_q) = ''
    OR EXISTS (
      SELECT 1
      FROM unnest(p_texts) x
      WHERE x IS NOT NULL
        AND strpos(app_private.norm_search(x), app_private.norm_search(p_q)) > 0
    )
$$;

-- 3. فهارس pg_trgm GIN مطابقة لتعبير app_private.norm_search (متوافقة مع Supabase extensions وPostgreSQL 16 CI)
DO $$
DECLARE
  v_schema text;
BEGIN
  SELECT n.nspname INTO v_schema
  FROM pg_extension e
  JOIN pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'pg_trgm';

  IF v_schema IS NOT NULL THEN
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS products_norm_search_name_trgm_idx ON app.products USING gin (app_private.norm_search(name) %I.gin_trgm_ops)',
      v_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS products_norm_search_code_trgm_idx ON app.products USING gin (app_private.norm_search(coalesce(code, '''')) %I.gin_trgm_ops)',
      v_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS product_variants_norm_search_label_trgm_idx ON app.product_variants USING gin (app_private.norm_search(coalesce(label, '''')) %I.gin_trgm_ops)',
      v_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS product_variants_norm_search_sku_trgm_idx ON app.product_variants USING gin (app_private.norm_search(coalesce(sku, '''')) %I.gin_trgm_ops)',
      v_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS parties_norm_search_name_trgm_idx ON app.parties USING gin (app_private.norm_search(name) %I.gin_trgm_ops)',
      v_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS customers_phone_trgm_idx ON app.customers USING gin (phone %I.gin_trgm_ops)',
      v_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS accounts_norm_search_name_trgm_idx ON app.accounts USING gin (app_private.norm_search(name) %I.gin_trgm_ops)',
      v_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS store_orders_norm_search_customer_trgm_idx ON app.store_orders USING gin (app_private.norm_search(customer_name) %I.gin_trgm_ops)',
      v_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS store_orders_phone_trgm_idx ON app.store_orders USING gin (customer_phone %I.gin_trgm_ops)',
      v_schema
    );
  END IF;
END $$;

-- 4. ترقية app.pos_catalog: بحث عربي موحّد + دعم SKU الجزئي وكود الصنف + ترتيب أولوية (المطابقة التامة ← البادئة ← الجزئية)
CREATE OR REPLACE FUNCTION app.pos_catalog(p_query text DEFAULT NULL, p_register uuid DEFAULT NULL, p_limit integer DEFAULT 200)
RETURNS TABLE (variant_id uuid, product_id uuid, product_name text, variant_label text, sku text, barcode text, plu text,
  category text, base_unit text, price numeric, source text, units jsonb, on_hand numeric, groups uuid[], image_url text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  r app.pos_registers := app_private.pos_read_register(p_register);
  c uuid := r.company_id;
  q text := nullif(app_private.norm_search(coalesce(p_query, '')), '');
  q_code text := upper(nullif(app_private.norm_value(coalesce(p_query, '')), ''));
  v_today date := app_private.company_today(app.company_id());
BEGIN
  PERFORM app_private.require_any('pos.sell');
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    PERFORM app_private.invalid('limit');
  END IF;

  IF q IS NULL THEN
    RETURN QUERY
    WITH paged AS (
      SELECT v.id AS variant_id, pr.id AS product_id, pr.name AS product_name, v.label AS variant_label,
        v.sku, v.plu, cat.name AS category, pr.base_unit, pr.image_url
      FROM app.product_variants v
      JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id AND pr.status = 'active' AND pr.kind <> 'material'
      LEFT JOIN app.categories cat ON cat.company_id = pr.company_id AND cat.id = pr.category_id
      WHERE v.company_id = c AND v.status = 'active'
      ORDER BY pr.name, v.label NULLS FIRST
      LIMIT p_limit
    )
    SELECT p.variant_id, p.product_id, p.product_name, p.variant_label, p.sku,
      (SELECT min(b.barcode) FROM app.variant_barcodes b WHERE b.company_id = c AND b.variant_id = p.variant_id AND b.unit_id IS NULL),
      p.plu, p.category, p.base_unit, z.price, z.source,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('unit', u.unit, 'factor', u.factor, 'default', u.sell_default) ORDER BY u.factor), '[]')
       FROM app.variant_units u WHERE u.company_id = c AND u.variant_id = p.variant_id AND u.status = 'active' AND u.can_sell),
      coalesce((SELECT sb.on_hand FROM app.stock_balances sb WHERE sb.company_id = c AND sb.warehouse_id = r.default_warehouse_id AND sb.variant_id = p.variant_id), 0)::numeric,
      (SELECT coalesce(array_agg(gi.group_id), '{}') FROM app.pos_quick_group_items gi
       JOIN app.pos_quick_groups g ON g.company_id = gi.company_id AND g.id = gi.group_id AND g.status = 'active'
       WHERE gi.company_id = c AND gi.product_id = p.product_id),
      p.image_url
    FROM paged p
    CROSS JOIN LATERAL app_private.resolve_price_core(p.variant_id, NULL, NULL, r.branch_id, v_today) z
    ORDER BY p.product_name, p.variant_label NULLS FIRST;
  ELSE
    RETURN QUERY
    WITH matched AS (
      SELECT v.id AS variant_id, 0 AS rank
      FROM app.variant_barcodes b
      JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id AND v.status = 'active'
      WHERE b.company_id = c AND q_code IS NOT NULL AND b.barcode = q_code
      UNION ALL
      SELECT v.id, 0 AS rank
      FROM app.product_variants v
      WHERE v.company_id = c AND v.status = 'active'
        AND (v.plu = q OR (q_code IS NOT NULL AND upper(coalesce(v.sku, '')) = q_code))
      UNION ALL
      SELECT v.id,
        CASE WHEN app_private.norm_search(pr.name) LIKE q || '%' THEN 1 ELSE 2 END AS rank
      FROM app.products pr
      JOIN app.product_variants v ON v.company_id = pr.company_id AND v.product_id = pr.id AND v.status = 'active'
      WHERE pr.company_id = c AND pr.status = 'active' AND pr.kind <> 'material'
        AND app_private.norm_search(pr.name) LIKE '%' || q || '%'
      UNION ALL
      SELECT v.id,
        CASE WHEN app_private.norm_search(coalesce(pr.code, '')) = q THEN 0 ELSE 1 END AS rank
      FROM app.products pr
      JOIN app.product_variants v ON v.company_id = pr.company_id AND v.product_id = pr.id AND v.status = 'active'
      WHERE pr.company_id = c AND pr.status = 'active' AND pr.kind <> 'material'
        AND app_private.norm_search(coalesce(pr.code, '')) LIKE '%' || q || '%'
      UNION ALL
      SELECT v.id, 2 AS rank
      FROM app.product_variants v
      WHERE v.company_id = c AND v.status = 'active'
        AND app_private.norm_search(coalesce(v.label, '')) LIKE '%' || q || '%'
      UNION ALL
      SELECT v.id, 1 AS rank
      FROM app.product_variants v
      WHERE v.company_id = c AND v.status = 'active'
        AND app_private.norm_search(coalesce(v.sku, '')) LIKE '%' || q || '%'
    ),
    dedup AS (
      SELECT variant_id, min(rank) AS best_rank
      FROM matched
      GROUP BY variant_id
    ),
    paged AS (
      SELECT v.id AS variant_id, pr.id AS product_id, pr.name AS product_name, v.label AS variant_label,
        v.sku, v.plu, cat.name AS category, pr.base_unit, pr.image_url, m.best_rank
      FROM dedup m
      JOIN app.product_variants v ON v.company_id = c AND v.id = m.variant_id AND v.status = 'active'
      JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id AND pr.status = 'active' AND pr.kind <> 'material'
      LEFT JOIN app.categories cat ON cat.company_id = pr.company_id AND cat.id = pr.category_id
      ORDER BY m.best_rank ASC, pr.name, v.label NULLS FIRST
      LIMIT p_limit
    )
    SELECT p.variant_id, p.product_id, p.product_name, p.variant_label, p.sku,
      (SELECT min(b.barcode) FROM app.variant_barcodes b WHERE b.company_id = c AND b.variant_id = p.variant_id AND b.unit_id IS NULL),
      p.plu, p.category, p.base_unit, z.price, z.source,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('unit', u.unit, 'factor', u.factor, 'default', u.sell_default) ORDER BY u.factor), '[]')
       FROM app.variant_units u WHERE u.company_id = c AND u.variant_id = p.variant_id AND u.status = 'active' AND u.can_sell),
      coalesce((SELECT sb.on_hand FROM app.stock_balances sb WHERE sb.company_id = c AND sb.warehouse_id = r.default_warehouse_id AND sb.variant_id = p.variant_id), 0)::numeric,
      (SELECT coalesce(array_agg(gi.group_id), '{}') FROM app.pos_quick_group_items gi
       JOIN app.pos_quick_groups g ON g.company_id = gi.company_id AND g.id = gi.group_id AND g.status = 'active'
       WHERE gi.company_id = c AND gi.product_id = p.product_id),
      p.image_url
    FROM paged p
    CROSS JOIN LATERAL app_private.resolve_price_core(p.variant_id, NULL, NULL, r.branch_id, v_today) z
    ORDER BY p.best_rank ASC, p.product_name, p.variant_label NULLS FIRST;
  END IF;
END $$;

-- 5. ترقية app.list_items: استخدام norm_search (مع الحفاظ التام على المسار السريع للباركود وstock=in والصفحات keyset)
CREATE OR REPLACE FUNCTION app.list_items(p_q text, p_tracking text, p_category text, p_brand text, p_warehouse uuid, p_stock text, p_le integer, p_after uuid)
RETURNS TABLE (id uuid, code text, name text, kind text, category_id uuid, category text, category_code text, brand_id uuid, brand text,
  base_unit text, price numeric, status text, tracking text, variants integer, barcode text, on_hand numeric, version integer, image_url text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  q text := nullif(app_private.norm_search(coalesce(p_q, '')), '');
  qc text := app_private.norm_code(nullif(btrim(p_q), ''));
  v_exact_barcode boolean := false;
BEGIN
  PERFORM app_private.require_any('catalog.view');
  IF p_warehouse IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.warehouses w WHERE w.company_id = c AND w.id = p_warehouse AND app_private.can('inventory.view', NULL, w.id)) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;

  -- مسار سريع للباركود الدقيق: عند تطابق مباشر في variant_barcodes نقتصر على الأصناف المطابقة بالفهرس
  IF qc IS NOT NULL AND qc ~ '^[0-9]{6,32}$' THEN
    SELECT EXISTS (SELECT 1 FROM app.variant_barcodes b WHERE b.company_id = c AND b.barcode = qc) INTO v_exact_barcode;
  END IF;

  IF v_exact_barcode THEN
    RETURN QUERY
    WITH matched_ids AS (
      SELECT DISTINCT v.product_id
      FROM app.variant_barcodes b
      JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
      WHERE b.company_id = c AND b.barcode = qc
    ),
    paged AS (
      SELECT p.id, p.code, p.name, p.kind, p.category_id, cat.name AS category_name, cat.code AS category_code,
        p.brand_id, br.name AS brand_name, p.base_unit, p.price, p.status, app_private.tracking_of(p) AS tracking_val,
        oh.qty AS on_hand_qty, p.version, p.image_url
      FROM matched_ids m
      JOIN app.products p ON p.company_id = c AND p.id = m.product_id
      LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
      LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
      CROSS JOIN LATERAL (SELECT CASE WHEN p.kind <> 'service' THEN (SELECT coalesce(sum(s.on_hand), 0) FROM app.stock_balances s
          JOIN app.product_variants v ON v.company_id = s.company_id AND v.id = s.variant_id
          WHERE s.company_id = c AND v.product_id = p.id AND (p_warehouse IS NULL OR s.warehouse_id = p_warehouse)
            AND app_private.can('inventory.view', NULL, s.warehouse_id, NULL, app_private.activity_list(p.activity_id))) END AS qty) oh
      WHERE (p_after IS NULL OR p.id > p_after)
        AND (p_tracking IS NULL OR app_private.tracking_of(p) = p_tracking)
        AND (p_category IS NULL OR (p_category ~ '^[0-9]{1,20}$' AND cat.code LIKE p_category || '%'))
        AND (p_brand IS NULL OR (p_brand = 'none' AND p.brand_id IS NULL)
          OR (lower(p_brand) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND p.brand_id = CASE WHEN p_brand <> 'none' THEN lower(p_brand)::uuid END))
        AND (p_stock IS NULL OR (p_stock = 'in' AND oh.qty > 0) OR (p_stock = 'out' AND oh.qty = 0) OR (p_stock = 'le' AND oh.qty <= coalesce(p_le, 0)))
      ORDER BY p.id LIMIT 101
    )
    SELECT pg.id, pg.code, pg.name, pg.kind, pg.category_id, pg.category_name, pg.category_code, pg.brand_id, pg.brand_name,
      pg.base_unit, pg.price, pg.status, pg.tracking_val,
      (SELECT count(*)::integer FROM app.product_variants v WHERE v.company_id = c AND v.product_id = pg.id),
      (SELECT b.barcode FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
        WHERE b.company_id = c AND v.product_id = pg.id ORDER BY b.unit_id NULLS FIRST, v.id, b.created_at, b.barcode LIMIT 1),
      pg.on_hand_qty, pg.version, pg.image_url
    FROM paged pg
    ORDER BY pg.id;
    RETURN;
  END IF;

  -- مسار سريع لفلتر stock=in: نبدأ من أرصدة المخزون الموجبة المفهرسة بدلاً من فحص كامل الكتالوج
  IF p_stock = 'in' THEN
    RETURN QUERY
    WITH in_stock AS (
      SELECT v.product_id, sum(s.on_hand) AS qty
      FROM app.stock_balances s
      JOIN app.product_variants v ON v.company_id = s.company_id AND v.id = s.variant_id
      JOIN app.products p0 ON p0.company_id = v.company_id AND p0.id = v.product_id
      WHERE s.company_id = c AND s.on_hand > 0 AND p0.kind <> 'service'
        AND (p_warehouse IS NULL OR s.warehouse_id = p_warehouse)
        AND app_private.can('inventory.view', NULL, s.warehouse_id, NULL, app_private.activity_list(p0.activity_id))
      GROUP BY v.product_id
      HAVING sum(s.on_hand) > 0
    ),
    paged AS (
      SELECT p.id, p.code, p.name, p.kind, p.category_id, cat.name AS category_name, cat.code AS category_code,
        p.brand_id, br.name AS brand_name, p.base_unit, p.price, p.status, app_private.tracking_of(p) AS tracking_val,
        ist.qty AS on_hand_qty, p.version, p.image_url
      FROM in_stock ist
      JOIN app.products p ON p.company_id = c AND p.id = ist.product_id
      LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
      LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
      WHERE (p_after IS NULL OR p.id > p_after)
        AND (p_tracking IS NULL OR app_private.tracking_of(p) = p_tracking)
        AND (p_category IS NULL OR (p_category ~ '^[0-9]{1,20}$' AND cat.code LIKE p_category || '%'))
        AND (p_brand IS NULL OR (p_brand = 'none' AND p.brand_id IS NULL)
          OR (lower(p_brand) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND p.brand_id = CASE WHEN p_brand <> 'none' THEN lower(p_brand)::uuid END))
        AND (q IS NULL
          OR app_private.norm_search(p.name) LIKE '%' || q || '%'
          OR app_private.norm_search(coalesce(p.code, '')) LIKE '%' || q || '%'
          OR EXISTS (SELECT 1 FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
                     WHERE b.company_id = c AND b.barcode = qc AND v.product_id = p.id)
          OR EXISTS (SELECT 1 FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id
                     AND (v.sku = qc OR app_private.norm_search(coalesce(v.sku, '')) LIKE '%' || q || '%'
                          OR app_private.norm_search(coalesce(v.label, '')) LIKE '%' || q || '%')))
      ORDER BY p.id LIMIT 101
    )
    SELECT pg.id, pg.code, pg.name, pg.kind, pg.category_id, pg.category_name, pg.category_code, pg.brand_id, pg.brand_name,
      pg.base_unit, pg.price, pg.status, pg.tracking_val,
      (SELECT count(*)::integer FROM app.product_variants v WHERE v.company_id = c AND v.product_id = pg.id),
      (SELECT b.barcode FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
        WHERE b.company_id = c AND v.product_id = pg.id ORDER BY b.unit_id NULLS FIRST, v.id, b.created_at, b.barcode LIMIT 1),
      pg.on_hand_qty, pg.version, pg.image_url
    FROM paged pg
    ORDER BY pg.id;
    RETURN;
  END IF;

  -- المسار العام
  RETURN QUERY
  WITH paged AS (
    SELECT p.id, p.code, p.name, p.kind, p.category_id, cat.name AS category_name, cat.code AS category_code,
      p.brand_id, br.name AS brand_name, p.base_unit, p.price, p.status, app_private.tracking_of(p) AS tracking_val,
      oh.qty AS on_hand_qty, p.version, p.image_url
    FROM app.products p
    LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
    LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
    CROSS JOIN LATERAL (SELECT CASE WHEN p.kind <> 'service' THEN (SELECT coalesce(sum(s.on_hand), 0) FROM app.stock_balances s
        JOIN app.product_variants v ON v.company_id = s.company_id AND v.id = s.variant_id
        WHERE s.company_id = c AND v.product_id = p.id AND (p_warehouse IS NULL OR s.warehouse_id = p_warehouse)
          AND app_private.can('inventory.view', NULL, s.warehouse_id, NULL, app_private.activity_list(p.activity_id))) END AS qty) oh
    WHERE p.company_id = c AND (p_after IS NULL OR p.id > p_after)
      AND (p_tracking IS NULL OR app_private.tracking_of(p) = p_tracking)
      AND (p_category IS NULL OR (p_category ~ '^[0-9]{1,20}$' AND cat.code LIKE p_category || '%'))
      AND (p_brand IS NULL OR (p_brand = 'none' AND p.brand_id IS NULL)
        OR (lower(p_brand) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND p.brand_id = CASE WHEN p_brand <> 'none' THEN lower(p_brand)::uuid END))
      AND (p_stock IS NULL OR (p_stock = 'out' AND oh.qty = 0) OR (p_stock = 'le' AND oh.qty <= coalesce(p_le, 0)))
      AND (q IS NULL
        OR app_private.norm_search(p.name) LIKE '%' || q || '%'
        OR app_private.norm_search(coalesce(p.code, '')) LIKE '%' || q || '%'
        OR EXISTS (SELECT 1 FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
                   WHERE b.company_id = c AND b.barcode = qc AND v.product_id = p.id)
        OR EXISTS (SELECT 1 FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id
                   AND (v.sku = qc OR app_private.norm_search(coalesce(v.sku, '')) LIKE '%' || q || '%'
                        OR app_private.norm_search(coalesce(v.label, '')) LIKE '%' || q || '%')))
    ORDER BY p.id LIMIT 101
  )
  SELECT pg.id, pg.code, pg.name, pg.kind, pg.category_id, pg.category_name, pg.category_code, pg.brand_id, pg.brand_name,
    pg.base_unit, pg.price, pg.status, pg.tracking_val,
    (SELECT count(*)::integer FROM app.product_variants v WHERE v.company_id = c AND v.product_id = pg.id),
    (SELECT b.barcode FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
      WHERE b.company_id = c AND v.product_id = pg.id ORDER BY b.unit_id NULLS FIRST, v.id, b.created_at, b.barcode LIMIT 1),
    pg.on_hand_qty, pg.version, pg.image_url
  FROM paged pg
  ORDER BY pg.id;
END $$;

-- 6. ترقية app.list_variants: استخدام norm_search مع فهارس pg_trgm
CREATE OR REPLACE FUNCTION app.list_variants(p_q text, p_after uuid)
RETURNS TABLE (
  id uuid,
  product_id uuid,
  product_name text,
  label text,
  sku text,
  price numeric(14,3),
  kind text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  q text := NULLIF(app_private.norm_search(coalesce(p_q, '')), '');
BEGIN
  PERFORM app_private.require_any('catalog.view');
  RETURN QUERY
  SELECT
    pv.id,
    pv.product_id,
    pr.name,
    pv.label,
    pv.sku,
    coalesce(pv.price, pr.price, 0)::numeric(14,3),
    pr.kind
  FROM app.product_variants pv
  JOIN app.products pr ON pr.company_id = pv.company_id AND pr.id = pv.product_id
  WHERE pv.company_id = c
    AND pv.status = 'active'
    AND pr.status = 'active'
    AND (p_after IS NULL OR pv.id > p_after)
    AND (
      q IS NULL
      OR app_private.norm_search(pr.name) LIKE '%' || q || '%'
      OR app_private.norm_search(coalesce(pv.label, '')) LIKE '%' || q || '%'
      OR app_private.norm_search(coalesce(pv.sku, '')) LIKE '%' || q || '%'
      OR app_private.norm_search(coalesce(pr.code, '')) LIKE '%' || q || '%'
    )
  ORDER BY pv.id
  LIMIT 201;
END $$;

-- 7. ترقية app.list_balances: بحث عربي موحّد في الاسم والوسم والكود وSKU
CREATE OR REPLACE FUNCTION app.list_balances(p_q text, p_warehouse uuid, p_after uuid)
RETURNS TABLE (id uuid, product_id uuid, code text, name text, label text, base_unit text, total numeric, warehouses jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  q text := nullif(app_private.norm_search(coalesce(p_q, '')), '');
BEGIN
  PERFORM app_private.require_any('inventory.view');
  RETURN QUERY SELECT v.id, p.id, p.code, p.name, v.label, p.base_unit, x.total, x.ws
  FROM app.product_variants v
  JOIN app.products p ON p.company_id = v.company_id AND p.id = v.product_id
  CROSS JOIN LATERAL (
    SELECT sum(s.on_hand) AS total, jsonb_agg(jsonb_build_object('warehouse', s.warehouse_id, 'onHand', s.on_hand) ORDER BY s.warehouse_id) AS ws
    FROM app.stock_balances s
    WHERE s.company_id = c AND s.variant_id = v.id AND (p_warehouse IS NULL OR s.warehouse_id = p_warehouse)
      AND app_private.can('inventory.view', NULL, s.warehouse_id, NULL, app_private.activity_list(p.activity_id))) x
  WHERE v.company_id = c AND x.ws IS NOT NULL AND (p_after IS NULL OR v.id > p_after)
    AND (q IS NULL
      OR app_private.norm_search(p.name) LIKE '%' || q || '%'
      OR app_private.norm_search(coalesce(p.code, '')) LIKE '%' || q || '%'
      OR app_private.norm_search(coalesce(v.label, '')) LIKE '%' || q || '%'
      OR app_private.norm_search(coalesce(v.sku, '')) LIKE '%' || q || '%')
  ORDER BY v.id LIMIT 101;
END $$;

-- 8. ترقية دوال المتجر (list_store_catalog و list_store_orders) بالتوحيد العربي
CREATE OR REPLACE FUNCTION app.list_store_catalog(p_q text, p_visible text, p_after uuid)
RETURNS TABLE (
  id uuid, code text, name text, category text, brand text, price numeric, status text,
  image_url text, variants_count integer, available_qty numeric,
  show_in_storefront boolean, is_featured boolean, sort_order integer,
  badge text, compare_at_price numeric, store_description text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  q text := nullif(app_private.norm_search(coalesce(p_q, '')), '');
  v_wh uuid;
BEGIN
  PERFORM app_private.require_any('catalog.view');
  SELECT default_warehouse_id INTO v_wh FROM app.store_settings WHERE company_id = c;
  RETURN QUERY
  SELECT
    p.id, p.code, p.name, cat.name, br.name, p.price, p.status,
    p.image_url,
    (SELECT count(*)::int FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id AND v.status = 'active'),
    coalesce((SELECT sum(app_private.store_available_qty(c, v.id, v_wh))
      FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id AND v.status = 'active'), 0),
    coalesce(sp.show_in_storefront, false),
    coalesce(sp.is_featured, false),
    coalesce(sp.sort_order, 100),
    sp.badge,
    sp.compare_at_price,
    sp.store_description
  FROM app.products p
  LEFT JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
  LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
  LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
  WHERE p.company_id = c
    AND p.kind <> 'service'
    AND (p_after IS NULL OR p.id > p_after)
    AND (q IS NULL
      OR app_private.norm_search(p.name) LIKE '%' || q || '%'
      OR app_private.norm_search(coalesce(p.code, '')) LIKE '%' || q || '%')
    AND (p_visible IS NULL OR p_visible = '' OR (p_visible = 'visible' AND coalesce(sp.show_in_storefront, false) = true)
      OR (p_visible = 'hidden' AND coalesce(sp.show_in_storefront, false) = false))
  ORDER BY coalesce(sp.show_in_storefront, false) DESC, coalesce(sp.sort_order, 100), p.id
  LIMIT 101;
END $$;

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
  q text := nullif(app_private.norm_search(coalesce(p_q, '')), '');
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
    AND (q IS NULL
      OR app_private.norm_search(o.order_no) LIKE '%' || q || '%'
      OR app_private.norm_search(o.customer_name) LIKE '%' || q || '%'
      OR o.customer_phone LIKE '%' || q || '%')
  ORDER BY o.id DESC
  LIMIT 101;
END $$;

-- 9. ترقية دوال التقارير المحاسبية (report_ledger_enhanced و report_journal_book) بالتوحيد العربي
CREATE OR REPLACE FUNCTION app.report_ledger_enhanced(
  p_account uuid, p_from date, p_to date, p_branch uuid, p_cost_center uuid,
  p_counter_account uuid, p_q text, p_include_unposted boolean, p_after uuid
)
RETURNS TABLE (
  id uuid, entry_id uuid, entry_no bigint, entry_date date, is_posted boolean,
  account_id uuid, account_code text, account_name text,
  counter_account_id uuid, counter_code text, counter_name text,
  debit numeric(18,3), credit numeric(18,3), signed_amount numeric(18,3),
  opening numeric(18,3), running numeric(18,3),
  description text, source_type text, cost_center_id uuid
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, '-infinity'::date);
  v_to date;
  v_open numeric(18,3);
  v_q text := NULLIF(app_private.norm_search(coalesce(p_q, '')), '');
BEGIN
  PERFORM app_private.require_any('reports.finance');
  SELECT coalesce(p_to, (now() AT TIME ZONE x.timezone)::date) INTO v_to FROM app.companies x WHERE x.id = c;

  -- جمع الحساب وجميع أبنائه في الشجرة (يدعم الحساب الرئيسي والفرعي والعمليات!)
  WITH RECURSIVE sub AS (
    SELECT a.id FROM app.accounts a WHERE a.company_id = c AND a.id = p_account
    UNION ALL
    SELECT ch.id FROM app.accounts ch JOIN sub ON ch.parent_id = sub.id WHERE ch.company_id = c
  )
  SELECT coalesce(sum(l.amount), 0) INTO v_open
  FROM app.journal_lines l
  JOIN sub ON sub.id = l.account_id
  WHERE l.company_id = c AND l.book = 'main'
    AND p_from IS NOT NULL AND l.entry_date < v_from
    AND (p_branch IS NULL OR l.branch_id = p_branch)
    AND (p_cost_center IS NULL OR l.cost_center_id = p_cost_center);

  RETURN QUERY
  WITH RECURSIVE sub AS (
    SELECT a.id FROM app.accounts a WHERE a.company_id = c AND a.id = p_account
    UNION ALL
    SELECT ch.id FROM app.accounts ch JOIN sub ON ch.parent_id = sub.id WHERE ch.company_id = c
  ),
  posted_rows AS (
    SELECT
      l.id, l.entry_id, e.no AS entry_no, l.entry_date, true AS is_posted,
      l.account_id, a.code AS account_code, a.name AS account_name,
      ca.id AS counter_account_id, ca.code AS counter_code, ca.name AS counter_name,
      CASE WHEN l.amount > 0 THEN l.amount ELSE 0 END::numeric(18,3) AS debit,
      CASE WHEN l.amount < 0 THEN -l.amount ELSE 0 END::numeric(18,3) AS credit,
      l.amount AS signed_amount,
      coalesce(l.memo, e.description, '') AS description,
      e.source_type,
      l.cost_center_id
    FROM app.journal_lines l
    JOIN sub ON sub.id = l.account_id
    JOIN app.accounts a ON a.company_id = c AND a.id = l.account_id
    JOIN app.journal_entries e ON e.company_id = c AND e.id = l.entry_id
    LEFT JOIN LATERAL (
      SELECT oa.id, oa.code, oa.name
      FROM app.journal_lines ol
      JOIN app.accounts oa ON oa.company_id = c AND oa.id = ol.account_id
      WHERE ol.company_id = c AND ol.entry_id = l.entry_id AND ol.line_no <> l.line_no
      ORDER BY abs(ol.amount) DESC LIMIT 1
    ) ca ON true
    WHERE l.company_id = c AND l.book = 'main'
      AND l.entry_date >= v_from AND l.entry_date <= v_to
      AND (p_branch IS NULL OR l.branch_id = p_branch)
      AND (p_cost_center IS NULL OR l.cost_center_id = p_cost_center)
      AND (p_counter_account IS NULL OR ca.id = p_counter_account)
      AND (v_q IS NULL
        OR app_private.norm_search(coalesce(l.memo, '')) LIKE '%' || v_q || '%'
        OR app_private.norm_search(coalesce(e.description, '')) LIKE '%' || v_q || '%'
        OR app_private.norm_search(a.name) LIKE '%' || v_q || '%')
  ),
  draft_rows AS (
    SELECT
      d.id, d.id AS entry_id, 0::bigint AS entry_no, d.doc_date AS entry_date, false AS is_posted,
      (ln ->> 'account')::uuid AS account_id, a.code AS account_code, a.name AS account_name,
      NULL::uuid AS counter_account_id, NULL::text AS counter_code, 'مسودة غير مرحّلة'::text AS counter_name,
      coalesce((ln ->> 'debit')::numeric(18,3), 0) AS debit,
      coalesce((ln ->> 'credit')::numeric(18,3), 0) AS credit,
      (coalesce((ln ->> 'debit')::numeric(18,3), 0) - coalesce((ln ->> 'credit')::numeric(18,3), 0))::numeric(18,3) AS signed_amount,
      coalesce(ln ->> 'memo', d.description, 'مسودة قيد') AS description,
      'draft'::text AS source_type,
      NULLIF(ln ->> 'cost_center', '')::uuid AS cost_center_id
    FROM app.journal_drafts d
    CROSS JOIN LATERAL jsonb_array_elements(d.lines) ln
    JOIN sub ON sub.id = (ln ->> 'account')::uuid
    JOIN app.accounts a ON a.company_id = c AND a.id = (ln ->> 'account')::uuid
    WHERE coalesce(p_include_unposted, false)
      AND d.company_id = c AND d.status <> 'posted'
      AND d.doc_date >= v_from AND d.doc_date <= v_to
      AND (p_branch IS NULL OR d.branch_id = p_branch)
      AND (v_q IS NULL
        OR app_private.norm_search(coalesce(ln ->> 'memo', '')) LIKE '%' || v_q || '%'
        OR app_private.norm_search(coalesce(d.description, '')) LIKE '%' || v_q || '%'
        OR app_private.norm_search(a.name) LIKE '%' || v_q || '%')
  ),
  all_rows AS (
    SELECT * FROM posted_rows
    UNION ALL
    SELECT * FROM draft_rows
  )
  SELECT
    r.id, r.entry_id, r.entry_no, r.entry_date, r.is_posted,
    r.account_id, r.account_code, r.account_name,
    r.counter_account_id, r.counter_code, r.counter_name,
    r.debit, r.credit, r.signed_amount,
    v_open,
    (v_open + sum(r.signed_amount) OVER (ORDER BY r.entry_date ASC, r.entry_no ASC, r.id ASC))::numeric(18,3) AS running,
    r.description, r.source_type, r.cost_center_id
  FROM all_rows r
  ORDER BY r.entry_date ASC, r.entry_no ASC, r.id ASC
  LIMIT 501;
END $$;

CREATE OR REPLACE FUNCTION app.report_journal_book(
  p_from date, p_to date, p_branch uuid, p_min_amount text, p_q text, p_after uuid
) RETURNS TABLE (
  id uuid, entry_id uuid, entry_no text, doc_date date, source_type text,
  account_code text, account_name text, description text,
  debit numeric(18,3), credit numeric(18,3), cost_center_name text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, date_trunc('month', current_date)::date);
  v_to date := coalesce(p_to, current_date);
  v_min numeric(18,3) := CASE WHEN p_min_amount ~ '^[0-9]+(\.[0-9]+)?$' THEN p_min_amount::numeric(18,3) ELSE 0 END;
  v_q text := NULLIF(app_private.norm_search(coalesce(p_q, '')), '');
BEGIN
  PERFORM app_private.require_any('reports.finance');
  RETURN QUERY
  SELECT
    app_private.new_id(),
    je.id,
    coalesce(je.year::text || '-' || je.no::text, 'JE'),
    je.entry_date,
    coalesce(je.source_type, je.kind, 'manual'),
    a.code,
    a.name,
    coalesce(jl.memo, je.description, ''),
    CASE WHEN jl.amount > 0 THEN jl.amount ELSE 0 END::numeric(18,3),
    CASE WHEN jl.amount < 0 THEN abs(jl.amount) ELSE 0 END::numeric(18,3),
    coalesce(cc.name, '')
  FROM app.journal_entries je
  JOIN app.journal_lines jl ON jl.company_id = c AND jl.entry_id = je.id
  JOIN app.accounts a ON a.company_id = c AND a.id = jl.account_id
  LEFT JOIN app.cost_centers cc ON cc.company_id = c AND cc.id = jl.cost_center_id
  WHERE je.company_id = c
    AND je.entry_date >= v_from AND je.entry_date <= v_to
    AND (p_branch IS NULL OR je.branch_id = p_branch)
    AND abs(jl.amount) >= v_min
    AND (v_q IS NULL
      OR app_private.norm_search(coalesce(jl.memo, je.description, '')) LIKE '%' || v_q || '%'
      OR app_private.norm_search(a.name) LIKE '%' || v_q || '%'
      OR app_private.norm_search(coalesce(a.code, '')) LIKE '%' || v_q || '%')
    AND (p_after IS NULL OR je.id > p_after)
  ORDER BY je.entry_date DESC, je.no DESC, jl.line_no ASC
  LIMIT 501;
END $$;
