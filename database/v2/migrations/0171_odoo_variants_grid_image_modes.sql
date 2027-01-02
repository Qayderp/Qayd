-- الترحيل 0171 (الدفعة 32 — ترقية نظام المتغيرات لمستوى Odoo 18):
-- 1. صورة مستقلة لكل متغير (product_variants.image_url) ترث صورة الصنف الأب عند عدم تعيينها + أمر catalog.set_variant_image.
-- 2. نمط إنشاء المتغيرات على مستوى السمة (attribute_definitions.creation_mode: instantly / dynamically / never) + أمر catalog.ensure_variant.
-- 3. Trigger لتحديث product_variants.label تلقائياً عند تعديل نص قيمة سمة في attribute_values.
-- 4. تحديث app.read_item وapp.list_items وapp.pos_catalog لإرجاع صورة المتغير (مع الوراثة) ونمط السمة.
SET LOCAL ROLE qayd_owner;

-- 1. عمود صورة المتغير المستقلة (نفس القيد الصارم لصور WebP)
ALTER TABLE app.product_variants
  ADD COLUMN IF NOT EXISTS image_url text
  CHECK (image_url IS NULL OR image_url ~ '^/api/v2/media/products/[0-9a-f-]{36}/[0-9a-f-]{36}-[0-9a-f]{16}\.webp$');

-- 2. نمط إنشاء المتغيرات على مستوى السمة (Odoo 18: instantly / dynamically / never)
ALTER TABLE app.attribute_definitions
  ADD COLUMN IF NOT EXISTS creation_mode text NOT NULL DEFAULT 'instantly'
  CHECK (creation_mode IN ('instantly', 'dynamically', 'never'));

