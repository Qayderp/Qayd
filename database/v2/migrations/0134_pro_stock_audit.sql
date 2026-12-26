-- المسار الثاني (الترحيل 0134): جرد المخزون الاحترافي (Pro Stock Audit)
-- يوسّع جلسات الجرد بنطاق التصنيف (الجرد الدوري Cycle Count)، والمنطقة/الرف، والعنوان،
-- والعدّ التراكمي بالباركود (mode='add')، ورموز أسباب الفروق، وطلب إعادة العدّ (Dual-Control Recount)،
-- والأثر المالي للفروق حسب المتوسط المرجّح (IAS 2)، مع الحفاظ الكامل على الجرد الأعمى والتوافق مع كل الأوامر السابقة.
SET LOCAL ROLE qayd_owner;

-- 1) توسعة جدول جلسات الجرد app.count_sessions ------------------------------------------------
ALTER TABLE app.count_sessions
  DROP CONSTRAINT count_sessions_scope_check,
  ADD CONSTRAINT count_sessions_scope_check CHECK (scope IN ('warehouse', 'lines', 'category')),
  ADD COLUMN title text CHECK (title IS NULL OR (title = btrim(title) AND char_length(title) BETWEEN 1 AND 120)),
  ADD COLUMN audit_mode text NOT NULL DEFAULT 'standard' CHECK (audit_mode IN ('standard', 'blind', 'cycle', 'spot')),
  ADD COLUMN category_id uuid,
  ADD COLUMN zone_label text CHECK (zone_label IS NULL OR (zone_label = btrim(zone_label) AND char_length(zone_label) BETWEEN 1 AND 60)),
  ADD COLUMN notes text CHECK (notes IS NULL OR (notes = btrim(notes) AND char_length(notes) BETWEEN 1 AND 500)),
  ADD CONSTRAINT count_sessions_category_fkey FOREIGN KEY (company_id, category_id)
    REFERENCES app.categories (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT count_sessions_category_scope_check CHECK ((scope = 'category') = (category_id IS NOT NULL));

CREATE INDEX count_sessions_category_idx ON app.count_sessions (company_id, category_id) WHERE category_id IS NOT NULL;

-- 2) توسعة جدول سطور الجرد app.count_lines ----------------------------------------------------
ALTER TABLE app.count_lines
  ADD COLUMN unit_cost numeric(14,3) CHECK (unit_cost IS NULL OR unit_cost >= 0),
  ADD COLUMN reason_code text CHECK (reason_code IS NULL OR reason_code IN ('damage', 'expired', 'theft', 'data_entry', 'supplier_shortage', 'found', 'other')),
  ADD COLUMN line_note text CHECK (line_note IS NULL OR (line_note = btrim(line_note) AND char_length(line_note) BETWEEN 1 AND 240)),
  ADD COLUMN recount_requested boolean NOT NULL DEFAULT false,
  ADD COLUMN recount_count smallint NOT NULL DEFAULT 0 CHECK (recount_count >= 0);

CREATE INDEX count_lines_recount_idx ON app.count_lines (company_id, session_id) WHERE recount_requested;

-- 3) تحديث سجل الأوامر وإضافة أمر طلب إعادة العدّ --------------------------------------------
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
UPDATE app.command_types
SET payload_keys = '{warehouse,policy,scope,variants,category,title,audit_mode,zone_label,notes}'
WHERE type = 'counts.start' AND version = 1;

