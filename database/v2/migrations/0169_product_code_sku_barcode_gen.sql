-- الدفعة 30 (الترحيل 0169):
-- 1) استمداد رمز الصنف (app.products.code) من رمز الفئة بصيغة «رمز_الفئة-عدّاد» (مثل 001001-0001)
--    عبر عدّاد ذري لكل فئة يمنع أي تعارض مع رموز الفئات الشجرية أو الأصناف في الفئات الأب/الابن.
-- 2) توليد رمز المتغير (app.product_variants.sku) تلقائياً عند تركه فارغاً:
--    - صنف بسيط (بلا سمات): يرث رمز الصنف (001001-0001).
--    - صنف بمتغيرات: تركيبي باختصار قيمة السمة (attribute_values.code أو قيمة لاتينية قصيرة مثل XL/42)
--      مثل 001001-0001-BLK-XL، وإلا تسلسلي تلقائي 001001-0001-01، 001001-0001-02… مع ضمان الفرادة.
-- 3) إتاحة توليد باركود داخلي تلقائي (EAN-13 ببادئة 200) عند الطلب عبر الأمر catalog.add_barcode
--    عند تمرير barcode فارغاً أو محذوفاً، مع إرجاع الباركود المولَّد في النتيجة.
SET LOCAL ROLE qayd_owner;

-- 1. توسيع قيد صيغة رمز الصنف ليقبل الصيغة القديمة الرقمية والصيغة الجديدة «رمز_الفئة-عدّاد»
ALTER TABLE app.products DROP CONSTRAINT IF EXISTS products_code_check;
ALTER TABLE app.products ADD CONSTRAINT products_code_check
  CHECK (code ~ '^[0-9]{1,20}$' OR code ~ '^[0-9]{1,12}-[0-9]{1,8}$');

-- 2. حقل اختياري لاختصار قيمة السمة (مثل BLK للأسود، XL للمقاس) لتكوين SKU تركيبي
ALTER TABLE app.attribute_values ADD COLUMN IF NOT EXISTS code text
  CHECK (code ~ '^[A-Z0-9]{1,8}$');

-- 3. عدّاد ذري لأصناف الفئة بصيغة «رمز_الفئة-0001» (يتوسع تلقائياً بعد 9999 دون تعارض أبداً)
CREATE OR REPLACE FUNCTION app_private.next_category_product_code(p_company uuid, p_category uuid, p_cat_code text) RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v bigint;
BEGIN
  UPDATE app.code_counters c SET last_no = c.last_no + 1
  WHERE c.company_id = p_company AND c.entity = 'product' AND c.scope_id = p_category AND c.last_no < 99999999
  RETURNING c.last_no INTO v;
  IF v IS NULL THEN
    INSERT INTO app.code_counters (company_id, entity, scope_id, last_no)
    VALUES (p_company, 'product', p_category, 0)
    ON CONFLICT (company_id, entity, scope_id) DO NOTHING;
    UPDATE app.code_counters c SET last_no = c.last_no + 1
    WHERE c.company_id = p_company AND c.entity = 'product' AND c.scope_id = p_category AND c.last_no < 99999999
    RETURNING c.last_no INTO v;
    IF v IS NULL THEN
      RAISE EXCEPTION 'code level full' USING ERRCODE = 'QDFUL', DETAIL = 'product';
    END IF;
  END IF;
  RETURN p_cat_code || '-' || CASE WHEN v < 10000 THEN lpad(v::text, 4, '0') ELSE v::text END;
END $$;

