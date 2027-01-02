-- الترحيل 0170 (الدفعة 31):
-- 1. توليد label المتغير تلقائياً من قيم السمات (مثل «أسود / S») وتحديث المتغيرات القائمة (إلغاء «بلا اسم»).
-- 2. ترقية app.read_item لإرجاع الاسم المركّب دوماً كاحتياط إضافي.
-- 3. ترقية app.list_items لمنتقي الأصناف الشجري الاحترافي:
--    - إرجاع variants_list (كل متغير برمزه واسمه وسعره وباركوده ورصيده في المخزن وقيم سماته)
--    - إرجاع custom_fields (قيم الحقول المخصصة للأصناف)
--    - ترتيب البحث حسب الأهمية (تطابق الرمز/SKU/الباركود → بداية الاسم → احتواء) للأداء الدقيق مع آلاف الأصناف
--    - فلترة في قاعدة البيانات حسب قيمة السمة (p_attr_value) والحقل المخصص (p_field, p_field_q).
SET LOCAL ROLE qayd_owner;

-- 1. دالة مساعدة لبناء اسم المتغير تلقائياً من قيم السمات بترتيب خيارات الصنف
CREATE OR REPLACE FUNCTION app_private.build_variant_label(p_company uuid, p_product uuid, p_vals uuid[]) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_lbl text;
BEGIN
  IF p_vals IS NULL OR coalesce(cardinality(p_vals), 0) = 0 THEN
    RETURN NULL;
  END IF;
  SELECT string_agg(av.value, ' / ' ORDER BY coalesce(o.position, 999), av.position, av.value)
  INTO v_lbl
  FROM unnest(p_vals) AS u(val_id)
  JOIN app.attribute_values av ON av.company_id = p_company AND av.id = u.val_id
  LEFT JOIN app.product_options o ON o.company_id = p_company AND o.product_id = p_product AND o.definition_id = av.definition_id;
  RETURN left(nullif(btrim(v_lbl), ''), 120);
END $$;

-- 2. تحديث فوري لكل المتغيرات القائمة التي تركت بلا اسم (label IS NULL) ولها قيم سمات
UPDATE app.product_variants v
SET label = left(sub.lbl, 120)
FROM (
  SELECT vv.company_id, vv.variant_id,
    string_agg(av.value, ' / ' ORDER BY coalesce(o.position, 999), av.position, av.value) AS lbl
  FROM app.variant_values vv
  JOIN app.attribute_values av ON av.company_id = vv.company_id AND av.id = vv.value_id
  LEFT JOIN app.product_options o ON o.company_id = vv.company_id AND o.product_id = vv.product_id AND o.definition_id = vv.definition_id
  GROUP BY vv.company_id, vv.variant_id
) sub
WHERE v.company_id = sub.company_id
  AND v.id = sub.variant_id
  AND nullif(btrim(coalesce(v.label, '')), '') IS NULL
  AND nullif(btrim(coalesce(sub.lbl, '')), '') IS NOT NULL;

