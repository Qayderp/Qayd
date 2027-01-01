-- الدفعة 7 (الترحيل 0158):
-- 1) أمر التحويل الذرّي للمستندات التجارية (docs.convert_commercial) داخل معاملة PostgreSQL واحدة
--    ينشئ مسودة فاتورة بيع (sales.save) أو أمر شراء (po.save) ويحدّث حالة المستند إلى converted ذرياً.
-- 2) دالة قراءة المتغيرات النشطة دفعة واحدة (app.list_variants) لإزالة N+1 في commercial-docs وbom وinventory-reports.
-- 3) دالة قراءة شحنات التجهيز للمندوب دفعة واحدة (app.list_packing_shipments) لإزالة N+1 في كشف التسليم بـ orders.js.
SET LOCAL ROLE qayd_owner;

-- =============================================================================
-- 1) ربط المستند التجاري بالمستند الناتج بعد التحويل
-- =============================================================================
ALTER TABLE app.commercial_docs
  ADD COLUMN IF NOT EXISTS converted_type text
    CHECK (converted_type IS NULL OR converted_type IN ('sales_invoice', 'purchase_order')),
  ADD COLUMN IF NOT EXISTS converted_id uuid;

CREATE INDEX IF NOT EXISTS commercial_docs_converted_idx
  ON app.commercial_docs (company_id, converted_id)
  WHERE converted_id IS NOT NULL;

-- =============================================================================
-- 2) تسجيل أمر التحويل الذرّي docs.convert_commercial في app.command_types
-- =============================================================================
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (
  type, version, scope, handler, permission, scope_source, risk,
  requires_reason, needs_version, locks_company, max_lines, payload_keys,
  audited, audit_kind, audit_key, audit_fields
) VALUES (
  'docs.convert_commercial', 1, 'company', 'do_docs_convert_commercial', 'sales.create', 'entity', 'normal',
  false, false, false, 1, '{doc,branch,warehouse,date,notes}',
  true, NULL, NULL, '{}'
)
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- =============================================================================
-- 3) دالة تنفيذ التحويل الذرّي للمستندات التجارية
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.do_docs_convert_commercial(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'doc')::uuid;
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  v_branch uuid;
  v_wh uuid;
  v_date date;
  v_conv_lines jsonb;
  v_payload jsonb;
  v_target jsonb;
  v_target_type text;
  v_target_id uuid;
  r app.commercial_docs;
BEGIN
  SELECT * INTO r FROM app.commercial_docs d WHERE d.company_id = c AND d.id = v_id FOR UPDATE;
  IF r.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;

  PERFORM app_private.require_actor('sales.create', r.branch_id);

  IF r.status = 'converted' THEN
    RAISE EXCEPTION 'already converted' USING ERRCODE = 'QDSTA', DETAIL = 'ALREADY_CONVERTED';
  END IF;
  IF r.status <> 'approved' THEN
    RAISE EXCEPTION 'doc is %', r.status USING ERRCODE = 'QDSTA', DETAIL = 'NOT_APPROVED';
  END IF;

  v_branch := coalesce(r.branch_id, NULLIF(p ->> 'branch', '')::uuid);
  v_wh := coalesce(r.warehouse_id, NULLIF(p ->> 'warehouse', '')::uuid);
  v_date := coalesce(
    CASE WHEN NULLIF(p ->> 'date', '') IS NOT NULL THEN app_private.date_arg(p ->> 'date', 'date') END,
    (now() AT TIME ZONE 'Africa/Tripoli')::date
  );

  SELECT coalesce(jsonb_agg(
    CASE
      WHEN coalesce((x ->> 'price')::numeric, 0) > 0 THEN
        jsonb_build_object(
          'variant', (x ->> 'variant')::uuid,
          'qty', GREATEST(0.001, coalesce((x ->> 'qty')::numeric, 1)),
          'price', round((x ->> 'price')::numeric, 3)
        )
      ELSE
        jsonb_build_object(
          'variant', (x ->> 'variant')::uuid,
          'qty', GREATEST(0.001, coalesce((x ->> 'qty')::numeric, 1))
        )
    END
  ), '[]'::jsonb)
  INTO v_conv_lines
  FROM jsonb_array_elements(coalesce(r.lines, '[]'::jsonb)) x
  WHERE NULLIF(x ->> 'variant', '') IS NOT NULL;

  IF r.doc_type = 'quotation' THEN
    IF v_branch IS NULL OR v_wh IS NULL OR jsonb_array_length(v_conv_lines) = 0 THEN
      PERFORM app_private.invalid('lines');
    END IF;
    v_payload := jsonb_strip_nulls(jsonb_build_object(
      'branch', v_branch,
      'warehouse', v_wh,
      'customer', r.party_id,
      'date', to_char(v_date, 'YYYY-MM-DD'),
      'note', 'محوّل من عرض السعر ' || r.doc_no,
      'lines', v_conv_lines
    ));
    v_target := app_private.do_sales_save(p_op, v_payload, NULL);
    v_target_type := 'sales_invoice';
    v_target_id := (v_target ->> 'id')::uuid;
  ELSIF r.doc_type = 'purchase_requisition' THEN
    IF v_branch IS NULL OR v_wh IS NULL OR jsonb_array_length(v_conv_lines) = 0 THEN
      PERFORM app_private.invalid('lines');
    END IF;
    v_payload := jsonb_strip_nulls(jsonb_build_object(
      'branch', v_branch,
      'warehouse', v_wh,
      'supplier', r.party_id,
      'date', to_char(v_date, 'YYYY-MM-DD'),
      'note', 'محوّل من طلب الشراء ' || r.doc_no,
      'lines', v_conv_lines
    ));
    v_target := app_private.do_po_save(p_op, v_payload, NULL);
    v_target_type := 'purchase_order';
    v_target_id := (v_target ->> 'id')::uuid;
  END IF;

  UPDATE app.commercial_docs d
  SET status = 'converted',
      converted_type = v_target_type,
      converted_id = v_target_id,
      notes = coalesce(v_notes, d.notes),
      version = d.version + 1,
      updated_at = now()
  WHERE d.company_id = c AND d.id = v_id;

  PERFORM app_private.record_company_event(c, app.user_id(), 'commercial_doc_converted', v_id);

  RETURN jsonb_build_object(
    'type', 'commercial_doc',
    'id', v_id,
    'version', r.version + 1,
    'target_type', v_target_type,
    'target_id', v_target_id
  );