-- 4. تحديث مشغّل الترقيم assign_code ليستمد رمز الصنف من فئته عند تحديد category_id
CREATE OR REPLACE FUNCTION app_private.assign_code() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  e text := TG_ARGV[0];
  zero constant uuid := '00000000-0000-0000-0000-000000000000';
  pid uuid;
  pcode text;
  scope uuid := zero;
  lvl smallint := 1;
  v text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.numbering_schemes s WHERE s.company_id = NEW.company_id AND s.entity = e) THEN
    NEW.code := coalesce(NEW.code, '0'); -- شركة غير موجودة: المفتاح الأجنبي يرفضه
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME IN ('accounts', 'cost_centers', 'categories') THEN
    pid := (to_jsonb(NEW) ->> 'parent_id')::uuid;
    IF pid IS NOT NULL THEN
      EXECUTE format('SELECT x.code FROM app.%I x WHERE x.company_id = $1 AND x.id = $2', TG_TABLE_NAME) INTO pcode USING NEW.company_id, pid;
      IF pcode IS NULL THEN
        NEW.code := coalesce(NEW.code, '0');
        RETURN NEW;
      END IF;
      scope := pid;
    END IF;
    lvl := CASE WHEN TG_TABLE_NAME = 'categories' THEN (to_jsonb(NEW) ->> 'depth')::smallint ELSE app_private.code_level(NEW.company_id, e, pcode) END;
  ELSIF TG_TABLE_NAME = 'dimension_values' THEN
    scope := (to_jsonb(NEW) ->> 'definition_id')::uuid;
  ELSIF TG_TABLE_NAME = 'products' THEN
    pid := (to_jsonb(NEW) ->> 'category_id')::uuid;
    IF pid IS NOT NULL THEN
      SELECT x.code INTO pcode FROM app.categories x WHERE x.company_id = NEW.company_id AND x.id = pid;
      IF pcode IS NULL THEN
        NEW.code := coalesce(NEW.code, '0'); -- فئة غير موجودة أو من شركة أخرى: المفتاح الأجنبي يرفضه
        RETURN NEW;
      END IF;
      IF NEW.code IS NOT NULL AND NEW.code !~ '^[0-9]+(-[0-9]+)?$' THEN
        RETURN NEW; -- رمز منقول من v1
      END IF;
      v := app_private.next_category_product_code(NEW.company_id, pid, pcode);
      IF NEW.code IS NOT NULL AND NEW.code <> v THEN
        RAISE EXCEPTION 'code % is not the next number %', NEW.code, v USING ERRCODE = 'QDVAL', DETAIL = 'code';
      END IF;
      NEW.code := v;
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.code IS NOT NULL AND NEW.code !~ '^[0-9]+$' THEN
    RETURN NEW; -- رمز منقول من v1
  END IF;
  v := app_private.next_code(NEW.company_id, e, scope, pcode, lvl);
  IF NEW.code IS NOT NULL AND NEW.code <> v THEN
    RAISE EXCEPTION 'code % is not the next number %', NEW.code, v USING ERRCODE = 'QDVAL', DETAIL = 'code';
  END IF;
  NEW.code := v;
  RETURN NEW;
END $$;

-- 5. توليد SKU تلقائي للمتغير: تركيبي باختصارات السمات إن توفرت، وإلا تسلسلي (-01/-02)، أو رمز الصنف للصنف البسيط
CREATE OR REPLACE FUNCTION app_private.auto_variant_sku(p_company uuid, p_product uuid, p_vals uuid[]) RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_pcode text;
  v_suffix text;
  v_missing integer;
  v_base text;
  v_cand text;
  v_seq integer;
BEGIN
  SELECT x.code INTO v_pcode FROM app.products x WHERE x.company_id = p_company AND x.id = p_product;
  IF v_pcode IS NULL THEN
    RETURN NULL;
  END IF;

  IF coalesce(cardinality(p_vals), 0) = 0 THEN
    v_base := left(v_pcode, 60);
    v_seq := 1;
  ELSE
    -- محاولة بناء رمز تركيبي من اختصارات القيم (av.code أو قيمة لاتينية قصيرة 1..6 مثل XL و42)
    SELECT
      string_agg(tok, '-' ORDER BY pos),
      count(*) FILTER (WHERE tok IS NULL)
    INTO v_suffix, v_missing
    FROM (
      SELECT
        o.position AS pos,
        coalesce(
          av.code,
          CASE WHEN av.value ~ '^[A-Za-z0-9]{1,6}$' THEN upper(av.value) ELSE NULL END
        ) AS tok
      FROM unnest(p_vals) u (id)
      JOIN app.attribute_values av ON av.company_id = p_company AND av.id = u.id
      JOIN app.product_options o ON o.company_id = p_company AND o.product_id = p_product AND o.definition_id = av.definition_id
    ) t;

    IF coalesce(v_missing, 1) = 0 AND v_suffix IS NOT NULL THEN
      v_base := left(v_pcode || '-' || v_suffix, 60);
      v_seq := 1;
    ELSE
      -- البديل التسلسلي التلقائي عند غياب اختصار لسمة عربية/طويلة: 001001-0001-01، 001001-0001-02…
      v_base := left(v_pcode, 56);
      SELECT count(*) + 1 INTO v_seq FROM app.product_variants x WHERE x.company_id = p_company AND x.product_id = p_product;
    END IF;
  END IF;

  IF v_seq = 1 AND (coalesce(cardinality(p_vals), 0) = 0 OR (coalesce(v_missing, 1) = 0 AND v_suffix IS NOT NULL)) THEN
    IF NOT EXISTS (SELECT 1 FROM app.product_variants x WHERE x.company_id = p_company AND lower(x.sku) = lower(v_base)) THEN
      RETURN v_base;
    END IF;
    v_seq := 2;
  END IF;

  LOOP
    v_cand := left(v_base, 56) || '-' || CASE WHEN v_seq < 100 THEN lpad(v_seq::text, 2, '0') ELSE v_seq::text END;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM app.product_variants x WHERE x.company_id = p_company AND lower(x.sku) = lower(v_cand));
    v_seq := v_seq + 1;
  END LOOP;
  RETURN v_cand;
