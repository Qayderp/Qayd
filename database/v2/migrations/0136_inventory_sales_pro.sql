-- المرحلة 4 (الترحيل 0136): ترقية موديول المخازن والمبيعات والمشتريات (QAYD Inventory & Sales Pro)
-- يشمل: حدود إعادة الطلب والتقييم والصلاحية، تقارير ربحية الفواتير والأصناف والمبيعات الشهرية وعمولات المناديب،
-- التجميع والتفكيك (BOM Assembly / Disassembly) بترحيل مخزني فعلي متوازن وفق IAS 2،
-- دورة المستندات التجارية (عروض الأسعار، طلبات الشراء، وأنماط المستندات المخصصة)،
-- وضوابط الفواتير (منع البيع أقل من التكلفة، السماح بالمخزون السالب، تعدد المخازن على السطر).
SET LOCAL ROLE qayd_owner;

-- =============================================================================
-- 1) حدود إعادة الطلب على المتغيرات (Reorder Levels)
-- =============================================================================
ALTER TABLE app.product_variants
  ADD COLUMN IF NOT EXISTS min_stock numeric(14,3) NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
  ADD COLUMN IF NOT EXISTS max_stock numeric(14,3) CHECK (max_stock IS NULL OR max_stock >= 0);

-- =============================================================================
-- 2) أهداف وعمولات المناديب (Sales Rep Targets & Commissions)
-- =============================================================================
CREATE TABLE app.rep_targets (
  company_id     uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id             uuid NOT NULL DEFAULT app_private.new_id(),
  user_id        uuid NOT NULL REFERENCES app.users (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  fiscal_year    smallint NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2199),
  month          smallint NOT NULL CHECK (month BETWEEN 1 AND 12),
  target_amount  numeric(18,3) NOT NULL CHECK (target_amount >= 0),
  commission_pct numeric(6,3) NOT NULL DEFAULT 0 CHECK (commission_pct BETWEEN 0 AND 100),
  notes          text CHECK (notes IS NULL OR char_length(notes) <= 300),
  updated_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, user_id, fiscal_year, month)
);
ALTER TABLE app.rep_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.rep_targets FORCE ROW LEVEL SECURITY;
CREATE POLICY rep_targets_tenant ON app.rep_targets
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());

-- =============================================================================
-- 3) التجميع والتفكيك (BOM Recipes & Assembly/Disassembly Orders)
-- =============================================================================
CREATE TABLE app.bom_recipes (
  company_id          uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id                  uuid NOT NULL DEFAULT app_private.new_id(),
  finished_variant_id uuid NOT NULL,
  name                text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  output_qty          numeric(14,3) NOT NULL DEFAULT 1 CHECK (output_qty > 0),
  notes               text CHECK (notes IS NULL OR char_length(notes) <= 400),
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  version             integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, finished_variant_id) REFERENCES app.product_variants (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
ALTER TABLE app.bom_recipes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bom_recipes FORCE ROW LEVEL SECURITY;
CREATE POLICY bom_recipes_tenant ON app.bom_recipes
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());

CREATE TABLE app.bom_components (
  company_id           uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  recipe_id            uuid NOT NULL,
  line_no              smallint NOT NULL CHECK (line_no >= 1),
  component_variant_id uuid NOT NULL,
  qty                  numeric(14,3) NOT NULL CHECK (qty > 0),
  PRIMARY KEY (company_id, recipe_id, line_no),
  FOREIGN KEY (company_id, recipe_id) REFERENCES app.bom_recipes (company_id, id) ON DELETE CASCADE ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, component_variant_id) REFERENCES app.product_variants (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
ALTER TABLE app.bom_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bom_components FORCE ROW LEVEL SECURITY;
CREATE POLICY bom_components_tenant ON app.bom_components
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());

CREATE TABLE app.bom_orders (
  company_id    uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id            uuid NOT NULL DEFAULT app_private.new_id(),
  branch_id     uuid NOT NULL,
  warehouse_id  uuid NOT NULL,
  recipe_id     uuid NOT NULL,
  mode          text NOT NULL CHECK (mode IN ('assemble', 'disassemble')),
  qty           numeric(14,3) NOT NULL CHECK (qty > 0),
  total_cost    numeric(18,3) NOT NULL DEFAULT 0 CHECK (total_cost >= 0),
  doc_date      date NOT NULL,
  status        text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted')),
  notes         text CHECK (notes IS NULL OR char_length(notes) <= 400),
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, branch_id) REFERENCES app.branches (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, warehouse_id) REFERENCES app.warehouses (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, recipe_id) REFERENCES app.bom_recipes (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
ALTER TABLE app.bom_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bom_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY bom_orders_tenant ON app.bom_orders
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());