-- 3. تحديث add_variant لتوليد label تلقائياً من قيم السمات عند عدم تمريره (مطابق تماماً لـ 0169 + توليد v_label)
CREATE OR REPLACE FUNCTION app_private.add_variant(p_product uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v uuid := app_private.new_id();
  c uuid := app.company_id();
  vals uuid[];
  n_opts integer;
  combo text;
  v_sku text;
  v_label text;
  b text;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR (p - '{values,sku,label,price,barcodes}'::text[]) <> '{}'::jsonb
     OR jsonb_typeof(coalesce(p -> 'values', '[]')) <> 'array' OR jsonb_typeof(coalesce(p -> 'barcodes', '[]')) <> 'array' THEN
    PERFORM app_private.invalid('variants');
  END IF;
  SELECT coalesce(array_agg(x::uuid), '{}') INTO vals FROM jsonb_array_elements_text(coalesce(p -> 'values', '[]')) x;
  SELECT count(*) INTO n_opts FROM app.product_options o WHERE o.company_id = c AND o.product_id = p_product;
  SELECT string_agg(av.id::text, ',' ORDER BY o.position) INTO combo
  FROM unnest(vals) u (id)
  JOIN app.attribute_values av ON av.company_id = c AND av.id = u.id
  JOIN app.product_options o ON o.company_id = c AND o.product_id = p_product AND o.definition_id = av.definition_id
  HAVING count(*) = cardinality(vals) AND count(DISTINCT o.definition_id) = cardinality(vals);
  IF cardinality(vals) <> n_opts OR (n_opts > 0 AND combo IS NULL) THEN
    PERFORM app_private.invalid('variants');
  END IF;
  IF nullif(btrim(coalesce(p ->> 'sku', '')), '') IS NOT NULL THEN
    v_sku := app_private.code_arg(p ->> 'sku', 'sku');
  ELSE
    v_sku := app_private.auto_variant_sku(c, p_product, vals);
  END IF;
  v_label := nullif(btrim(coalesce(p ->> 'label', '')), '');
  IF v_label IS NULL AND cardinality(vals) > 0 THEN
    v_label := app_private.build_variant_label(c, p_product, vals);
  END IF;
  INSERT INTO app.product_variants (company_id, id, product_id, sku, label, price, combo_key)
  VALUES (c, v, p_product, v_sku, v_label, app_private.money_arg(p -> 'price', 'price'), coalesce(combo, ''));
  INSERT INTO app.variant_values (company_id, product_id, variant_id, definition_id, value_id)
  SELECT c, p_product, v, av.definition_id, av.id FROM unnest(vals) u (id) JOIN app.attribute_values av ON av.company_id = c AND av.id = u.id;
  FOR b IN SELECT jsonb_array_elements_text(coalesce(p -> 'barcodes', '[]')) LOOP
    INSERT INTO app.variant_barcodes (company_id, barcode, variant_id) VALUES (c, app_private.code_arg(b, 'barcode'), v);
  END LOOP;
  IF jsonb_array_length(coalesce(p -> 'barcodes', '[]')) = 0
     AND (SELECT x.kind FROM app.products x WHERE x.company_id = c AND x.id = p_product) <> 'service' THEN
    INSERT INTO app.variant_barcodes (company_id, barcode, variant_id) VALUES (c, app_private.internal_barcode(), v);
  END IF;
  RETURN v;
END $$;

-- 4. ترقية app.read_item لضمان عدم إرجاع label فارغاً لمتغير له قيم سمات
CREATE OR REPLACE FUNCTION app.read_item(p_product uuid)
RETURNS TABLE (id uuid, code text, name text, kind text, category_id uuid, category text, category_code text, brand_id uuid, brand text, base_unit text, price numeric, status text, tracking jsonb,
  variants jsonb, balances jsonb, version integer, base_unit_lock text, options jsonb, extras jsonb, fields jsonb, image_url text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  PERFORM app_private.require_any('catalog.view');
  RETURN QUERY SELECT p.id, p.code, p.name, p.kind, p.category_id, cat.name, cat.code, p.brand_id, br.name, p.base_unit, p.price, p.status,
    jsonb_build_object('kind', app_private.tracking_of(p), 'lot', p.track_lot, 'expiry', p.track_expiry, 'serial', p.track_serial, 'valuation', p.valuation),
    (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', v.id,
        'label', coalesce(
          nullif(btrim(v.label), ''),
          (SELECT string_agg(av.value, ' / ' ORDER BY coalesce(o.position, 999), av.position, av.value)
           FROM app.variant_values vv
           JOIN app.attribute_values av ON av.company_id = vv.company_id AND av.id = vv.value_id
           LEFT JOIN app.product_options o ON o.company_id = vv.company_id AND o.product_id = vv.product_id AND o.definition_id = vv.definition_id
           WHERE vv.company_id = c AND vv.variant_id = v.id)
        ),
        'sku', v.sku, 'price', coalesce(v.price, p.price), 'status', v.status,
        'values', (SELECT coalesce(jsonb_agg(vv.value_id ORDER BY o.position), '[]') FROM app.variant_values vv
          JOIN app.product_options o ON o.company_id = vv.company_id AND o.product_id = vv.product_id AND o.definition_id = vv.definition_id
          WHERE vv.company_id = c AND vv.variant_id = v.id),
        'units', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'unit', u.unit, 'factor', u.factor, 'price', u.price, 'parent', u.parent_unit_id,
            'contains', u.contains, 'buyDefault', u.buy_default, 'sellDefault', u.sell_default, 'canBuy', u.can_buy, 'canSell', u.can_sell) ORDER BY u.factor, u.position), '[]')
          FROM app.variant_units u WHERE u.company_id = c AND u.variant_id = v.id AND u.status = 'active'),
        'barcodes', (SELECT coalesce(jsonb_agg(jsonb_build_object('barcode', b.barcode, 'unit', b.unit_id, 'unitName', coalesce(u.unit, p.base_unit),
            'internal', b.barcode ~ '^200[0-9]{10}$') ORDER BY b.unit_id NULLS FIRST, b.created_at, b.barcode), '[]')
          FROM app.variant_barcodes b LEFT JOIN app.variant_units u ON u.company_id = b.company_id AND u.id = b.unit_id
          WHERE b.company_id = c AND b.variant_id = v.id AND (u.id IS NULL OR u.status = 'active'))) ORDER BY v.created_at, v.id), '[]')
     FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id),
    (SELECT coalesce(jsonb_agg(jsonb_build_object('warehouse', w.id, 'name', w.name, 'variant', s.variant_id, 'onHand', s.on_hand)
        || CASE WHEN app_private.can('inventory.adjust', NULL, w.id, NULL, app_private.activity_list(p.activity_id)) THEN jsonb_build_object('value', s.value) ELSE '{}' END
        ORDER BY w.code, s.variant_id), '[]')
     FROM app.stock_balances s JOIN app.product_variants v ON v.company_id = s.company_id AND v.id = s.variant_id
     JOIN app.warehouses w ON w.company_id = s.company_id AND w.id = s.warehouse_id
     WHERE s.company_id = c AND v.product_id = p.id AND app_private.can('inventory.view', NULL, w.id, NULL, app_private.activity_list(p.activity_id))),
    p.version,
    app_private.base_unit_lock(c, p.id),
    (SELECT coalesce(jsonb_agg(jsonb_build_object('definition', d.id, 'name', d.name,
        'values', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', av.id, 'value', av.value) ORDER BY av.position, av.value), '[]')
          FROM app.attribute_values av WHERE av.company_id = c AND av.definition_id = d.id)) ORDER BY o.position), '[]')
     FROM app.product_options o JOIN app.attribute_definitions d ON d.company_id = o.company_id AND d.id = o.definition_id
     WHERE o.company_id = c AND o.product_id = p.id),
    (SELECT coalesce(jsonb_agg(jsonb_build_object('value', e.value_id, 'extra', e.price_extra) ORDER BY e.value_id), '[]')
     FROM app.product_value_extras e WHERE e.company_id = c AND e.product_id = p.id),
    (SELECT coalesce(jsonb_agg(jsonb_build_object('field', fv.field_id, 'value', coalesce(to_jsonb(fv.value_text), to_jsonb(fv.value_number), to_jsonb(fv.value_date), to_jsonb(fv.value_bool)),
        'text', app_private.field_text(fv)) ORDER BY fv.field_id), '[]')
     FROM app.product_field_values fv WHERE fv.company_id = c AND fv.product_id = p.id),
    p.image_url
  FROM app.products p
  LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
  LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
  WHERE p.company_id = c AND p.id = p_product;