END $$;

-- 6. تحديث add_variant لتوليد SKU تلقائياً عند تركه فارغاً
CREATE OR REPLACE FUNCTION app_private.add_variant(p_product uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v uuid := app_private.new_id();
  c uuid := app.company_id();
  vals uuid[];
  n_opts integer;
  combo text;
  v_sku text;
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
  INSERT INTO app.product_variants (company_id, id, product_id, sku, label, price, combo_key)
  VALUES (c, v, p_product, v_sku, nullif(btrim(p ->> 'label'), ''), app_private.money_arg(p -> 'price', 'price'), coalesce(combo, ''));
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

-- 7. تحديث do_catalog_add_barcode ليولّد باركوداً داخلياً 200 تلقائياً عند ترك barcode فارغاً
CREATE OR REPLACE FUNCTION app_private.do_catalog_add_barcode(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v uuid := (p ->> 'variant')::uuid;
  v_bc text;
BEGIN
  PERFORM app_private.guard_variant(v);
  IF nullif(btrim(coalesce(p ->> 'barcode', '')), '') IS NOT NULL THEN
    v_bc := app_private.code_arg(p ->> 'barcode', 'barcode');
  ELSE
    v_bc := app_private.internal_barcode();
  END IF;
  INSERT INTO app.variant_barcodes (company_id, barcode, variant_id, unit_id)
  VALUES (app.company_id(), v_bc, v, (p ->> 'unit')::uuid);
  PERFORM app_private.record_company_event(app.company_id(), app.user_id(), 'barcode_added', v);
  RETURN app_private.res('variant', v);
END $$;

-- 8. تحديث do_catalog_update_variant ليحافظ على sku المولّد تلقائياً عند عدم تمريره في الحمولة
CREATE OR REPLACE FUNCTION app_private.do_catalog_update_variant(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v uuid := (p ->> 'variant')::uuid;
  g record;
  cur integer;
BEGIN
  SELECT * INTO g FROM app_private.guard_variant(v);
  SELECT x.version INTO cur FROM app.product_variants x WHERE x.company_id = app.company_id() AND x.id = v FOR UPDATE;
  IF cur <> p_expected THEN
    RAISE EXCEPTION 'version conflict' USING ERRCODE = 'QDVER', DETAIL = cur::text;
  END IF;
  -- آخر متغير نشط لمنتج نشط لا يُعطَّل: عطّل المنتج نفسه
  IF p ->> 'status' = 'inactive' AND NOT EXISTS (SELECT 1 FROM app.product_variants x WHERE x.company_id = app.company_id() AND x.product_id = g.product_id AND x.status = 'active' AND x.id <> v)
     AND EXISTS (SELECT 1 FROM app.products x WHERE x.company_id = app.company_id() AND x.id = g.product_id AND x.status = 'active') THEN
    RAISE EXCEPTION 'last active variant' USING ERRCODE = 'QDSTA';
  END IF;
  UPDATE app.product_variants x SET
    sku = CASE WHEN p ? 'sku' THEN app_private.code_arg(p ->> 'sku', 'sku') ELSE x.sku END,
    label = nullif(btrim(p ->> 'label'), ''),
    price = app_private.money_arg(p -> 'price', 'price'),
    status = p ->> 'status'
  WHERE x.company_id = app.company_id() AND x.id = v;
  PERFORM app_private.record_company_event(app.company_id(), app.user_id(), 'variant_updated', v);
  RETURN app_private.res('variant', v, p_expected + 1);
END $$;