INSERT INTO app.command_types (
  type, version, scope, handler, permission, scope_source, risk,
  requires_reason, needs_version, locks_company, max_lines, payload_keys,
  audited, audit_kind, audit_key, audit_fields
) VALUES (
  'counts.request_recount', 1, 'company', 'do_counts_request_recount', 'audit.approve', 'entity', 'normal',
  false, false, false, 200, '{session,variants,note}',
  true, NULL, NULL, '{}'
);
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- 4) تحديث do_counts_start: دعم scope='category' وحقول التعريف وحفظ تكلفة الوحدة IAS 2 --------
CREATE OR REPLACE FUNCTION app_private.do_counts_start(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  w uuid := (p ->> 'warehouse')::uuid;
  pol text := p ->> 'policy';
  sc text := p ->> 'scope';
  vars jsonb := p -> 'variants';
  cat_id uuid := NULLIF(p ->> 'category', '')::uuid;
  v_title text := NULLIF(btrim(coalesce(p ->> 'title', '')), '');
  v_mode text := coalesce(NULLIF(p ->> 'audit_mode', ''), 'standard');
  v_zone text := NULLIF(btrim(coalesce(p ->> 'zone_label', '')), '');
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  wh app.warehouses;
  s_id uuid := app_private.new_id();
  y integer := app_private.company_year();
  acts uuid[] := '{}';
  cat_vars uuid[] := '{}';
BEGIN
  IF pol IS NULL OR pol NOT IN ('freeze', 'live') THEN
    PERFORM app_private.invalid('policy');
  END IF;
  IF sc IS NULL OR sc NOT IN ('warehouse', 'lines', 'category') THEN
    PERFORM app_private.invalid('scope');
  END IF;
  IF v_mode NOT IN ('standard', 'blind', 'cycle', 'spot') THEN
    PERFORM app_private.invalid('audit_mode');
  END IF;
  IF v_title IS NOT NULL AND char_length(v_title) > 120 THEN
    PERFORM app_private.invalid('title');
  END IF;
  IF v_zone IS NOT NULL AND char_length(v_zone) > 60 THEN
    PERFORM app_private.invalid('zone_label');
  END IF;
  IF v_notes IS NOT NULL AND char_length(v_notes) > 500 THEN
    PERFORM app_private.invalid('notes');
  END IF;

  SELECT * INTO wh FROM app.warehouses x WHERE x.company_id = c AND x.id = w;
  IF wh.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;

  IF sc = 'lines' THEN
    IF cat_id IS NOT NULL THEN PERFORM app_private.invalid('category'); END IF;
    IF jsonb_typeof(vars) IS DISTINCT FROM 'array' OR jsonb_array_length(vars) = 0 OR jsonb_array_length(vars) > 500 THEN
      PERFORM app_private.invalid('variants');
    END IF;
    IF (SELECT count(DISTINCT e #>> '{}') FROM jsonb_array_elements(vars) e) <> jsonb_array_length(vars) THEN
      PERFORM app_private.invalid('variants');
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(vars) e(v) LEFT JOIN app.product_variants pv ON pv.company_id = c AND pv.id = e.v::uuid WHERE pv.id IS NULL) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(vars) e(v) JOIN app.product_variants pv ON pv.company_id = c AND pv.id = e.v::uuid
         JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id WHERE pr.kind = 'service') THEN
      PERFORM app_private.invalid('variants');
    END IF;
    IF pol = 'live' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(vars) e(v) JOIN app.product_variants pv ON pv.company_id = c AND pv.id = e.v::uuid
         JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id WHERE pr.track_lot OR pr.track_serial) THEN
      RAISE EXCEPTION 'tracked variants are counted under freeze' USING ERRCODE = 'QDSTA', DETAIL = 'TRACKED_COUNT_NEEDS_FREEZE';
    END IF;
    SELECT ARRAY(SELECT DISTINCT pr.activity_id FROM jsonb_array_elements_text(vars) e(v)
      JOIN app.product_variants pv ON pv.company_id = c AND pv.id = e.v::uuid
      JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id WHERE pr.activity_id IS NOT NULL ORDER BY 1) INTO acts;
  ELSIF sc = 'category' THEN
    IF cat_id IS NULL THEN PERFORM app_private.invalid('category'); END IF;
    IF vars IS NOT NULL AND jsonb_typeof(vars) <> 'null' THEN PERFORM app_private.invalid('variants'); END IF;
    IF NOT EXISTS (SELECT 1 FROM app.categories cat WHERE cat.company_id = c AND cat.id = cat_id) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    SELECT ARRAY(
      SELECT pv.id FROM app.product_variants pv
      JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
      WHERE pv.company_id = c AND pv.status = 'active' AND pr.status = 'active'
        AND pr.kind <> 'service' AND pr.category_id = cat_id
      ORDER BY pv.id LIMIT 500
    ) INTO cat_vars;
    IF pol = 'live' AND EXISTS (
      SELECT 1 FROM app.product_variants pv JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
      WHERE pv.company_id = c AND pv.id = ANY (cat_vars) AND (pr.track_lot OR pr.track_serial)
    ) THEN
      RAISE EXCEPTION 'tracked variants are counted under freeze' USING ERRCODE = 'QDSTA', DETAIL = 'TRACKED_COUNT_NEEDS_FREEZE';
    END IF;
    SELECT ARRAY(SELECT DISTINCT pr.activity_id FROM app.product_variants pv
      JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
      WHERE pv.company_id = c AND pv.id = ANY (cat_vars) AND pr.activity_id IS NOT NULL ORDER BY 1) INTO acts;
  ELSE
    IF vars IS NOT NULL AND jsonb_typeof(vars) <> 'null' THEN
      PERFORM app_private.invalid('variants');
    END IF;
    IF cat_id IS NOT NULL THEN
      PERFORM app_private.invalid('category');
    END IF;
  END IF;

  PERFORM app_private.require('audit.count', NULL, w, NULL, acts);
  IF wh.status <> 'active' THEN
    RAISE EXCEPTION 'inactive warehouse' USING ERRCODE = 'QDSTA';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('stock:' || c::text || ':' || w::text, 0));

  IF EXISTS (SELECT 1 FROM app.count_sessions cs WHERE cs.company_id = c AND cs.warehouse_id = w AND cs.status = 'open') THEN
    RAISE EXCEPTION 'count session already open' USING ERRCODE = 'QDSTA', DETAIL = 'COUNT_OPEN';
  END IF;

  INSERT INTO app.count_sessions (
    company_id, id, warehouse_id, branch_id, year, no, policy, scope, status, started_by,
    title, audit_mode, category_id, zone_label, notes
  ) VALUES (
    c, s_id, w, wh.home_branch_id, y, app_private.next_document_no(wh.home_branch_id, 'count', y), pol, sc, 'open', app.user_id(),
    v_title, v_mode, cat_id, v_zone, v_notes
  );

  IF sc = 'warehouse' THEN
    INSERT INTO app.count_lines (company_id, session_id, variant_id, snapshot_qty, snapshot_seq, unit_cost)
    SELECT c, s_id, sb.variant_id, sb.on_hand, sb.seq,
      CASE WHEN sb.on_hand > 0 THEN round(sb.value / sb.on_hand, 3) ELSE 0 END
    FROM app.stock_balances sb
    WHERE sb.company_id = c AND sb.warehouse_id = w ORDER BY sb.variant_id;
  ELSIF sc = 'category' THEN
    IF cardinality(cat_vars) > 0 THEN
      INSERT INTO app.stock_balances (company_id, warehouse_id, variant_id)
      SELECT c, w, u FROM unnest(cat_vars) u ORDER BY 3 ON CONFLICT DO NOTHING;
      INSERT INTO app.count_lines (company_id, session_id, variant_id, snapshot_qty, snapshot_seq, unit_cost)
      SELECT c, s_id, sb.variant_id, sb.on_hand, sb.seq,
        CASE WHEN sb.on_hand > 0 THEN round(sb.value / sb.on_hand, 3) ELSE 0 END
      FROM app.stock_balances sb
      WHERE sb.company_id = c AND sb.warehouse_id = w AND sb.variant_id = ANY (cat_vars)
      ORDER BY sb.variant_id;
    END IF;
  ELSE
    INSERT INTO app.stock_balances (company_id, warehouse_id, variant_id)
    SELECT c, w, e.v::uuid FROM jsonb_array_elements_text(vars) e(v) ORDER BY 3 ON CONFLICT DO NOTHING;
    INSERT INTO app.count_lines (company_id, session_id, variant_id, snapshot_qty, snapshot_seq, unit_cost)
    SELECT c, s_id, sb.variant_id, sb.on_hand, sb.seq,
      CASE WHEN sb.on_hand > 0 THEN round(sb.value / sb.on_hand, 3) ELSE 0 END
    FROM app.stock_balances sb
    WHERE sb.company_id = c AND sb.warehouse_id = w AND sb.variant_id = ANY (ARRAY(SELECT e.v::uuid FROM jsonb_array_elements_text(vars) e(v)))
    ORDER BY sb.variant_id;
  END IF;

  IF pol = 'freeze' THEN
    INSERT INTO app.warehouse_freezes (company_id, warehouse_id, count_session_id) VALUES (c, w, s_id);
  END IF;

  PERFORM app_private.record_company_event(c, app.user_id(), 'count_started', s_id);
  RETURN app_private.res('count', s_id, 1);
