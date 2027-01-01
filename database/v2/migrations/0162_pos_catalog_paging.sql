-- 0162_pos_catalog_paging.sql — الدفعة 15C:
-- إضافة ترقيم الصفحات (p_offset) إلى app.pos_catalog لتمكين مزامنة الكتالوج الكامل (آلاف الأصناف)
-- في خلفية شاشة نقطة البيع وتخزينه في IndexedDB للعمل الكامل دون إنترنت، مع الحفاظ التام على التوافق
-- مع الاستدعاءات السابقة (p_offset DEFAULT 0) ومنطق البحث العربي الموحّد من 0160_search_pro.sql.

SET LOCAL ROLE qayd_owner;

DROP FUNCTION IF EXISTS app.pos_catalog(text, uuid, integer);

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
        v.sku, v.plu, cat.name AS category, pr.base_unit, pr.image_url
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

REVOKE ALL ON FUNCTION app.pos_catalog(text, uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pos_catalog(text, uuid, integer, integer) TO qayd_app;