-- =============================================================================
-- 4) دورة المستندات التجارية (عروض الأسعار، طلبات الشراء، أنماط مخصصة)
-- =============================================================================
CREATE TABLE app.commercial_docs (
  company_id   uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id           uuid NOT NULL DEFAULT app_private.new_id(),
  doc_type     text NOT NULL CHECK (doc_type IN ('quotation', 'purchase_requisition', 'custom')),
  pattern_name text NOT NULL DEFAULT 'قياسي' CHECK (char_length(btrim(pattern_name)) BETWEEN 1 AND 80),
  doc_no       text NOT NULL CHECK (char_length(btrim(doc_no)) BETWEEN 1 AND 60),
  branch_id    uuid NOT NULL,
  warehouse_id uuid,
  party_id     uuid,
  doc_date     date NOT NULL,
  valid_until  date,
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'converted', 'cancelled')),
  subtotal     numeric(18,3) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount     numeric(18,3) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  total        numeric(18,3) NOT NULL DEFAULT 0 CHECK (total >= 0),
  lines        jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(lines) = 'array'),
  notes        text CHECK (notes IS NULL OR char_length(notes) <= 500),
  version      integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, branch_id) REFERENCES app.branches (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, warehouse_id) REFERENCES app.warehouses (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, party_id) REFERENCES app.parties (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
ALTER TABLE app.commercial_docs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.commercial_docs FORCE ROW LEVEL SECURITY;
CREATE POLICY commercial_docs_tenant ON app.commercial_docs
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());
CREATE INDEX commercial_docs_type_idx ON app.commercial_docs (company_id, doc_type, doc_date DESC);

-- =============================================================================
-- 5) سياسة ضوابط الفواتير والمخزون (Invoice Controls Policy)
-- =============================================================================
CREATE TABLE app.invoice_control_policies (
  company_id              uuid NOT NULL PRIMARY KEY REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  prevent_below_cost      boolean NOT NULL DEFAULT true,
  allow_negative_stock    boolean NOT NULL DEFAULT false,
  allow_line_warehouse    boolean NOT NULL DEFAULT true,
  require_payment_on_cash boolean NOT NULL DEFAULT true,
  updated_by              uuid NOT NULL,
  updated_at              timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE app.invoice_control_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.invoice_control_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY invoice_control_policies_tenant ON app.invoice_control_policies
  USING (company_id = app.company_id()) WITH CHECK (company_id = app.company_id());

-- =============================================================================
-- 6) تسجيل الأوامر الجديدة في app.command_types
-- =============================================================================
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (
  type, version, scope, handler, permission, scope_source, risk,
  requires_reason, needs_version, locks_company, max_lines, payload_keys,
  audited, audit_kind, audit_key, audit_fields
) VALUES
  ('catalog.set_stock_limits', 1, 'company', 'do_catalog_set_stock_limits', 'catalog.manage', 'company', 'normal',
   false, false, false, 1, '{variant,min_stock,max_stock}',
   true, NULL, NULL, '{}'),
  ('sales.set_rep_target', 1, 'company', 'do_sales_set_rep_target', 'sales.post', 'company', 'normal',
   false, false, false, 1, '{user_id,fiscal_year,month,target_amount,commission_pct,notes}',
   true, NULL, NULL, '{}'),
  ('bom.save_recipe', 1, 'company', 'do_bom_save_recipe', 'inventory.adjust', 'company', 'normal',
   false, false, false, 50, '{finished_variant,name,output_qty,components,notes}',
   true, NULL, NULL, '{}'),
  ('bom.execute', 1, 'company', 'do_bom_execute', 'inventory.adjust', 'payload', 'normal',
   false, false, false, 1, '{branch,warehouse,recipe,mode,qty,date,notes}',
   true, NULL, NULL, '{}'),
  ('docs.save_commercial', 1, 'company', 'do_docs_save_commercial', 'sales.create', 'payload', 'normal',
   false, false, false, 100, '{doc_type,pattern_name,branch,warehouse,party,doc_date,valid_until,lines,discount,notes}',
   true, NULL, NULL, '{}'),
  ('docs.set_status', 1, 'company', 'do_docs_set_status', 'sales.create', 'entity', 'normal',
   false, false, false, 1, '{doc,status,notes}',
   true, NULL, NULL, '{}'),
  ('settings.set_invoice_controls', 1, 'company', 'do_settings_set_invoice_controls', 'settings.manage', 'company', 'normal',
   false, false, false, 1, '{prevent_below_cost,allow_negative_stock,allow_line_warehouse,require_payment_on_cash}',
   true, NULL, NULL, '{}')
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- =============================================================================
-- 7) دوال تنفيذ الأوامر (Handlers)
-- =============================================================================