-- السماح بتمرير creation_mode الاختياري في أمر catalog.define_attribute
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
UPDATE app.command_types
SET payload_keys = '{key,name,values,creation_mode}'
WHERE type = 'catalog.define_attribute' AND version = 1;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION app_private.do_catalog_define_attribute(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v uuid := app_private.new_id();
  v_mode text := coalesce(nullif(btrim(p ->> 'creation_mode'), ''), 'instantly');
BEGIN
  PERFORM app_private.require('catalog.manage');
  IF v_mode NOT IN ('instantly', 'dynamically', 'never') THEN
    PERFORM app_private.invalid('creation_mode');
  END IF;
  INSERT INTO app.attribute_definitions (company_id, id, key, name, creation_mode)
  VALUES (app.company_id(), v, p ->> 'key', p ->> 'name', v_mode);
  PERFORM app_private.add_values(v, p -> 'values');
  PERFORM app_private.record_company_event(app.company_id(), app.user_id(), 'attribute_defined', v);
  RETURN app_private.res('attribute_definition', v, 1);
END $$;

-- 3. دالة وأمر تعيين/إزالة صورة المتغير (catalog.set_variant_image)
CREATE OR REPLACE FUNCTION app_private.do_catalog_set_variant_image(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'variant')::uuid;
  v_url text := nullif(btrim(coalesce(p ->> 'image_url', '')), '');
  v_old text;
  v_ver integer;
BEGIN
  PERFORM app_private.guard_variant(v_id);
  IF v_url IS NOT NULL AND v_url !~ ('^/api/v2/media/products/' || c::text || '/' || v_id::text || '-[0-9a-f]{16}\.webp$') THEN
    PERFORM app_private.invalid('image_url');
  END IF;

  SELECT pv.image_url, pv.version INTO v_old, v_ver
  FROM app.product_variants pv
  WHERE pv.company_id = c AND pv.id = v_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;

  UPDATE app.product_variants pv
  SET image_url = v_url, updated_at = now()
  WHERE pv.company_id = c AND pv.id = v_id;

  PERFORM app_private.record_company_event(c, app.user_id(), 'variant_updated', v_id);
  RETURN jsonb_build_object('type', 'variant', 'id', v_id, 'version', v_ver, 'image_url', v_url, 'previous_image_url', v_old);
END $$;

ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (
  type, version, scope, handler, permission, scope_source, risk,
  requires_reason, needs_version, locks_company, max_lines, payload_keys,
  audited, audit_kind, audit_key, audit_fields, operator_ok
) VALUES (
  'catalog.set_variant_image', 1, 'company', 'do_catalog_set_variant_image',
  'catalog.manage', 'company', 'normal',
  false, false, false, 1, '{variant,image_url}',
  true, NULL, NULL, '{}', false
)
ON CONFLICT (type, version) DO UPDATE SET
  handler = EXCLUDED.handler,
  payload_keys = EXCLUDED.payload_keys;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- 4. دالة وأمر ضمان/توليد متغير ديناميكياً عند الطلب (catalog.ensure_variant)
CREATE OR REPLACE FUNCTION app_private.do_catalog_ensure_variant(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_product uuid := (p ->> 'product')::uuid;
  vals uuid[];
  n_opts integer;
  combo text;
  existing_id uuid;
  existing_ver integer;
  new_id uuid;
BEGIN
  PERFORM app_private.guard_product(v_product, NULL);

  SELECT coalesce(array_agg(x::uuid), '{}') INTO vals FROM jsonb_array_elements_text(coalesce(p -> 'values', '[]')) x;
  SELECT count(*) INTO n_opts FROM app.product_options o WHERE o.company_id = c AND o.product_id = v_product;
  IF cardinality(vals) <> n_opts THEN
    PERFORM app_private.invalid('values');
  END IF;

  IF cardinality(vals) > 0 THEN
    SELECT string_agg(av.id::text, ',' ORDER BY o.position) INTO combo
    FROM unnest(vals) u (id)
    JOIN app.attribute_values av ON av.company_id = c AND av.id = u.id
    JOIN app.product_options o ON o.company_id = c AND o.product_id = v_product AND o.definition_id = av.definition_id
    HAVING count(*) = cardinality(vals) AND count(DISTINCT o.definition_id) = cardinality(vals);
    IF combo IS NULL THEN
      PERFORM app_private.invalid('values');
    END IF;
  END IF;

  SELECT pv.id, pv.version INTO existing_id, existing_ver
  FROM app.product_variants pv
  WHERE pv.company_id = c AND pv.product_id = v_product AND pv.combo_key = coalesce(combo, '')
  LIMIT 1;

  IF existing_id IS NOT NULL THEN
    PERFORM app_private.record_company_event(c, app.user_id(), 'variant_updated', existing_id);
    RETURN app_private.res('variant', existing_id, existing_ver);
  END IF;

  new_id := app_private.add_variant(v_product, jsonb_build_object('values', coalesce(p -> 'values', '[]'::jsonb)));
  PERFORM app_private.record_company_event(c, app.user_id(), 'variant_updated', new_id);
  RETURN app_private.res('variant', new_id, 1);
END $$;

ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (
  type, version, scope, handler, permission, scope_source, risk,
  requires_reason, needs_version, locks_company, max_lines, payload_keys,
  audited, audit_kind, audit_key, audit_fields, operator_ok
) VALUES (
  'catalog.ensure_variant', 1, 'company', 'do_catalog_ensure_variant',
  'catalog.manage', 'company', 'normal',
  false, false, false, 20, '{product,values}',
  true, NULL, NULL, '{}', false
)
ON CONFLICT (type, version) DO UPDATE SET
  handler = EXCLUDED.handler,
  payload_keys = EXCLUDED.payload_keys;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- 5. Trigger لتحديث product_variants.label تلقائياً عند تغيير اسم قيمة سمة
CREATE OR REPLACE FUNCTION app_private.sync_variant_labels_on_attr_rename() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, app, pg_temp AS $$
BEGIN
  IF NEW.value IS DISTINCT FROM OLD.value THEN
    UPDATE app.product_variants pv
    SET label = left(sub.lbl, 120), updated_at = now()
    FROM (
      SELECT vv.variant_id,
        string_agg(av.value, ' / ' ORDER BY coalesce(o.position, 999), av.position, av.value) AS lbl
      FROM app.variant_values vv
      JOIN app.attribute_values av ON av.company_id = vv.company_id AND av.id = vv.value_id
      LEFT JOIN app.product_options o ON o.company_id = vv.company_id AND o.product_id = vv.product_id AND o.definition_id = vv.definition_id
      WHERE vv.company_id = NEW.company_id
        AND vv.variant_id IN (SELECT vv2.variant_id FROM app.variant_values vv2 WHERE vv2.company_id = NEW.company_id AND vv2.value_id = NEW.id)
      GROUP BY vv.variant_id
    ) sub
    WHERE pv.company_id = NEW.company_id AND pv.id = sub.variant_id
      AND nullif(btrim(coalesce(sub.lbl, '')), '') IS NOT NULL;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_sync_variant_labels_on_attr_rename ON app.attribute_values;
CREATE TRIGGER trg_sync_variant_labels_on_attr_rename
AFTER UPDATE OF value ON app.attribute_values
FOR EACH ROW EXECUTE FUNCTION app_private.sync_variant_labels_on_attr_rename();

-- 6. تحديث app.list_attributes لإرجاع creation_mode
DROP FUNCTION IF EXISTS app.list_attributes(uuid);
CREATE FUNCTION app.list_attributes(p_after uuid)
RETURNS TABLE (id uuid, key text, name text, "position" smallint, creation_mode text, "values" jsonb, version integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  PERFORM app_private.require_any('catalog.view');
  RETURN QUERY SELECT d.id, d.key, d.name, d.position, d.creation_mode,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'value', v.value) ORDER BY v.position, v.id), '[]')
     FROM app.attribute_values v WHERE v.company_id = c AND v.definition_id = d.id),
    d.version
  FROM app.attribute_definitions d
  WHERE d.company_id = c AND (p_after IS NULL OR d.id > p_after)
  ORDER BY d.id LIMIT 101;
