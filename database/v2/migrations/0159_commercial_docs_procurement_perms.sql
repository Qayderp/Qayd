-- الدفعة 9 (الترحيل 0159):
-- فصل صلاحيات المستندات التجارية حسب نوع المستند:
--   - purchase_requisition -> تتطلب procurement.order (فقط، دون اشتراط sales.create)
--   - quotation / custom   -> تتطلب sales.create
-- مع الإبقاء على منع التعديل للشركات في حالة read_only (QDRON).
SET LOCAL ROLE qayd_owner;

-- 1) دالة مساعدة موحدة لفحص الصلاحية وحالة read_only حسب نوع المستند
CREATE OR REPLACE FUNCTION app_private.require_commercial_doc_actor(p_doc_type text, p_branch uuid) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
BEGIN
  IF EXISTS (SELECT 1 FROM app.companies x WHERE x.id = c AND x.status = 'read_only') THEN
    RAISE EXCEPTION 'read only' USING ERRCODE = 'QDRON';
  END IF;
  IF p_doc_type = 'purchase_requisition' THEN
    PERFORM app_private.require_actor('procurement.order', p_branch);
  ELSE
    PERFORM app_private.require_actor('sales.create', p_branch);
  END IF;
END $$;

-- 2) تفويض فحص الصلاحية لداخل الدوال في أوامر المستندات التجارية الثلاثة
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
UPDATE app.command_types
SET permission = NULL
WHERE type IN ('docs.save_commercial', 'docs.set_status', 'docs.convert_commercial')
  AND version = 1;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- 3) تحديث دوال التنفيذ لاستخدام require_commercial_doc_actor
CREATE OR REPLACE FUNCTION app_private.do_docs_save_commercial(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_type text := p ->> 'doc_type';
  v_pat text := coalesce(NULLIF(btrim(coalesce(p ->> 'pattern_name', '')), ''), 'قياسي');
  v_br uuid := (p ->> 'branch')::uuid;
  v_wh uuid := NULLIF(p ->> 'warehouse', '')::uuid;
  v_party uuid := NULLIF(p ->> 'party', '')::uuid;
  v_date date := app_private.date_arg(p ->> 'doc_date', 'doc_date');
  v_valid date := NULLIF(p ->> 'valid_until', '')::date;
  v_lines jsonb := coalesce(p -> 'lines', '[]'::jsonb);
  v_disc numeric(18,3) := coalesce((p ->> 'discount')::numeric(18,3), 0);
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  v_sub numeric(18,3) := 0;
  v_tot numeric(18,3) := 0;
  v_seq integer;
  v_prefix text;
  v_no text;
  v_id uuid := app_private.new_id();
BEGIN
  IF v_type NOT IN ('quotation', 'purchase_requisition', 'custom') THEN PERFORM app_private.invalid('doc_type'); END IF;
  PERFORM app_private.require_commercial_doc_actor(v_type, v_br);

  SELECT coalesce(sum(coalesce((x ->> 'qty')::numeric, 0) * coalesce((x ->> 'price')::numeric, 0)), 0)::numeric(18,3)
  INTO v_sub FROM jsonb_array_elements(v_lines) x;
  v_tot := GREATEST(0, v_sub - v_disc);

  SELECT count(*)::integer + 1 INTO v_seq FROM app.commercial_docs d WHERE d.company_id = c AND d.doc_type = v_type;
  v_prefix := CASE v_type WHEN 'quotation' THEN 'QT' WHEN 'purchase_requisition' THEN 'PR' ELSE 'DOC' END;
  v_no := v_prefix || '-' || extract(year FROM v_date)::text || '-' || lpad(v_seq::text, 4, '0');

  INSERT INTO app.commercial_docs (
    company_id, id, doc_type, pattern_name, doc_no, branch_id, warehouse_id, party_id,
    doc_date, valid_until, status, subtotal, discount, total, lines, notes, created_by
  ) VALUES (
    c, v_id, v_type, v_pat, v_no, v_br, v_wh, v_party,
    v_date, v_valid, 'draft', v_sub, v_disc, v_tot, v_lines, v_notes, app.user_id()
  );
  PERFORM app_private.record_company_event(c, app.user_id(), 'commercial_doc_saved', v_id);
  RETURN jsonb_build_object('type', 'commercial_doc', 'id', v_id, 'version', 1, 'doc_no', v_no);
END $$;

CREATE OR REPLACE FUNCTION app_private.do_docs_set_status(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'doc')::uuid;
  v_st text := p ->> 'status';
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  r app.commercial_docs;
BEGIN
  SELECT * INTO r FROM app.commercial_docs d WHERE d.company_id = c AND d.id = v_id FOR UPDATE;
  IF r.id IS NULL THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM app_private.require_commercial_doc_actor(r.doc_type, r.branch_id);
  IF v_st NOT IN ('draft', 'approved', 'converted', 'cancelled') THEN PERFORM app_private.invalid('status'); END IF;
  UPDATE app.commercial_docs d SET status = v_st, notes = coalesce(v_notes, d.notes), version = d.version + 1, updated_at = now()
  WHERE d.company_id = c AND d.id = v_id;
  PERFORM app_private.record_company_event(c, app.user_id(), 'commercial_doc_status', v_id);
  RETURN app_private.res('commercial_doc', v_id, r.version + 1);
END $$;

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

  PERFORM app_private.require_commercial_doc_actor(r.doc_type, r.branch_id);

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