END $$;

-- 5. ترقية app.list_items لدعم شجرة المتغيرات والحقول المخصصة وترتيب البحث حسب الأهمية وفلترة السمات والحقول
DROP FUNCTION IF EXISTS app.list_items(text, text, text, text, uuid, text, integer, uuid);

CREATE FUNCTION app.list_items(
  p_q text,
  p_tracking text,
  p_category text,
  p_brand text,
  p_warehouse uuid,
  p_stock text,
  p_le integer,
  p_attr_value uuid,
  p_field uuid,
  p_field_q text,
  p_after uuid
)
RETURNS TABLE (
  id uuid, code text, name text, kind text, category_id uuid, category text, category_code text,
  brand_id uuid, brand text, base_unit text, price numeric, status text, tracking text,
  variants integer, barcode text, on_hand numeric, version integer, image_url text,
  variants_list jsonb, custom_fields jsonb
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  q text := nullif(app_private.norm_search(coalesce(p_q, '')), '');
  qc text := app_private.norm_code(nullif(btrim(p_q), ''));
  fq text := nullif(app_private.norm_search(coalesce(p_field_q, '')), '');
  v_exact_barcode boolean := false;
  v_after_rk integer := NULL;
BEGIN
  PERFORM app_private.require_any('catalog.view');
  IF p_warehouse IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.warehouses w WHERE w.company_id = c AND w.id = p_warehouse AND app_private.can('inventory.view', NULL, w.id)) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;

  -- حساب رتبة المؤشر p_after عند وجود بحث لضمان ترقيم زوجي (rk, p.id) بلا تكرار ولا فقدان
  IF p_after IS NOT NULL AND q IS NOT NULL THEN
    SELECT CASE
      WHEN app_private.norm_search(coalesce(p0.code, '')) = q THEN 0
      WHEN app_private.norm_search(p0.name) LIKE q || '%' THEN 1
      WHEN app_private.norm_search(coalesce(p0.code, '')) LIKE q || '%' THEN 2
      ELSE 3
    END INTO v_after_rk
    FROM app.products p0
    WHERE p0.company_id = c AND p0.id = p_after;
  END IF;

  -- مسار سريع للباركود الدقيق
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
        oh.qty AS on_hand_qty, p.version, p.image_url, p.activity_id, 0 AS rk
      FROM matched_ids m
      JOIN app.products p ON p.company_id = c AND p.id = m.product_id
      LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
      LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
      CROSS JOIN LATERAL (SELECT CASE WHEN p.kind <> 'service' THEN (SELECT coalesce(sum(s.on_hand), 0) FROM app.stock_balances s
          JOIN app.product_variants v ON v.company_id = s.company_id AND v.id = s.variant_id
          WHERE s.company_id = c AND v.product_id = p.id AND (p_warehouse IS NULL OR s.warehouse_id = p_warehouse)
            AND app_private.can('inventory.view', NULL, s.warehouse_id, NULL, app_private.activity_list(p.activity_id))) END AS qty) oh
      WHERE (p_after IS NULL
          OR (v_after_rk IS NULL AND p.id > p_after)
          OR (v_after_rk IS NOT NULL AND (
            CASE
              WHEN app_private.norm_search(coalesce(p.code, '')) = q THEN 0
              WHEN app_private.norm_search(p.name) LIKE q || '%' THEN 1
              WHEN app_private.norm_search(coalesce(p.code, '')) LIKE q || '%' THEN 2
              ELSE 3
            END, p.id) > (v_after_rk, p_after)))
        AND (p_tracking IS NULL OR app_private.tracking_of(p) = p_tracking)
        AND (p_category IS NULL OR (p_category ~ '^[0-9]{1,20}$' AND cat.code LIKE p_category || '%'))
        AND (p_brand IS NULL OR (p_brand = 'none' AND p.brand_id IS NULL)
          OR (lower(p_brand) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND p.brand_id = CASE WHEN p_brand <> 'none' THEN lower(p_brand)::uuid END))
        AND (p_stock IS NULL OR (p_stock = 'in' AND oh.qty > 0) OR (p_stock = 'out' AND oh.qty = 0) OR (p_stock = 'le' AND oh.qty <= coalesce(p_le, 0)))
        AND (p_attr_value IS NULL OR EXISTS (SELECT 1 FROM app.variant_values vv JOIN app.product_variants v2 ON v2.company_id = vv.company_id AND v2.id = vv.variant_id WHERE vv.company_id = c AND vv.product_id = p.id AND vv.value_id = p_attr_value AND v2.status = 'active'))
        AND (p_field IS NULL OR EXISTS (SELECT 1 FROM app.product_field_values fv WHERE fv.company_id = c AND fv.product_id = p.id AND fv.field_id = p_field AND (fq IS NULL OR app_private.norm_search(coalesce(app_private.field_text(fv), '')) LIKE '%' || fq || '%')))
      ORDER BY p.id LIMIT 101
    )
    SELECT pg.id, pg.code, pg.name, pg.kind, pg.category_id, pg.category_name, pg.category_code, pg.brand_id, pg.brand_name,
      pg.base_unit, pg.price, pg.status, pg.tracking_val,
      (SELECT count(*)::integer FROM app.product_variants v WHERE v.company_id = c AND v.product_id = pg.id AND v.status = 'active'),
      (SELECT b.barcode FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
        WHERE b.company_id = c AND v.product_id = pg.id ORDER BY b.unit_id NULLS FIRST, v.id, b.created_at, b.barcode LIMIT 1),
      pg.on_hand_qty, pg.version, pg.image_url,
      (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', v.id,
        'sku', v.sku,
        'label', coalesce(nullif(btrim(v.label), ''), (SELECT string_agg(av.value, ' / ' ORDER BY coalesce(o.position, 999), av.position, av.value)
          FROM app.variant_values vv JOIN app.attribute_values av ON av.company_id = vv.company_id AND av.id = vv.value_id
          LEFT JOIN app.product_options o ON o.company_id = vv.company_id AND o.product_id = vv.product_id AND o.definition_id = vv.definition_id
          WHERE vv.company_id = c AND vv.variant_id = v.id)),
        'price', coalesce(v.price, pg.price),
        'barcode', (SELECT b2.barcode FROM app.variant_barcodes b2 WHERE b2.company_id = c AND b2.variant_id = v.id ORDER BY b2.unit_id NULLS FIRST, b2.created_at, b2.barcode LIMIT 1),
        'on_hand', CASE WHEN pg.kind <> 'service' THEN (SELECT coalesce(sum(s2.on_hand), 0) FROM app.stock_balances s2 WHERE s2.company_id = c AND s2.variant_id = v.id AND (p_warehouse IS NULL OR s2.warehouse_id = p_warehouse) AND app_private.can('inventory.view', NULL, s2.warehouse_id, NULL, app_private.activity_list(pg.activity_id))) ELSE NULL END,
        'values', (SELECT coalesce(jsonb_agg(vv2.value_id), '[]') FROM app.variant_values vv2 WHERE vv2.company_id = c AND vv2.variant_id = v.id)
      ) ORDER BY v.created_at, v.id), '[]')
       FROM app.product_variants v WHERE v.company_id = c AND v.product_id = pg.id AND v.status = 'active'),
      (SELECT coalesce(jsonb_object_agg(fv.field_id::text, app_private.field_text(fv)), '{}'::jsonb)
       FROM app.product_field_values fv WHERE fv.company_id = c AND fv.product_id = pg.id AND nullif(btrim(coalesce(app_private.field_text(fv), '')), '') IS NOT NULL)
    FROM paged pg
    ORDER BY pg.rk, pg.id;
    RETURN;
  END IF;

  -- مسار سريع لفلتر stock=in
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
        ist.qty AS on_hand_qty, p.version, p.image_url, p.activity_id,
        CASE
          WHEN q IS NULL THEN 0
          WHEN app_private.norm_search(coalesce(p.code, '')) = q THEN 0
          WHEN app_private.norm_search(p.name) LIKE q || '%' THEN 1
          WHEN app_private.norm_search(coalesce(p.code, '')) LIKE q || '%' THEN 2
          ELSE 3
        END AS rk
      FROM in_stock ist
      JOIN app.products p ON p.company_id = c AND p.id = ist.product_id
      LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
      LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
      WHERE (p_after IS NULL OR p.id > p_after)
        AND (p_tracking IS NULL OR app_private.tracking_of(p) = p_tracking)
        AND (p_category IS NULL OR (p_category ~ '^[0-9]{1,20}$' AND cat.code LIKE p_category || '%'))
        AND (p_brand IS NULL OR (p_brand = 'none' AND p.brand_id IS NULL)
          OR (lower(p_brand) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND p.brand_id = CASE WHEN p_brand <> 'none' THEN lower(p_brand)::uuid END))
        AND (p_attr_value IS NULL OR EXISTS (SELECT 1 FROM app.variant_values vv JOIN app.product_variants v2 ON v2.company_id = vv.company_id AND v2.id = vv.variant_id WHERE vv.company_id = c AND vv.product_id = p.id AND vv.value_id = p_attr_value AND v2.status = 'active'))
        AND (p_field IS NULL OR EXISTS (SELECT 1 FROM app.product_field_values fv WHERE fv.company_id = c AND fv.product_id = p.id AND fv.field_id = p_field AND (fq IS NULL OR app_private.norm_search(coalesce(app_private.field_text(fv), '')) LIKE '%' || fq || '%')))
        AND (q IS NULL
          OR app_private.norm_search(p.name) LIKE '%' || q || '%'
          OR app_private.norm_search(coalesce(p.code, '')) LIKE '%' || q || '%'
          OR EXISTS (SELECT 1 FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
                     WHERE b.company_id = c AND b.barcode = qc AND v.product_id = p.id)
          OR EXISTS (SELECT 1 FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id
                     AND (v.sku = qc OR app_private.norm_search(coalesce(v.sku, '')) LIKE '%' || q || '%'
                          OR app_private.norm_search(coalesce(v.label, '')) LIKE '%' || q || '%')))
      ORDER BY rk, p.id LIMIT 101
    )
    SELECT pg.id, pg.code, pg.name, pg.kind, pg.category_id, pg.category_name, pg.category_code, pg.brand_id, pg.brand_name,
      pg.base_unit, pg.price, pg.status, pg.tracking_val,
      (SELECT count(*)::integer FROM app.product_variants v WHERE v.company_id = c AND v.product_id = pg.id AND v.status = 'active'),
      (SELECT b.barcode FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
        WHERE b.company_id = c AND v.product_id = pg.id ORDER BY b.unit_id NULLS FIRST, v.id, b.created_at, b.barcode LIMIT 1),
      pg.on_hand_qty, pg.version, pg.image_url,
      (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', v.id,
        'sku', v.sku,
        'label', coalesce(nullif(btrim(v.label), ''), (SELECT string_agg(av.value, ' / ' ORDER BY coalesce(o.position, 999), av.position, av.value)
          FROM app.variant_values vv JOIN app.attribute_values av ON av.company_id = vv.company_id AND av.id = vv.value_id
          LEFT JOIN app.product_options o ON o.company_id = vv.company_id AND o.product_id = vv.product_id AND o.definition_id = vv.definition_id
          WHERE vv.company_id = c AND vv.variant_id = v.id)),
        'price', coalesce(v.price, pg.price),
        'barcode', (SELECT b2.barcode FROM app.variant_barcodes b2 WHERE b2.company_id = c AND b2.variant_id = v.id ORDER BY b2.unit_id NULLS FIRST, b2.created_at, b2.barcode LIMIT 1),
        'on_hand', CASE WHEN pg.kind <> 'service' THEN (SELECT coalesce(sum(s2.on_hand), 0) FROM app.stock_balances s2 WHERE s2.company_id = c AND s2.variant_id = v.id AND (p_warehouse IS NULL OR s2.warehouse_id = p_warehouse) AND app_private.can('inventory.view', NULL, s2.warehouse_id, NULL, app_private.activity_list(pg.activity_id))) ELSE NULL END,
        'values', (SELECT coalesce(jsonb_agg(vv2.value_id), '[]') FROM app.variant_values vv2 WHERE vv2.company_id = c AND vv2.variant_id = v.id)
      ) ORDER BY v.created_at, v.id), '[]')
       FROM app.product_variants v WHERE v.company_id = c AND v.product_id = pg.id AND v.status = 'active'),
      (SELECT coalesce(jsonb_object_agg(fv.field_id::text, app_private.field_text(fv)), '{}'::jsonb)
       FROM app.product_field_values fv WHERE fv.company_id = c AND fv.product_id = pg.id AND nullif(btrim(coalesce(app_private.field_text(fv), '')), '') IS NOT NULL)
    FROM paged pg
    ORDER BY pg.rk, pg.id;
    RETURN;
  END IF;

  -- المسار العام
  RETURN QUERY
  WITH paged AS (
    SELECT p.id, p.code, p.name, p.kind, p.category_id, cat.name AS category_name, cat.code AS category_code,
      p.brand_id, br.name AS brand_name, p.base_unit, p.price, p.status, app_private.tracking_of(p) AS tracking_val,
      oh.qty AS on_hand_qty, p.version, p.image_url, p.activity_id,
      CASE
        WHEN q IS NULL THEN 0
        WHEN app_private.norm_search(coalesce(p.code, '')) = q THEN 0
        WHEN app_private.norm_search(p.name) LIKE q || '%' THEN 1
        WHEN app_private.norm_search(coalesce(p.code, '')) LIKE q || '%' THEN 2
        ELSE 3
      END AS rk
    FROM app.products p
    LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
    LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
    CROSS JOIN LATERAL (SELECT CASE WHEN p.kind <> 'service' THEN (SELECT coalesce(sum(s.on_hand), 0) FROM app.stock_balances s
        JOIN app.product_variants v ON v.company_id = s.company_id AND v.id = s.variant_id
        WHERE s.company_id = c AND v.product_id = p.id AND (p_warehouse IS NULL OR s.warehouse_id = p_warehouse)
          AND app_private.can('inventory.view', NULL, s.warehouse_id, NULL, app_private.activity_list(p.activity_id))) END AS qty) oh
    WHERE p.company_id = c
      AND (p_after IS NULL
        OR (v_after_rk IS NULL AND p.id > p_after)
        OR (v_after_rk IS NOT NULL AND (
          CASE
            WHEN app_private.norm_search(coalesce(p.code, '')) = q THEN 0
            WHEN app_private.norm_search(p.name) LIKE q || '%' THEN 1
            WHEN app_private.norm_search(coalesce(p.code, '')) LIKE q || '%' THEN 2
            ELSE 3
          END, p.id) > (v_after_rk, p_after)))
      AND (p_tracking IS NULL OR app_private.tracking_of(p) = p_tracking)
      AND (p_category IS NULL OR (p_category ~ '^[0-9]{1,20}$' AND cat.code LIKE p_category || '%'))
      AND (p_brand IS NULL OR (p_brand = 'none' AND p.brand_id IS NULL)
        OR (lower(p_brand) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND p.brand_id = CASE WHEN p_brand <> 'none' THEN lower(p_brand)::uuid END))
      AND (p_stock IS NULL OR (p_stock = 'out' AND oh.qty = 0) OR (p_stock = 'le' AND oh.qty <= coalesce(p_le, 0)))
      AND (p_attr_value IS NULL OR EXISTS (SELECT 1 FROM app.variant_values vv JOIN app.product_variants v2 ON v2.company_id = vv.company_id AND v2.id = vv.variant_id WHERE vv.company_id = c AND vv.product_id = p.id AND vv.value_id = p_attr_value AND v2.status = 'active'))
      AND (p_field IS NULL OR EXISTS (SELECT 1 FROM app.product_field_values fv WHERE fv.company_id = c AND fv.product_id = p.id AND fv.field_id = p_field AND (fq IS NULL OR app_private.norm_search(coalesce(app_private.field_text(fv), '')) LIKE '%' || fq || '%')))
      AND (q IS NULL
        OR app_private.norm_search(p.name) LIKE '%' || q || '%'
        OR app_private.norm_search(coalesce(p.code, '')) LIKE '%' || q || '%'
        OR EXISTS (SELECT 1 FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
                   WHERE b.company_id = c AND b.barcode = qc AND v.product_id = p.id)
        OR EXISTS (SELECT 1 FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id
                   AND (v.sku = qc OR app_private.norm_search(coalesce(v.sku, '')) LIKE '%' || q || '%'
                        OR app_private.norm_search(coalesce(v.label, '')) LIKE '%' || q || '%')))
    ORDER BY rk, p.id LIMIT 101
  )
  SELECT pg.id, pg.code, pg.name, pg.kind, pg.category_id, pg.category_name, pg.category_code, pg.brand_id, pg.brand_name,
    pg.base_unit, pg.price, pg.status, pg.tracking_val,
    (SELECT count(*)::integer FROM app.product_variants v WHERE v.company_id = c AND v.product_id = pg.id AND v.status = 'active'),
    (SELECT b.barcode FROM app.variant_barcodes b JOIN app.product_variants v ON v.company_id = b.company_id AND v.id = b.variant_id
      WHERE b.company_id = c AND v.product_id = pg.id ORDER BY b.unit_id NULLS FIRST, v.id, b.created_at, b.barcode LIMIT 1),
    pg.on_hand_qty, pg.version, pg.image_url,
    (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', v.id,
      'sku', v.sku,
      'label', coalesce(nullif(btrim(v.label), ''), (SELECT string_agg(av.value, ' / ' ORDER BY coalesce(o.position, 999), av.position, av.value)
        FROM app.variant_values vv JOIN app.attribute_values av ON av.company_id = vv.company_id AND av.id = vv.value_id
        LEFT JOIN app.product_options o ON o.company_id = vv.company_id AND o.product_id = vv.product_id AND o.definition_id = vv.definition_id
        WHERE vv.company_id = c AND vv.variant_id = v.id)),
      'price', coalesce(v.price, pg.price),
      'barcode', (SELECT b2.barcode FROM app.variant_barcodes b2 WHERE b2.company_id = c AND b2.variant_id = v.id ORDER BY b2.unit_id NULLS FIRST, b2.created_at, b2.barcode LIMIT 1),
      'on_hand', CASE WHEN pg.kind <> 'service' THEN (SELECT coalesce(sum(s2.on_hand), 0) FROM app.stock_balances s2 WHERE s2.company_id = c AND s2.variant_id = v.id AND (p_warehouse IS NULL OR s2.warehouse_id = p_warehouse) AND app_private.can('inventory.view', NULL, s2.warehouse_id, NULL, app_private.activity_list(pg.activity_id))) ELSE NULL END,
      'values', (SELECT coalesce(jsonb_agg(vv2.value_id), '[]') FROM app.variant_values vv2 WHERE vv2.company_id = c AND vv2.variant_id = v.id)
    ) ORDER BY v.created_at, v.id), '[]')
     FROM app.product_variants v WHERE v.company_id = c AND v.product_id = pg.id AND v.status = 'active'),
    (SELECT coalesce(jsonb_object_agg(fv.field_id::text, app_private.field_text(fv)), '{}'::jsonb)
     FROM app.product_field_values fv WHERE fv.company_id = c AND fv.product_id = pg.id AND nullif(btrim(coalesce(app_private.field_text(fv), '')), '') IS NOT NULL)
  FROM paged pg
  ORDER BY pg.rk, pg.id;
END $$;

GRANT EXECUTE ON FUNCTION app.list_items(text, text, text, text, uuid, text, integer, uuid, uuid, text, uuid) TO qayd_app;