END $$;

-- 5) تحديث do_counts_record: دعم mode='add' التراكمي، سبب الفرق، والملاحظة، وتصفير طلب إعادة العدّ -
CREATE OR REPLACE FUNCTION app_private.do_counts_record(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  cs app.count_sessions;
  x jsonb;
  v uuid;
  q numeric;
  cl app.count_lines;
  exp_q numeric;
  c_seq bigint;
  u_cost numeric;
  pr record;
  c_lots jsonb;
  c_units jsonb;
  rec_mode text;
  v_reason text;
  v_note text;
BEGIN
  IF jsonb_typeof(p -> 'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(p -> 'lines') = 0 OR jsonb_array_length(p -> 'lines') > 500 THEN
    PERFORM app_private.invalid('lines');
  END IF;
  IF (SELECT count(DISTINCT e ->> 'variant') FROM jsonb_array_elements(p -> 'lines') e) <> jsonb_array_length(p -> 'lines') THEN
    PERFORM app_private.invalid('lines');
  END IF;

  SELECT * INTO cs FROM app.count_sessions s WHERE s.company_id = c AND s.id = (p ->> 'session')::uuid FOR UPDATE;
  IF cs.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM app_private.require_stock('audit.count', cs.warehouse_id, p -> 'lines');
  IF cs.status <> 'open' THEN
    RAISE EXCEPTION 'count session is %', cs.status USING ERRCODE = 'QDSTA', DETAIL = 'INVALID_STATUS';
  END IF;

  FOR x IN SELECT jsonb_array_elements(p -> 'lines') LOOP
    IF jsonb_typeof(x) IS DISTINCT FROM 'object'
       OR (x - '{variant,qty,lots,units,mode,reason_code,note}'::text[]) <> '{}'::jsonb
       OR jsonb_typeof(x -> 'variant') IS DISTINCT FROM 'string'
       OR ((x ? 'qty')::int + (x ? 'lots')::int + (x ? 'units')::int) <> 1 THEN
      PERFORM app_private.invalid('lines');
    END IF;
    rec_mode := coalesce(NULLIF(x ->> 'mode', ''), 'set');
    IF rec_mode NOT IN ('set', 'add') THEN
      PERFORM app_private.invalid('lines');
    END IF;
    v_reason := NULLIF(x ->> 'reason_code', '');
    IF v_reason IS NOT NULL AND v_reason NOT IN ('damage', 'expired', 'theft', 'data_entry', 'supplier_shortage', 'found', 'other') THEN
      PERFORM app_private.invalid('lines');
    END IF;
    v_note := NULLIF(btrim(coalesce(x ->> 'note', '')), '');
    IF v_note IS NOT NULL AND char_length(v_note) > 240 THEN
      PERFORM app_private.invalid('lines');
    END IF;

    v := (x ->> 'variant')::uuid;
    SELECT p2.kind, p2.track_lot, p2.track_serial, p2.track_expiry INTO pr FROM app.product_variants pv
    JOIN app.products p2 ON p2.company_id = c AND p2.id = pv.product_id WHERE pv.company_id = c AND pv.id = v;
    IF pr.kind IS NULL THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    IF pr.kind = 'service' THEN
      PERFORM app_private.invalid('lines');
    END IF;

    SELECT * INTO cl FROM app.count_lines t WHERE t.company_id = c AND t.session_id = cs.id AND t.variant_id = v;
    IF cl.variant_id IS NULL THEN
      IF cs.scope = 'warehouse' THEN
        INSERT INTO app.count_lines (company_id, session_id, variant_id, snapshot_qty, snapshot_seq, unit_cost)
        VALUES (c, cs.id, v, 0, 0, 0) RETURNING * INTO cl;
      ELSE
        PERFORM app_private.invalid('lines');
      END IF;
    END IF;

    c_lots := NULL;
    c_units := NULL;
    IF pr.track_lot OR pr.track_serial THEN
      IF cs.policy <> 'freeze' THEN
        RAISE EXCEPTION 'tracked variants are counted under freeze' USING ERRCODE = 'QDSTA', DETAIL = 'TRACKED_COUNT_NEEDS_FREEZE';
      END IF;
      IF rec_mode = 'add' THEN PERFORM app_private.invalid('lines'); END IF;
      IF pr.track_serial THEN
        IF NOT x ? 'units' THEN PERFORM app_private.invalid('units'); END IF;
        c_units := app_private.count_units(c, v, cs.warehouse_id, x -> 'units');
        q := jsonb_array_length(c_units);
      ELSE
        IF NOT x ? 'lots' THEN PERFORM app_private.invalid('lots'); END IF;
        c_lots := app_private.count_lots(c, v, pr.track_expiry, x -> 'lots');
        q := coalesce((SELECT sum((e ->> 'qty')::numeric) FROM jsonb_array_elements(c_lots) e), 0);
      END IF;
    ELSE
      IF jsonb_typeof(x -> 'qty') IS DISTINCT FROM 'number' THEN
        PERFORM app_private.invalid('lines');
      END IF;
      q := (x ->> 'qty')::numeric;
      IF q < 0 OR q > 99999999999.999 OR round(q, 3) <> q THEN
        PERFORM app_private.invalid('lines');
      END IF;
      IF rec_mode = 'add' THEN
        q := round(coalesce(cl.counted_qty, 0) + q, 3);
        IF q > 99999999999.999 THEN PERFORM app_private.invalid('lines'); END IF;
      END IF;
    END IF;

    IF cs.policy = 'live' THEN
      SELECT coalesce(sb.on_hand, 0), coalesce(sb.seq, 0),
        CASE WHEN coalesce(sb.on_hand, 0) > 0 THEN round(sb.value / sb.on_hand, 3) ELSE coalesce(cl.unit_cost, 0) END
      INTO exp_q, c_seq, u_cost
      FROM (SELECT 1) d LEFT JOIN app.stock_balances sb ON sb.company_id = c AND sb.warehouse_id = cs.warehouse_id AND sb.variant_id = v;
    ELSE
      exp_q := cl.snapshot_qty;
      c_seq := cl.snapshot_seq;
      u_cost := coalesce(cl.unit_cost, 0);
    END IF;

    UPDATE app.count_lines t SET
      counted_qty = q,
      expected_qty = exp_q,
      counted_seq = c_seq,
      counted_by = app.user_id(),
      counted_at = now(),
      delta = q - exp_q,
      unit_cost = u_cost,
      counted_lots = c_lots,
      counted_units = c_units,
      reason_code = CASE WHEN x ? 'reason_code' THEN v_reason ELSE t.reason_code END,
      line_note = CASE WHEN x ? 'note' THEN v_note ELSE t.line_note END,
      recount_requested = false,
      recount_count = CASE WHEN t.counted_at IS NOT NULL THEN LEAST(t.recount_count + 1, 32767) ELSE t.recount_count END
    WHERE t.company_id = c AND t.session_id = cs.id AND t.variant_id = v;
  END LOOP;

  UPDATE app.count_sessions s SET version = s.version + 1 WHERE s.company_id = c AND s.id = cs.id;
  PERFORM app_private.record_company_event(c, app.user_id(), 'count_recorded', cs.id);
  RETURN app_private.res('count', cs.id, cs.version + 1);
END $$;

-- 6) أمر جديد: طلب إعادة العدّ لسطور محددة (Dual-Control Recount) ----------------------------
CREATE OR REPLACE FUNCTION app_private.do_counts_request_recount(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  cs app.count_sessions;
  vars jsonb := p -> 'variants';
  v_note text := NULLIF(btrim(coalesce(p ->> 'note', '')), '');
  n_upd integer;
BEGIN
  IF jsonb_typeof(vars) IS DISTINCT FROM 'array' OR jsonb_array_length(vars) = 0 OR jsonb_array_length(vars) > 200 THEN
    PERFORM app_private.invalid('variants');
  END IF;
  IF v_note IS NOT NULL AND char_length(v_note) > 240 THEN
    PERFORM app_private.invalid('note');
  END IF;

  SELECT * INTO cs FROM app.count_sessions s WHERE s.company_id = c AND s.id = (p ->> 'session')::uuid FOR UPDATE;
  IF cs.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM app_private.require('audit.approve', NULL, cs.warehouse_id);
  IF cs.status <> 'open' THEN
    RAISE EXCEPTION 'count session is %', cs.status USING ERRCODE = 'QDSTA', DETAIL = 'INVALID_STATUS';
  END IF;

  UPDATE app.count_lines l
  SET recount_requested = true,
      line_note = coalesce(v_note, l.line_note)
  WHERE l.company_id = c
    AND l.session_id = cs.id
    AND l.variant_id = ANY (ARRAY(SELECT e.v::uuid FROM jsonb_array_elements_text(vars) e(v)));
  GET DIAGNOSTICS n_upd = ROW_COUNT;
  IF n_upd = 0 THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;

  UPDATE app.count_sessions s SET version = s.version + 1 WHERE s.company_id = c AND s.id = cs.id;
  PERFORM app_private.record_company_event(c, app.user_id(), 'count_recount_requested', cs.id);
  RETURN app_private.res('count', cs.id, cs.version + 1);
END $$;

-- 7) تحديث list_counts: إرجاع بيانات الجلسة ومؤشرات التقدّم ------------------------------------
DROP FUNCTION app.list_counts(uuid, uuid);
CREATE FUNCTION app.list_counts(p_warehouse uuid, p_after uuid)
RETURNS TABLE (
  id uuid, branch_id uuid, year smallint, no bigint, warehouse_id uuid, policy text, scope text, status text,
  document_id uuid, created_at timestamptz, version integer,
  title text, audit_mode text, zone_label text, category_id uuid,
  total_lines integer, counted_lines integer, variance_lines integer, recount_lines integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT (app_private.can('audit.count') OR app_private.can('audit.approve')
       OR EXISTS (SELECT 1 FROM app.warehouses w WHERE w.company_id = c AND (app_private.can('audit.count', NULL, w.id) OR app_private.can('audit.approve', NULL, w.id)))) THEN
    PERFORM app_private.require_any('audit.count');
  END IF;
  RETURN QUERY SELECT
    s.id, s.branch_id, s.year, s.no, s.warehouse_id, s.policy, s.scope, s.status,
    s.document_id, s.created_at, s.version,
    s.title, s.audit_mode, s.zone_label, s.category_id,
    (SELECT count(*)::integer FROM app.count_lines l WHERE l.company_id = c AND l.session_id = s.id),
    (SELECT count(*)::integer FROM app.count_lines l WHERE l.company_id = c AND l.session_id = s.id AND l.counted_qty IS NOT NULL),
    CASE WHEN app_private.can('audit.approve', NULL, s.warehouse_id) THEN
      (SELECT count(*)::integer FROM app.count_lines l WHERE l.company_id = c AND l.session_id = s.id AND coalesce(l.delta, 0) <> 0)
    ELSE NULL END,
    (SELECT count(*)::integer FROM app.count_lines l WHERE l.company_id = c AND l.session_id = s.id AND l.recount_requested)
  FROM app.count_sessions s
  WHERE s.company_id = c
    AND (p_warehouse IS NULL OR s.warehouse_id = p_warehouse)
    AND (p_after IS NULL OR s.id > p_after)
    AND (app_private.can('audit.count', NULL, s.warehouse_id) OR app_private.can('audit.approve', NULL, s.warehouse_id))
  ORDER BY s.id LIMIT 101;
END $$;
GRANT EXECUTE ON FUNCTION app.list_counts(uuid, uuid) TO qayd_app;

-- 8) تحديث read_count: الباركود/SKU + أسباب الفروق + إعادة العدّ + الأثر المالي IAS 2 للمعتمد فقط
DROP FUNCTION app.read_count(uuid, uuid);
CREATE FUNCTION app.read_count(p_count uuid, p_after uuid)
RETURNS TABLE (
  id uuid, session_id uuid, warehouse_id uuid, policy text, scope text, status text, document_id uuid,
  snapshot_qty numeric, snapshot_seq bigint, counted_qty numeric, expected_qty numeric, counted_seq bigint,
  delta numeric, counted_by uuid, counted_at timestamptz,
  counted_lots jsonb, counted_units jsonb, expected_lots jsonb, expected_units jsonb, item jsonb,
  title text, audit_mode text, zone_label text,
  sku text, barcodes text[],
  reason_code text, line_note text, recount_requested boolean, recount_count smallint,
  unit_cost numeric, delta_value numeric
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  cs app.count_sessions;
  can_see_exp boolean;
BEGIN
  IF NOT (app_private.can('audit.count') OR app_private.can('audit.approve')
       OR EXISTS (SELECT 1 FROM app.warehouses w WHERE w.company_id = c AND (app_private.can('audit.count', NULL, w.id) OR app_private.can('audit.approve', NULL, w.id)))) THEN
    PERFORM app_private.require_any('audit.count');
  END IF;
  SELECT * INTO cs FROM app.count_sessions s WHERE s.company_id = c AND s.id = p_count;
  IF cs.id IS NULL OR NOT (app_private.can('audit.count', NULL, cs.warehouse_id) OR app_private.can('audit.approve', NULL, cs.warehouse_id)) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  can_see_exp := app_private.can('audit.approve', NULL, cs.warehouse_id);
  RETURN QUERY SELECT
    l.variant_id, cs.id, cs.warehouse_id, cs.policy, cs.scope, cs.status, cs.document_id,
    CASE WHEN can_see_exp THEN l.snapshot_qty END,
    CASE WHEN can_see_exp THEN l.snapshot_seq END,
    l.counted_qty,
    CASE WHEN can_see_exp THEN l.expected_qty END,
    CASE WHEN can_see_exp THEN l.counted_seq END,
    CASE WHEN can_see_exp THEN l.delta END,
    l.counted_by, l.counted_at, l.counted_lots, l.counted_units,
    CASE WHEN can_see_exp AND cs.status = 'open' AND pr.track_lot AND NOT pr.track_serial THEN
      (SELECT coalesce(jsonb_agg(jsonb_build_object('lot', x.lot_id, 'lot_no', lt.lot_no, 'expiry', lt.expiry_date, 'qty', x.on_hand) ORDER BY lt.expiry_date NULLS LAST, x.lot_id), '[]')
       FROM app.lot_balances x JOIN app.lots lt ON lt.company_id = c AND lt.id = x.lot_id
       WHERE x.company_id = c AND x.warehouse_id = cs.warehouse_id AND x.variant_id = l.variant_id AND x.on_hand > 0) END,
    CASE WHEN can_see_exp AND cs.status = 'open' AND pr.track_serial THEN
      (SELECT coalesce(jsonb_agg(jsonb_build_object('unit', x.id, 'code', (SELECT min(si.value) FROM app.serial_identifiers si WHERE si.company_id = c AND si.unit_id = x.id)) ORDER BY x.id), '[]')
       FROM app.serial_units x WHERE x.company_id = c AND x.warehouse_id = cs.warehouse_id AND x.variant_id = l.variant_id AND x.disposition = 'stock') END,
    app_private.variant_card(l.variant_id, NULL),
    cs.title, cs.audit_mode, cs.zone_label,
    pv.sku,
    coalesce((SELECT array_agg(vb.barcode ORDER BY vb.barcode) FROM app.variant_barcodes vb WHERE vb.company_id = c AND vb.variant_id = l.variant_id), '{}'::text[]),
    l.reason_code, l.line_note, l.recount_requested, l.recount_count,
    CASE WHEN can_see_exp THEN l.unit_cost END,
    CASE WHEN can_see_exp AND l.delta IS NOT NULL THEN round(l.delta * coalesce(l.unit_cost, 0), 3) END
  FROM app.count_lines l
  JOIN app.product_variants pv ON pv.company_id = c AND pv.id = l.variant_id
  JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
  WHERE l.company_id = c AND l.session_id = cs.id AND (p_after IS NULL OR l.variant_id > p_after)
  ORDER BY l.variant_id LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.read_count(uuid, uuid) TO qayd_app;