END $$;
GRANT EXECUTE ON FUNCTION app.list_attributes(uuid) TO qayd_app;

-- 7. تحديث app.read_item لإرجاع image_url وown_image_url على كل متغير وcreation_mode على كل خيار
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
        'image_url', coalesce(v.image_url, p.image_url),
        'own_image_url', v.image_url,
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
    (SELECT coalesce(jsonb_agg(jsonb_build_object('definition', d.id, 'name', d.name, 'creation_mode', d.creation_mode,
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

-- 8. تحديث app.pos_catalog لإرجاع صورة المتغير المستقلة (مع وراثة صورة الأب)
CREATE OR REPLACE FUNCTION app.pos_catalog(
  p_query text DEFAULT NULL,
  p_register uuid DEFAULT NULL,
  p_limit integer DEFAULT 200,
  p_offset integer DEFAULT 0
)
RETURNS TABLE (
  variant_id uuid, product_id uuid, product_name text, variant_label text, sku text, barcode text, plu text,
  category text, base_unit text, price numeric, source text, units jsonb, on_hand numeric, groups uuid[], image_url text
)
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
  IF p_offset IS NULL OR p_offset < 0 OR p_offset > 100000 THEN
    PERFORM app_private.invalid('offset');
  END IF;

  IF q IS NULL THEN
    RETURN QUERY
    WITH paged AS (
      SELECT v.id AS variant_id, pr.id AS product_id, pr.name AS product_name, v.label AS variant_label,
        v.sku, v.plu, cat.name AS category, pr.base_unit, coalesce(v.image_url, pr.image_url) AS image_url
      FROM app.product_variants v
      JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id AND pr.status = 'active' AND pr.kind <> 'material'
      LEFT JOIN app.categories cat ON cat.company_id = pr.company_id AND cat.id = pr.category_id
      WHERE v.company_id = c AND v.status = 'active'
      ORDER BY pr.name, v.label NULLS FIRST, v.id
      LIMIT p_limit OFFSET p_offset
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
    ORDER BY p.product_name, p.variant_label NULLS FIRST, p.variant_id;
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
      SELECT m0.variant_id, min(m0.rank) AS best_rank
      FROM matched m0
      GROUP BY m0.variant_id
    ),
    paged AS (
      SELECT v.id AS variant_id, pr.id AS product_id, pr.name AS product_name, v.label AS variant_label,
        v.sku, v.plu, cat.name AS category, pr.base_unit, coalesce(v.image_url, pr.image_url) AS image_url, m.best_rank
      FROM dedup m
      JOIN app.product_variants v ON v.company_id = c AND v.id = m.variant_id AND v.status = 'active'
      JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id AND pr.status = 'active' AND pr.kind <> 'material'
      LEFT JOIN app.categories cat ON cat.company_id = pr.company_id AND cat.id = pr.category_id
      ORDER BY m.best_rank ASC, pr.name, v.label NULLS FIRST, v.id
      LIMIT p_limit OFFSET p_offset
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
    ORDER BY p.best_rank ASC, p.product_name, p.variant_label NULLS FIRST, p.variant_id;
  END IF;
END $$;

-- 9. تحديث app.list_items لإرجاع image_url لكل متغير داخل variants_list
CREATE OR REPLACE FUNCTION app.list_items(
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
        'image_url', coalesce(v.image_url, pg.image_url),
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
        'image_url', coalesce(v.image_url, pg.image_url),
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
        'image_url', coalesce(v.image_url, pg.image_url),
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