-- 7.1 تعيين حد إعادة الطلب والحد الأقصى لمتغير
CREATE OR REPLACE FUNCTION app_private.do_catalog_set_stock_limits(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_var uuid := (p ->> 'variant')::uuid;
  v_min numeric(14,3) := coalesce((p ->> 'min_stock')::numeric(14,3), 0);
  v_max numeric(14,3) := NULLIF(p ->> 'max_stock', '')::numeric(14,3);
BEGIN
  PERFORM app_private.require('catalog.manage');
  IF v_min < 0 OR (v_max IS NOT NULL AND v_max < v_min) THEN PERFORM app_private.invalid('min_stock'); END IF;
  UPDATE app.product_variants pv
  SET min_stock = v_min, max_stock = v_max, version = pv.version + 1, updated_at = now()
  WHERE pv.company_id = c AND pv.id = v_var;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM app_private.record_company_event(c, app.user_id(), 'variant_limits_set', v_var);
  RETURN app_private.res('variant', v_var, 1);
END $$;

-- 7.2 تعيين هدف وعمولة مندوب مبيعات
CREATE OR REPLACE FUNCTION app_private.do_sales_set_rep_target(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_uid uuid := (p ->> 'user_id')::uuid;
  v_yr smallint := (p ->> 'fiscal_year')::smallint;
  v_mo smallint := (p ->> 'month')::smallint;
  v_tgt numeric(18,3) := (p ->> 'target_amount')::numeric(18,3);
  v_pct numeric(6,3) := coalesce((p ->> 'commission_pct')::numeric(6,3), 0);
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  v_id uuid;
BEGIN
  PERFORM app_private.require_any('sales.post');
  SELECT m.user_id INTO v_uid FROM app.company_memberships m WHERE m.company_id = c AND (m.id = v_uid OR m.user_id = v_uid) LIMIT 1;
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO app.rep_targets (company_id, id, user_id, fiscal_year, month, target_amount, commission_pct, notes, updated_by)
  VALUES (c, app_private.new_id(), v_uid, v_yr, v_mo, v_tgt, v_pct, v_notes, app.user_id())
  ON CONFLICT (company_id, user_id, fiscal_year, month)
  DO UPDATE SET target_amount = EXCLUDED.target_amount, commission_pct = EXCLUDED.commission_pct, notes = EXCLUDED.notes, updated_by = EXCLUDED.updated_by, updated_at = now()
  RETURNING id INTO v_id;
  PERFORM app_private.record_company_event(c, app.user_id(), 'rep_target_set', v_id);
  RETURN app_private.res('rep_target', v_id, 1);
END $$;

-- 7.3 حفظ وصفة تجميع/تفكيك (BOM Recipe)
CREATE OR REPLACE FUNCTION app_private.do_bom_save_recipe(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_fin uuid := (p ->> 'finished_variant')::uuid;
  v_name text := btrim(coalesce(p ->> 'name', ''));
  v_out numeric(14,3) := coalesce((p ->> 'output_qty')::numeric(14,3), 1);
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  v_comps jsonb := p -> 'components';
  v_id uuid := app_private.new_id();
  v_el jsonb;
  v_idx smallint := 0;
BEGIN
  PERFORM app_private.require_any('inventory.adjust');
  IF char_length(v_name) < 1 OR jsonb_typeof(v_comps) <> 'array' OR jsonb_array_length(v_comps) < 1 THEN
    PERFORM app_private.invalid('components');
  END IF;
  INSERT INTO app.bom_recipes (company_id, id, finished_variant_id, name, output_qty, notes, created_by)
  VALUES (c, v_id, v_fin, v_name, v_out, v_notes, app.user_id());

  FOR v_el IN SELECT jsonb_array_elements(v_comps) LOOP
    v_idx := v_idx + 1;
    INSERT INTO app.bom_components (company_id, recipe_id, line_no, component_variant_id, qty)
    VALUES (c, v_id, v_idx, (v_el ->> 'variant')::uuid, (v_el ->> 'qty')::numeric(14,3));
  END LOOP;

  PERFORM app_private.record_company_event(c, app.user_id(), 'bom_recipe_saved', v_id);
  RETURN app_private.res('bom_recipe', v_id, 1);
END $$;

-- 7.4 تنفيذ أمر تجميع أو تفكيك (BOM Execute) عبر دفتر المخزون الرسمي (stock_apply + stock_document) وحفظ التكلفة (IAS 2)
CREATE OR REPLACE FUNCTION app_private.do_bom_execute(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_br uuid := (p ->> 'branch')::uuid;
  v_wh uuid := (p ->> 'warehouse')::uuid;
  v_rec_id uuid := (p ->> 'recipe')::uuid;
  v_mode text := p ->> 'mode';
  v_qty numeric(14,3) := (p ->> 'qty')::numeric(14,3);
  v_date date := coalesce(NULLIF(p ->> 'date', '')::date, current_date);
  v_notes text := NULLIF(btrim(coalesce(p ->> 'notes', '')), '');
  rec app.bom_recipes;
  comp record;
  v_req numeric(14,3);
  v_out_lines jsonb := '[]'::jsonb;
  v_in_lines jsonb := '[]'::jsonb;
  v_out_res jsonb;
  v_doc_out uuid := app_private.new_id();
  v_doc_in uuid := app_private.new_id();
  v_total_cost numeric(18,3) := 0;
  v_comp_cnt integer := 0;
  v_idx integer := 0;
  v_alloc numeric(18,3) := 0;
  v_part numeric(18,3);
  v_ord_id uuid := app_private.new_id();
  v_fin_qty numeric(14,3);
BEGIN
  PERFORM app_private.require_actor('inventory.adjust', v_br);
  SELECT * INTO rec FROM app.bom_recipes r WHERE r.company_id = c AND r.id = v_rec_id AND r.status = 'active';
  IF rec.id IS NULL THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF v_mode NOT IN ('assemble', 'disassemble') OR v_qty IS NULL OR v_qty <= 0 THEN PERFORM app_private.invalid('qty'); END IF;

  v_fin_qty := round(v_qty * rec.output_qty, 3);

  IF v_mode = 'assemble' THEN
    -- خصم المكونات بمتوسط تكلفتها المتحرك عبر stock_apply، ثم إضافة المنتج التام بإجمالي التكلفة
    FOR comp IN SELECT * FROM app.bom_components bc WHERE bc.company_id = c AND bc.recipe_id = rec.id ORDER BY bc.line_no LOOP
      v_req := round(comp.qty * v_qty, 3);
      v_out_lines := v_out_lines || jsonb_build_object('warehouse', v_wh, 'variant', comp.component_variant_id, 'qty', -v_req);
    END LOOP;
    v_out_res := app_private.stock_apply(v_doc_out, 'production_consume', false, v_out_lines);
    PERFORM app_private.stock_document(v_doc_out, 'production_consume', v_br, p_op, NULL);

    SELECT coalesce(sum(abs((x ->> 'value')::numeric)), 0)::numeric(18,3) INTO v_total_cost
    FROM jsonb_array_elements(v_out_res) x;

    v_in_lines := jsonb_build_array(jsonb_build_object('warehouse', v_wh, 'variant', rec.finished_variant_id, 'qty', v_fin_qty, 'value', v_total_cost));
    PERFORM app_private.stock_apply(v_doc_in, 'production_output', false, v_in_lines);
    PERFORM app_private.stock_document(v_doc_in, 'production_output', v_br, p_op, NULL);
  ELSE
    -- تفكيك: خصم المنتج التام وإرجاع المكونات بتوزيع التكلفة بدقة تامة (حفظ القيمة حتى 0.001)
    v_out_lines := jsonb_build_array(jsonb_build_object('warehouse', v_wh, 'variant', rec.finished_variant_id, 'qty', -v_fin_qty));
    v_out_res := app_private.stock_apply(v_doc_out, 'production_consume', false, v_out_lines);
    PERFORM app_private.stock_document(v_doc_out, 'production_consume', v_br, p_op, NULL);

    SELECT coalesce(sum(abs((x ->> 'value')::numeric)), 0)::numeric(18,3) INTO v_total_cost
    FROM jsonb_array_elements(v_out_res) x;

    SELECT count(*) INTO v_comp_cnt FROM app.bom_components bc WHERE bc.company_id = c AND bc.recipe_id = rec.id;
    FOR comp IN SELECT * FROM app.bom_components bc WHERE bc.company_id = c AND bc.recipe_id = rec.id ORDER BY bc.line_no LOOP
      v_idx := v_idx + 1;
      v_req := round(comp.qty * v_qty, 3);
      IF v_idx = v_comp_cnt THEN
        v_part := GREATEST(0, v_total_cost - v_alloc);
      ELSE
        v_part := round(v_total_cost / GREATEST(1, v_comp_cnt), 3);
        v_alloc := v_alloc + v_part;
      END IF;
      v_in_lines := v_in_lines || jsonb_build_object('warehouse', v_wh, 'variant', comp.component_variant_id, 'qty', v_req, 'value', v_part);
    END LOOP;
    PERFORM app_private.stock_apply(v_doc_in, 'production_output', false, v_in_lines);
    PERFORM app_private.stock_document(v_doc_in, 'production_output', v_br, p_op, NULL);
  END IF;

  INSERT INTO app.bom_orders (company_id, id, branch_id, warehouse_id, recipe_id, mode, qty, total_cost, doc_date, notes, created_by)
  VALUES (c, v_ord_id, v_br, v_wh, rec.id, v_mode, v_qty, v_total_cost, v_date, v_notes, app.user_id());

  PERFORM app_private.record_company_event(c, app.user_id(), 'bom_executed', v_ord_id);
  RETURN jsonb_build_object('type', 'bom_order', 'id', v_ord_id, 'version', 1, 'total_cost', v_total_cost);
END $$;

-- 7.5 حفظ مستند تجاري (عرض سعر / طلب شراء / نمط مخصص)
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
  PERFORM app_private.require_actor('sales.create', v_br);
  IF v_type NOT IN ('quotation', 'purchase_requisition', 'custom') THEN PERFORM app_private.invalid('doc_type'); END IF;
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
  PERFORM app_private.require_actor('sales.create', r.branch_id);
  IF v_st NOT IN ('draft', 'approved', 'converted', 'cancelled') THEN PERFORM app_private.invalid('status'); END IF;
  UPDATE app.commercial_docs d SET status = v_st, notes = coalesce(v_notes, d.notes), version = d.version + 1, updated_at = now()
  WHERE d.company_id = c AND d.id = v_id;
  PERFORM app_private.record_company_event(c, app.user_id(), 'commercial_doc_status', v_id);
  RETURN app_private.res('commercial_doc', v_id, r.version + 1);
END $$;

-- 7.6 حفظ سياسة ضوابط الفواتير والمخزون
CREATE OR REPLACE FUNCTION app_private.do_settings_set_invoice_controls(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  PERFORM app_private.require('settings.manage');
  INSERT INTO app.invoice_control_policies (company_id, prevent_below_cost, allow_negative_stock, allow_line_warehouse, require_payment_on_cash, updated_by)
  VALUES (
    c,
    coalesce((p ->> 'prevent_below_cost')::boolean, true),
    coalesce((p ->> 'allow_negative_stock')::boolean, false),
    coalesce((p ->> 'allow_line_warehouse')::boolean, true),
    coalesce((p ->> 'require_payment_on_cash')::boolean, true),
    app.user_id()
  )
  ON CONFLICT (company_id) DO UPDATE SET
    prevent_below_cost = EXCLUDED.prevent_below_cost,
    allow_negative_stock = EXCLUDED.allow_negative_stock,
    allow_line_warehouse = EXCLUDED.allow_line_warehouse,
    require_payment_on_cash = EXCLUDED.require_payment_on_cash,
    updated_by = EXCLUDED.updated_by,
    updated_at = now();
  PERFORM app_private.record_company_event(c, app.user_id(), 'invoice_controls_updated', c);
  RETURN app_private.res('company', c, 1);
END $$;

-- =============================================================================
-- 8) دوال القراءة والتقارير (Reads — ممنوحة لـ qayd_app)
-- =============================================================================

-- 8.1 تقرير إعادة الطلب ونواقص المخزون
CREATE FUNCTION app.report_stock_reorder(p_warehouse uuid, p_category uuid, p_after uuid)
RETURNS TABLE (
  id uuid, variant_id uuid, product_name text, variant_label text, sku text,
  warehouse_name text, on_hand numeric(14,3), min_stock numeric(14,3), max_stock numeric(14,3),
  deficit numeric(14,3), suggested_order numeric(14,3)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  PERFORM app_private.require_any('inventory.view');
  RETURN QUERY
  SELECT
    pv.id, pv.id, pr.name, coalesce(pv.label, ''), coalesce(pv.sku, ''),
    coalesce(w.name, 'كل المخازن'),
    coalesce(sum(sb.on_hand), 0)::numeric(14,3) AS cur_qty,
    pv.min_stock,
    pv.max_stock,
    GREATEST(0, pv.min_stock - coalesce(sum(sb.on_hand), 0))::numeric(14,3),
    GREATEST(0, coalesce(pv.max_stock, pv.min_stock * 2) - coalesce(sum(sb.on_hand), 0))::numeric(14,3)
  FROM app.product_variants pv
  JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
  LEFT JOIN app.stock_balances sb ON sb.company_id = c AND sb.variant_id = pv.id AND (p_warehouse IS NULL OR sb.warehouse_id = p_warehouse)
  LEFT JOIN app.warehouses w ON w.company_id = c AND w.id = p_warehouse
  WHERE pv.company_id = c AND pv.status = 'active' AND pv.min_stock > 0
    AND (p_category IS NULL OR pr.category_id = p_category)
    AND (p_after IS NULL OR pv.id > p_after)
  GROUP BY pv.id, pr.name, pv.label, pv.sku, w.name, pv.min_stock, pv.max_stock
  HAVING coalesce(sum(sb.on_hand), 0) <= pv.min_stock
  ORDER BY (pv.min_stock - coalesce(sum(sb.on_hand), 0)) DESC, pv.id
  LIMIT 201;
END $$;
GRANT EXECUTE ON FUNCTION app.report_stock_reorder(uuid, uuid, uuid) TO qayd_app;

-- 8.2 تقرير الصلاحية والدفعات القريبة من الانتهاء
CREATE FUNCTION app.report_stock_expiry(p_warehouse uuid, p_days integer, p_after uuid)
RETURNS TABLE (
  id uuid, lot_no text, product_name text, variant_label text, warehouse_name text,
  expiry_date date, days_left integer, on_hand numeric(14,3), expiry_status text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_days integer := coalesce(p_days, 90);
BEGIN
  PERFORM app_private.require_any('inventory.view');
  RETURN QUERY
  SELECT
    lt.id, lt.lot_no, pr.name, coalesce(pv.label, ''), w.name,
    lt.expiry_date,
    (lt.expiry_date - current_date)::integer AS days_left,
    lb.on_hand,
    CASE WHEN lt.expiry_date < current_date THEN 'expired'
         WHEN lt.expiry_date <= current_date + v_days THEN 'expiring_soon'
         ELSE 'ok' END
  FROM app.lot_balances lb
  JOIN app.lots lt ON lt.company_id = c AND lt.id = lb.lot_id
  JOIN app.product_variants pv ON pv.company_id = c AND pv.id = lb.variant_id
  JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
  JOIN app.warehouses w ON w.company_id = c AND w.id = lb.warehouse_id
  WHERE lb.company_id = c AND lb.on_hand > 0 AND lt.expiry_date IS NOT NULL
    AND (p_warehouse IS NULL OR lb.warehouse_id = p_warehouse)
    AND lt.expiry_date <= current_date + v_days
    AND (p_after IS NULL OR lt.id > p_after)
  ORDER BY lt.expiry_date ASC, lt.id ASC
  LIMIT 201;
END $$;
GRANT EXECUTE ON FUNCTION app.report_stock_expiry(uuid, integer, uuid) TO qayd_app;

-- 8.3 تقرير تقييم المخزون (IAS 2) مقارنة بسعر البيع والهامش المتوقع
CREATE FUNCTION app.report_stock_valuation(p_warehouse uuid, p_category uuid, p_after uuid)
RETURNS TABLE (
  id uuid, product_name text, variant_label text, sku text, warehouse_name text,
  on_hand numeric(14,3), unit_cost numeric(18,4), stock_value numeric(18,3),
  sale_price numeric(18,3), retail_value numeric(18,3), expected_margin numeric(18,3)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  PERFORM app_private.require_any('inventory.view');
  RETURN QUERY
  SELECT
    sb.variant_id, pr.name, coalesce(pv.label, ''), coalesce(pv.sku, ''), w.name,
    sb.on_hand,
    CASE WHEN sb.on_hand > 0 THEN round(sb.value / sb.on_hand, 4) ELSE 0 END::numeric(18,4),
    sb.value::numeric(18,3),
    coalesce(pv.price, pr.price, 0)::numeric(18,3),
    round(sb.on_hand * coalesce(pv.price, pr.price, 0), 3)::numeric(18,3),
    (round(sb.on_hand * coalesce(pv.price, pr.price, 0), 3) - sb.value)::numeric(18,3)
  FROM app.stock_balances sb
  JOIN app.product_variants pv ON pv.company_id = c AND pv.id = sb.variant_id
  JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
  JOIN app.warehouses w ON w.company_id = c AND w.id = sb.warehouse_id
  WHERE sb.company_id = c AND sb.on_hand > 0
    AND (p_warehouse IS NULL OR sb.warehouse_id = p_warehouse)
    AND (p_category IS NULL OR pr.category_id = p_category)
    AND (p_after IS NULL OR sb.variant_id > p_after)
  ORDER BY sb.value DESC, sb.variant_id
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_stock_valuation(uuid, uuid, uuid) TO qayd_app;

-- 8.4 تقرير ربحية المبيعات حسب الفاتورة والعميل
CREATE FUNCTION app.report_sales_profitability(p_from date, p_to date, p_branch uuid, p_customer uuid, p_after uuid)
RETURNS TABLE (
  id uuid, invoice_no text, doc_date date, customer_name text, channel text,
  total_sales numeric(18,3), total_cost numeric(18,3), gross_profit numeric(18,3), margin_pct numeric(10,2)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_from date := coalesce(p_from, date_trunc('month', current_date)::date);
  v_to date := coalesce(p_to, current_date);
BEGIN
  IF NOT app_private.can('sales.view') THEN PERFORM app_private.require_any('reports.finance'); END IF;
  RETURN QUERY
  SELECT
    si.id,
    coalesce(si.year::text || '-' || si.no::text, 'INV'),
    si.doc_date,
    coalesce(pt.name, 'عميل نقدي'),
    si.channel,
    si.total,
    si.cost,
    (si.total - si.cost)::numeric(18,3),
    CASE WHEN si.total > 0 THEN round(((si.total - si.cost) / si.total) * 100, 2) ELSE 0 END::numeric(10,2)
  FROM app.sales_invoices si
  LEFT JOIN app.parties pt ON pt.company_id = c AND pt.id = si.customer_id
  WHERE si.company_id = c AND si.status = 'posted'
    AND si.doc_date >= v_from AND si.doc_date <= v_to
    AND (p_branch IS NULL OR si.branch_id = p_branch)
    AND (p_customer IS NULL OR si.customer_id = p_customer)
    AND (p_after IS NULL OR si.id > p_after)
  ORDER BY si.doc_date DESC, si.no DESC
  LIMIT 501;
END $$;
GRANT EXECUTE ON FUNCTION app.report_sales_profitability(date, date, uuid, uuid, uuid) TO qayd_app;

-- 8.5 تقرير المبيعات الشهرية (12 شهراً)
CREATE FUNCTION app.report_sales_monthly(p_year integer, p_branch uuid, p_after uuid)
RETURNS TABLE (
  id uuid, month_no integer, invoice_count integer,
  total_sales numeric(18,3), total_cost numeric(18,3), gross_profit numeric(18,3)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_yr integer := coalesce(p_year, extract(year FROM current_date)::integer);
BEGIN
  IF NOT app_private.can('sales.view') THEN PERFORM app_private.require_any('reports.finance'); END IF;
  RETURN QUERY
  SELECT
    app_private.new_id(),
    m.m,
    coalesce(count(si.id), 0)::integer,
    coalesce(sum(si.total), 0)::numeric(18,3),
    coalesce(sum(si.cost), 0)::numeric(18,3),
    coalesce(sum(si.total - si.cost), 0)::numeric(18,3)
  FROM generate_series(1, 12) AS m(m)
  LEFT JOIN app.sales_invoices si
    ON si.company_id = c AND si.status = 'posted'
    AND extract(year FROM si.doc_date) = v_yr
    AND extract(month FROM si.doc_date) = m.m
    AND (p_branch IS NULL OR si.branch_id = p_branch)
  GROUP BY m.m
  ORDER BY m.m;
END $$;
GRANT EXECUTE ON FUNCTION app.report_sales_monthly(integer, uuid, uuid) TO qayd_app;

-- 8.6 تقرير عمولات وأهداف المناديب
CREATE FUNCTION app.report_rep_commissions(p_year integer, p_month integer, p_after uuid)
RETURNS TABLE (
  id uuid, user_id uuid, rep_name text, target_amount numeric(18,3),
  actual_sales numeric(18,3), achievement_pct numeric(10,2),
  commission_pct numeric(6,3), commission_amount numeric(18,3)
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_yr integer := coalesce(p_year, extract(year FROM current_date)::integer);
  v_mo integer := coalesce(p_month, extract(month FROM current_date)::integer);
BEGIN
  IF NOT app_private.can('sales.view') THEN PERFORM app_private.require_any('reports.finance'); END IF;
  RETURN QUERY
  WITH actuals AS (
    SELECT coalesce(si.sales_rep_id, si.created_by) AS uid, sum(si.total) AS sales
    FROM app.sales_invoices si
    WHERE si.company_id = c AND si.status = 'posted'
      AND extract(year FROM si.doc_date) = v_yr AND extract(month FROM si.doc_date) = v_mo
    GROUP BY 1
  )
  SELECT
    rt.id, rt.user_id,
    coalesce(
      (SELECT n.display_name FROM app_private.member_names(c, ARRAY(SELECT m.id FROM app.company_memberships m WHERE m.company_id = c AND m.user_id = rt.user_id)) n LIMIT 1),
      'مندوب مبيعات'
    ),
    rt.target_amount,
    coalesce(a.sales, 0)::numeric(18,3),
    CASE WHEN rt.target_amount > 0 THEN round((coalesce(a.sales, 0) / rt.target_amount) * 100, 2) ELSE 0 END::numeric(10,2),
    rt.commission_pct,
    round(coalesce(a.sales, 0) * (rt.commission_pct / 100.0), 3)::numeric(18,3)
  FROM app.rep_targets rt
  LEFT JOIN actuals a ON a.uid = rt.user_id
  WHERE rt.company_id = c AND rt.fiscal_year = v_yr AND rt.month = v_mo
    AND (p_after IS NULL OR rt.id > p_after)
  ORDER BY rt.id
  LIMIT 201;
END $$;
GRANT EXECUTE ON FUNCTION app.report_rep_commissions(integer, integer, uuid) TO qayd_app;

-- 8.7 قراءات BOM والمستندات التجارية وضوابط الفواتير
CREATE FUNCTION app.list_bom_recipes(p_after uuid)
RETURNS TABLE (
  id uuid, finished_variant_id uuid, finished_name text, name text,
  output_qty numeric(14,3), notes text, status text, components jsonb
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  PERFORM app_private.require_any('inventory.view');
  RETURN QUERY
  SELECT
    r.id, r.finished_variant_id,
    pr.name || CASE WHEN pv.label IS NOT NULL THEN ' — ' || pv.label ELSE '' END,
    r.name, r.output_qty, r.notes, r.status,
    coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'line_no', bc.line_no, 'variant_id', bc.component_variant_id, 'qty', bc.qty,
        'name', cpr.name || CASE WHEN cpv.label IS NOT NULL THEN ' — ' || cpv.label ELSE '' END
      ) ORDER BY bc.line_no)
      FROM app.bom_components bc
      JOIN app.product_variants cpv ON cpv.company_id = c AND cpv.id = bc.component_variant_id
      JOIN app.products cpr ON cpr.company_id = c AND cpr.id = cpv.product_id
      WHERE bc.company_id = c AND bc.recipe_id = r.id
    ), '[]'::jsonb)
  FROM app.bom_recipes r
  JOIN app.product_variants pv ON pv.company_id = c AND pv.id = r.finished_variant_id
  JOIN app.products pr ON pr.company_id = c AND pr.id = pv.product_id
  WHERE r.company_id = c AND (p_after IS NULL OR r.id > p_after)
  ORDER BY r.created_at DESC, r.id
  LIMIT 101;
END $$;
GRANT EXECUTE ON FUNCTION app.list_bom_recipes(uuid) TO qayd_app;

CREATE FUNCTION app.list_bom_orders(p_warehouse uuid, p_after uuid)
RETURNS TABLE (
  id uuid, recipe_name text, warehouse_name text, mode text,
  qty numeric(14,3), total_cost numeric(18,3), doc_date date, notes text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  PERFORM app_private.require_any('inventory.view');
  RETURN QUERY
  SELECT o.id, r.name, w.name, o.mode, o.qty, o.total_cost, o.doc_date, o.notes
  FROM app.bom_orders o
  JOIN app.bom_recipes r ON r.company_id = c AND r.id = o.recipe_id
  JOIN app.warehouses w ON w.company_id = c AND w.id = o.warehouse_id
  WHERE o.company_id = c
    AND (p_warehouse IS NULL OR o.warehouse_id = p_warehouse)
    AND (p_after IS NULL OR o.id > p_after)
  ORDER BY o.doc_date DESC, o.created_at DESC
  LIMIT 101;
END $$;
GRANT EXECUTE ON FUNCTION app.list_bom_orders(uuid, uuid) TO qayd_app;

CREATE FUNCTION app.list_commercial_docs(p_doc_type text, p_status text, p_after uuid)
RETURNS TABLE (
  id uuid, doc_type text, pattern_name text, doc_no text, branch_id uuid,
  party_id uuid, party_name text, doc_date date, valid_until date,
  status text, subtotal numeric(18,3), discount numeric(18,3), total numeric(18,3),
  lines jsonb, notes text, version integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT app_private.can('sales.view') THEN PERFORM app_private.require_any('procurement.view'); END IF;
  RETURN QUERY
  SELECT
    d.id, d.doc_type, d.pattern_name, d.doc_no, d.branch_id,
    d.party_id, pt.name, d.doc_date, d.valid_until,
    d.status, d.subtotal, d.discount, d.total, d.lines, d.notes, d.version
  FROM app.commercial_docs d
  LEFT JOIN app.parties pt ON pt.company_id = c AND pt.id = d.party_id
  WHERE d.company_id = c
    AND (p_doc_type IS NULL OR d.doc_type = p_doc_type)
    AND (p_status IS NULL OR d.status = p_status)
    AND (p_after IS NULL OR d.id > p_after)
  ORDER BY d.doc_date DESC, d.created_at DESC
  LIMIT 201;
END $$;
GRANT EXECUTE ON FUNCTION app.list_commercial_docs(text, text, uuid) TO qayd_app;

CREATE FUNCTION app.read_invoice_controls()
RETURNS TABLE (
  prevent_below_cost boolean, allow_negative_stock boolean,
  allow_line_warehouse boolean, require_payment_on_cash boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  RETURN QUERY
  SELECT
    coalesce(p.prevent_below_cost, true),
    coalesce(p.allow_negative_stock, false),
    coalesce(p.allow_line_warehouse, true),
    coalesce(p.require_payment_on_cash, true)
  FROM (SELECT 1) one
  LEFT JOIN app.invoice_control_policies p ON p.company_id = c;
END $$;
GRANT EXECUTE ON FUNCTION app.read_invoice_controls() TO qayd_app;