END $$;

-- =============================================================================
-- 4) قراءة المتغيرات النشطة دفعة واحدة بترقيم مفتاحي (إزالة Client N+1)
-- =============================================================================
CREATE INDEX IF NOT EXISTS product_variants_company_active_id_idx
  ON app.product_variants (company_id, id)
  WHERE status = 'active';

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
  q text := NULLIF(lower(btrim(coalesce(p_q, ''))), '');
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
      OR lower(pr.name) LIKE '%' || q || '%'
      OR lower(coalesce(pv.label, '')) LIKE '%' || q || '%'
      OR lower(coalesce(pv.sku, '')) LIKE '%' || q || '%'
      OR lower(coalesce(pr.code, '')) LIKE '%' || q || '%'
    )
  ORDER BY pv.id
  LIMIT 201;
END $$;
GRANT EXECUTE ON FUNCTION app.list_variants(text, uuid) TO qayd_app;

-- =============================================================================
-- 5) قراءة شحنات التجهيز للمندوب دفعة واحدة لكشف التسليم (إزالة Client N+1)
-- =============================================================================
CREATE INDEX IF NOT EXISTS shipments_courier_packing_idx
  ON app.shipments (company_id, courier_id, created_at, id)
  WHERE status IN ('created', 'packed');

CREATE OR REPLACE FUNCTION app.list_packing_shipments(p_courier uuid)
RETURNS TABLE (
  id uuid,
  status text,
  cod numeric,
  order_id uuid,
  order_number text,
  customer_name text,
  city_name text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
BEGIN
  IF NOT app_private.has_any_scope('{reservations.view,orders.view,shipments.deliver,shipments.dispatch}') THEN
    PERFORM app_private.require_any('shipments.dispatch');
  END IF;
  IF p_courier IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT
    s.id,
    s.status,
    s.cod_amount,
    r.id,
    app_private.document_number(r.branch_id, 'reservation', r.year, r.no),
    p.name,
    ct.name
  FROM app.shipments s
  JOIN app.reservations r ON r.company_id = s.company_id AND r.id = s.reservation_id
  LEFT JOIN app.parties p ON p.company_id = r.company_id AND p.id = r.customer_id
  LEFT JOIN app.cities ct ON ct.id = r.city_id
  WHERE s.company_id = c
    AND s.courier_id = p_courier
    AND s.status IN ('created', 'packed')
    AND r.stage = 'packing'
    AND app_private.orders_can_view(r.branch_id)
  ORDER BY s.created_at, s.id
  LIMIT 200;
END $$;
GRANT EXECUTE ON FUNCTION app.list_packing_shipments(uuid) TO qayd_app;
