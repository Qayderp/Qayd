-- الدفعة 16 (الترحيل 0163): روابط المشاركة العامة المحمية برمز (Public Token-Protected Share Links)
-- يتيح إنشاء وإلغاء روابط مشاركة مؤقتة لفواتير المبيعات وعروض الأسعار وكشوف حسابات العملاء
-- مع عزل كامل للشركات عبر FORCE ROW LEVEL SECURITY وعدم تسريب أي حقول تكلفة أو هامش أو قيود داخلية.
SET LOCAL ROLE qayd_owner;

-- =============================================================================
-- 1) جدول رموز المشاركة العامة (معزول بـ company_id وFORCE RLS)
--    لا يُخزَّن الرمز الخام أبداً في القاعدة؛ يُحفظ فقط بصمة SHA-256 (token_hash).
-- =============================================================================
CREATE TABLE app.public_share_tokens (
  company_id     uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id             uuid NOT NULL DEFAULT app_private.new_id(),
  doc_type       text NOT NULL CHECK (doc_type IN ('sales_invoice', 'quotation', 'customer_statement')),
  doc_id         uuid NOT NULL,
  token_hash     text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  token_prefix   text NOT NULL CHECK (char_length(token_prefix) BETWEEN 4 AND 12),
  date_from      date,
  date_to        date,
  expires_at     timestamptz,
  revoked_at     timestamptz,
  revoked_by     uuid,
  views_count    integer NOT NULL DEFAULT 0 CHECK (views_count >= 0),
  last_viewed_at timestamptz,
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, token_hash),
  CHECK (date_from IS NULL OR date_to IS NULL OR date_from <= date_to)
);

ALTER TABLE app.public_share_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.public_share_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.public_share_tokens
  FOR ALL TO qayd_app, qayd_owner
  USING (company_id = (SELECT app.company_id()))
  WITH CHECK (company_id = (SELECT app.company_id()));

CREATE INDEX public_share_tokens_doc_idx
  ON app.public_share_tokens (company_id, doc_type, doc_id, created_at DESC);

-- =============================================================================
-- 2) فهرس حل الرمز العام (token_hash -> company_id, token_id) للوصول الآمن تحت FORCE RLS
--    محجوب عن qayd_app وPUBLIC؛ يُقرأ فقط داخل الدوال SECURITY DEFINER المملوكة لـ qayd_owner.
-- =============================================================================
CREATE TABLE app.public_share_token_index (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  company_id uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  token_id   uuid NOT NULL,
  FOREIGN KEY (company_id, token_id)
    REFERENCES app.public_share_tokens (company_id, id) ON DELETE CASCADE ON UPDATE RESTRICT
);

ALTER TABLE app.public_share_token_index ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.public_share_token_index FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.public_share_token_index
  FOR ALL TO qayd_app, qayd_owner
  USING (company_id = (SELECT app.company_id()))
  WITH CHECK (company_id = (SELECT app.company_id()));
CREATE POLICY public_token_resolve ON app.public_share_token_index
  FOR SELECT TO qayd_owner
  USING (true);

REVOKE ALL ON TABLE app.public_share_token_index FROM PUBLIC, qayd_app;

-- =============================================================================
-- 3) تسجيل أمري share.create_link وshare.revoke_link في app.command_types
-- =============================================================================
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (
  type, version, scope, handler, permission, scope_source, risk,
  requires_reason, needs_version, locks_company, max_lines, payload_keys,
  audited, audit_kind, audit_key, audit_fields
) VALUES
  (
    'share.create_link', 1, 'company', 'do_share_create_link', NULL, 'entity', 'normal',
    false, false, false, 1, '{doc_type,doc_id,expires_days,date_from,date_to}',
    true, NULL, NULL, '{}'
  ),
  (
    'share.revoke_link', 1, 'company', 'do_share_revoke_link', NULL, 'entity', 'normal',
    false, false, false, 1, '{token_id}',
    true, NULL, NULL, '{}'
  )
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- =============================================================================
-- 4) أمر إنشاء رابط مشاركة عام محمي برمز عشوائي (244-bit CSPRNG)
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.do_share_create_link(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_doc_type text := btrim(coalesce(p ->> 'doc_type', ''));
  v_doc_id uuid := (p ->> 'doc_id')::uuid;
  v_expires_days integer := coalesce(NULLIF(p ->> 'expires_days', '')::integer, 30);
  v_date_from date := CASE WHEN NULLIF(p ->> 'date_from', '') IS NOT NULL THEN app_private.date_arg(p ->> 'date_from', 'date_from') END;
  v_date_to date := CASE WHEN NULLIF(p ->> 'date_to', '') IS NOT NULL THEN app_private.date_arg(p ->> 'date_to', 'date_to') END;
  v_branch uuid;
  v_id uuid := app_private.new_id();
  v_raw_token text;
  v_hash text;
  v_prefix text;
  v_expires_at timestamptz;
BEGIN
  IF v_doc_type NOT IN ('sales_invoice', 'quotation', 'customer_statement') THEN
    PERFORM app_private.invalid('doc_type');
  END IF;
  IF v_expires_days < 1 OR v_expires_days > 365 THEN
    PERFORM app_private.invalid('expires_days');
  END IF;
  IF v_date_from IS NOT NULL AND v_date_to IS NOT NULL AND v_date_from > v_date_to THEN
    PERFORM app_private.invalid('date_to');
  END IF;

  IF v_doc_type = 'sales_invoice' THEN
    SELECT x.branch_id INTO v_branch
    FROM app.sales_invoices x
    WHERE x.company_id = c AND x.id = v_doc_id;
    IF v_branch IS NULL THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    IF NOT app_private.sales_can_view(v_branch) THEN
      PERFORM app_private.require_any('sales.view');
      RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
  ELSIF v_doc_type = 'quotation' THEN
    SELECT x.branch_id INTO v_branch
    FROM app.commercial_docs x
    WHERE x.company_id = c AND x.id = v_doc_id AND x.doc_type = 'quotation';
    IF v_branch IS NULL THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    IF NOT app_private.sales_can_view(v_branch) THEN
      PERFORM app_private.require_any('sales.view');
      RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
  ELSIF v_doc_type = 'customer_statement' THEN
    IF NOT app_private.has_any_scope('{reports.finance,customers.view}') THEN
      PERFORM app_private.require_any('customers.view');
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM app.party_roles r
      WHERE r.company_id = c AND r.party_id = v_doc_id AND r.role = 'customer'
    ) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- توليد رمز عشوائي آمن بطول 43 حرفاً (244 بت إنتروبي من CSPRNG)
  v_raw_token := replace(
    rtrim(translate(encode(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()), 'base64'), '+/', '-_'), '='),
    E'\n', ''
  );
  v_hash := encode(sha256(convert_to(v_raw_token, 'UTF8')), 'hex');
  v_prefix := left(v_raw_token, 8);
  v_expires_at := now() + make_interval(days => v_expires_days);

  INSERT INTO app.public_share_tokens (
    company_id, id, doc_type, doc_id, token_hash, token_prefix,
    date_from, date_to, expires_at, created_by
  ) VALUES (
    c, v_id, v_doc_type, v_doc_id, v_hash, v_prefix,
    v_date_from, v_date_to, v_expires_at, app.user_id()
  );

  INSERT INTO app.public_share_token_index (token_hash, company_id, token_id)
  VALUES (v_hash, c, v_id);

  PERFORM app_private.record_company_event(c, app.user_id(), 'public_share_created', v_id);

  RETURN jsonb_build_object(
    'type', 'public_share_token',
    'id', v_id,
    'token', v_raw_token,
    'tokenPrefix', v_prefix,
    'docType', v_doc_type,
    'docId', v_doc_id,
    'expiresAt', v_expires_at,
    'sharePath', '/share.html?t=' || v_raw_token
  );
END $$;

-- =============================================================================
-- 5) أمر إلغاء رابط مشاركة عام (share.revoke_link)
-- =============================================================================
CREATE OR REPLACE FUNCTION app_private.do_share_revoke_link(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_token_id uuid := (p ->> 'token_id')::uuid;
  r app.public_share_tokens;
  v_branch uuid;
  v_revoked_at timestamptz;
BEGIN
  SELECT * INTO r
  FROM app.public_share_tokens t
  WHERE t.company_id = c AND t.id = v_token_id
  FOR UPDATE;

  IF r.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;

  IF r.doc_type = 'sales_invoice' THEN
    IF NOT app_private.has_any_scope('{company.manage}') THEN
      SELECT x.branch_id INTO v_branch FROM app.sales_invoices x WHERE x.company_id = c AND x.id = r.doc_id;
      IF v_branch IS NOT NULL THEN
        IF NOT app_private.sales_can_view(v_branch) THEN
          PERFORM app_private.require_any('sales.view');
          RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
      ELSIF NOT app_private.has_any_scope('{sales.view,sales.create,sales.post}') THEN
        PERFORM app_private.require_any('sales.view');
      END IF;
    END IF;
  ELSIF r.doc_type = 'quotation' THEN
    IF NOT app_private.has_any_scope('{company.manage}') THEN
      SELECT x.branch_id INTO v_branch FROM app.commercial_docs x WHERE x.company_id = c AND x.id = r.doc_id AND x.doc_type = 'quotation';
      IF v_branch IS NOT NULL THEN
        IF NOT app_private.sales_can_view(v_branch) THEN
          PERFORM app_private.require_any('sales.view');
          RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
      ELSIF NOT app_private.has_any_scope('{sales.view,sales.create,sales.post}') THEN
        PERFORM app_private.require_any('sales.view');
      END IF;
    END IF;
  ELSE
    IF NOT app_private.has_any_scope('{reports.finance,customers.view,company.manage}') THEN
      PERFORM app_private.require_any('customers.view');
    END IF;
  END IF;

  v_revoked_at := coalesce(r.revoked_at, now());
  IF r.revoked_at IS NULL THEN
    UPDATE app.public_share_tokens
    SET revoked_at = v_revoked_at, revoked_by = app.user_id()
    WHERE company_id = c AND id = v_token_id;
    PERFORM app_private.record_company_event(c, app.user_id(), 'public_share_revoked', v_token_id);
  END IF;

  RETURN jsonb_build_object(
    'type', 'public_share_token',
    'id', v_token_id,
    'revoked', true,
    'revokedAt', v_revoked_at
  );
END $$;

-- =============================================================================
-- 6) قراءة قائمة الروابط المنشأة لمستند داخل لوحة التحكم (دون إرجاع token_hash)
-- =============================================================================
CREATE OR REPLACE FUNCTION app.list_share_links(p_doc_type text, p_doc_id uuid, p_after uuid)
RETURNS TABLE (
  id uuid,
  doc_type text,
  doc_id uuid,
  token_prefix text,
  date_from date,
  date_to date,
  expires_at timestamptz,
  revoked_at timestamptz,
  views_count integer,
  last_viewed_at timestamptz,
  created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_can_sales boolean := app_private.has_any_scope('{sales.view,sales.create,sales.post,company.manage}');
  v_can_stmt boolean := app_private.has_any_scope('{reports.finance,customers.view,company.manage}');
BEGIN
  IF NOT (v_can_sales OR v_can_stmt) THEN
    PERFORM app_private.require_any('sales.view');
  END IF;
  IF p_doc_type IS NOT NULL AND p_doc_type NOT IN ('sales_invoice', 'quotation', 'customer_statement') THEN
    PERFORM app_private.invalid('doc_type');
  END IF;
  IF p_doc_type IN ('sales_invoice', 'quotation') AND NOT v_can_sales THEN
    PERFORM app_private.require_any('sales.view');
  END IF;
  IF p_doc_type = 'customer_statement' AND NOT v_can_stmt THEN
    PERFORM app_private.require_any('customers.view');
  END IF;

  RETURN QUERY
  SELECT
    t.id, t.doc_type, t.doc_id, t.token_prefix,
    t.date_from, t.date_to, t.expires_at, t.revoked_at,
    t.views_count, t.last_viewed_at, t.created_at
  FROM app.public_share_tokens t
  WHERE t.company_id = c
    AND (p_doc_type IS NULL OR t.doc_type = p_doc_type)
    AND (
      (t.doc_type IN ('sales_invoice', 'quotation') AND v_can_sales)
      OR (t.doc_type = 'customer_statement' AND v_can_stmt)
    )
    AND (p_doc_id IS NULL OR t.doc_id = p_doc_id)
    AND (p_after IS NULL OR t.id < p_after)
  ORDER BY t.id DESC
  LIMIT 51;
END $$;

REVOKE ALL ON FUNCTION app.list_share_links(text, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_share_links(text, uuid, uuid) TO qayd_app;

-- =============================================================================
-- 7) القراءة العامة الآمنة للمستند عبر الرمز (app.read_public_share)
--    لا تُرجع أبداً حقول التكلفة أو الهامش أو القيود الداخلية أو الحسابات.
-- =============================================================================
CREATE OR REPLACE FUNCTION app.read_public_share(p_token text, p_ip_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_tok text := btrim(coalesce(p_token, ''));
  v_hash text;
  v_co uuid;
  v_token_id uuid;
  v_ip text := coalesce(NULLIF(btrim(coalesce(p_ip_hash, '')), ''), 'anon');
  tok app.public_share_tokens;
  v_company jsonb;
  v_inv app.sales_invoices;
  v_cd app.commercial_docs;
  v_party app.parties;
  v_lines jsonb;
  v_pay jsonb;
  v_doc jsonb;
  v_opening numeric(18,3);
  v_closing numeric(18,3);
BEGIN
  IF v_tok = '' OR v_tok !~ '^[A-Za-z0-9_-]{32,128}$' THEN
    RAISE EXCEPTION 'share link not found' USING ERRCODE = 'P0002';
  END IF;

  v_hash := encode(sha256(convert_to(v_tok, 'UTF8')), 'hex');

  SELECT ix.company_id, ix.token_id
  INTO v_co, v_token_id
  FROM app.public_share_token_index ix
  WHERE ix.token_hash = v_hash;

  IF v_co IS NULL THEN
    RAISE EXCEPTION 'share link not found' USING ERRCODE = 'P0002';
  END IF;

  -- توقيع سياق الشركة لتفعيل FORCE RLS بشكل صارم على الشركة المالكة للرابط فقط
  PERFORM app_private.sign_storefront_context(v_co, NULL);

  -- حماية ضد الإغراق أو التخمين: 60 قراءة لكل عنوان IP كل 10 دقائق
  IF NOT app_private.store_rate_hit(v_co, 'share:ip:' || v_ip, 60, 600) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT_SHARE';
  END IF;

  SELECT * INTO tok
  FROM app.public_share_tokens t
  WHERE t.company_id = v_co AND t.id = v_token_id;

  IF tok.id IS NULL THEN
    RAISE EXCEPTION 'share link not found' USING ERRCODE = 'P0002';
  END IF;
  IF tok.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'share link revoked' USING ERRCODE = 'QDSTA', DETAIL = 'SHARE_REVOKED';
  END IF;
  IF tok.expires_at IS NOT NULL AND tok.expires_at <= now() THEN
    RAISE EXCEPTION 'share link expired' USING ERRCODE = 'QDSTA', DETAIL = 'SHARE_EXPIRED';
  END IF;

  UPDATE app.public_share_tokens
  SET views_count = views_count + 1,
      last_viewed_at = now()
  WHERE company_id = v_co AND id = v_token_id;

  SELECT jsonb_build_object(
    'name', co.name,
    'currency', co.base_currency,
    'footer', (SELECT ps.receipt_footer FROM app.pos_settings ps WHERE ps.company_id = co.id),
    'whatsapp', (SELECT ss.whatsapp_phone FROM app.store_settings ss WHERE ss.company_id = co.id AND ss.is_enabled = true)
  )
  INTO v_company
  FROM app.companies co
  WHERE co.id = v_co;

  -- ── (أ) فاتورة مبيعات (خالية تماماً من حقول التكلفة والهامش والقيود) ──
  IF tok.doc_type = 'sales_invoice' THEN
    SELECT * INTO v_inv
    FROM app.sales_invoices i
    WHERE i.company_id = v_co AND i.id = tok.doc_id;
    IF v_inv.id IS NULL THEN
      RAISE EXCEPTION 'document not found' USING ERRCODE = 'P0002';
    END IF;

    IF v_inv.status = 'posted' THEN
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'line', l.line_no,
        'name', pr.name,
        'label', v.label,
        'sku', v.sku,
        'unit', l.unit,
        'qty', l.qty,
        'price', l.price,
        'discount', l.discount_pct,
        'net', l.net
      ) ORDER BY l.line_no), '[]'::jsonb)
      INTO v_lines
      FROM app.sales_invoice_lines l
      JOIN app.product_variants v ON v.company_id = l.company_id AND v.id = l.variant_id
      JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id
      WHERE l.company_id = v_co AND l.invoice_id = v_inv.id;

      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'method', p.method,
        'amount', p.amount
      ) ORDER BY p.method), '[]'::jsonb)
      INTO v_pay
      FROM app.sales_invoice_payments p
      WHERE p.company_id = v_co AND p.invoice_id = v_inv.id;
    ELSE
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'line', ord,
        'name', coalesce((SELECT pr.name FROM app.product_variants v JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id WHERE v.company_id = v_co AND v.id = NULLIF(x ->> 'variant', '')::uuid), 'صنف'),
        'label', (SELECT v.label FROM app.product_variants v WHERE v.company_id = v_co AND v.id = NULLIF(x ->> 'variant', '')::uuid),
        'unit', x ->> 'unit',
        'qty', coalesce((x ->> 'qty')::numeric, 0),
        'price', coalesce((x ->> 'price')::numeric, 0),
        'discount', coalesce((x ->> 'discount')::numeric, 0),
        'net', round(coalesce((x ->> 'qty')::numeric, 0) * coalesce((x ->> 'price')::numeric, 0) * (1 - coalesce((x ->> 'discount')::numeric, 0) / 100.0), 3)
      ) ORDER BY ord), '[]'::jsonb)
      INTO v_lines
      FROM jsonb_array_elements(coalesce(v_inv.body -> 'lines', '[]'::jsonb)) WITH ORDINALITY AS t(x, ord);
      v_pay := '[]'::jsonb;
    END IF;

    v_doc := jsonb_build_object(
      'number', CASE WHEN v_inv.no IS NOT NULL THEN app_private.document_number(v_inv.branch_id, 'invoice', v_inv.year, v_inv.no) END,
      'status', v_inv.status,
      'date', v_inv.doc_date,
      'dueDate', v_inv.due_date,
      'branchName', (SELECT b.name FROM app.branches b WHERE b.company_id = v_co AND b.id = v_inv.branch_id),
      'customerName', (SELECT p.name FROM app.parties p WHERE p.company_id = v_co AND p.id = v_inv.customer_id),
      'customerPhone', (SELECT p.phone FROM app.parties p WHERE p.company_id = v_co AND p.id = v_inv.customer_id),
      'note', v_inv.note,
      'subtotal', v_inv.subtotal,
      'discount', v_inv.discount,
      'discountPct', v_inv.discount_pct,
      'tax', v_inv.tax,
      'total', v_inv.total,
      'cash', v_inv.cash,
      'card', v_inv.card,
      'credit', v_inv.credit,
      'lines', v_lines,
      'payments', v_pay
    );

  -- ── (ب) عرض سعر (Quotation) من المستندات التجارية ──
  ELSIF tok.doc_type = 'quotation' THEN
    SELECT * INTO v_cd
    FROM app.commercial_docs d
    WHERE d.company_id = v_co AND d.id = tok.doc_id AND d.doc_type = 'quotation';
    IF v_cd.id IS NULL THEN
      RAISE EXCEPTION 'document not found' USING ERRCODE = 'P0002';
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'line', ord,
      'description', coalesce(x ->> 'description', 'بند'),
      'qty', round(coalesce((x ->> 'qty')::numeric, 0), 3),
      'price', round(coalesce((x ->> 'price')::numeric, 0), 3),
      'total', round(coalesce((x ->> 'qty')::numeric, 0) * coalesce((x ->> 'price')::numeric, 0), 3)
    ) ORDER BY ord), '[]'::jsonb)
    INTO v_lines
    FROM jsonb_array_elements(coalesce(v_cd.lines, '[]'::jsonb)) WITH ORDINALITY AS t(x, ord);

    v_doc := jsonb_build_object(
      'number', v_cd.doc_no,
      'patternName', v_cd.pattern_name,
      'status', v_cd.status,
      'date', v_cd.doc_date,
      'validUntil', v_cd.valid_until,
      'branchName', (SELECT b.name FROM app.branches b WHERE b.company_id = v_co AND b.id = v_cd.branch_id),
      'customerName', (SELECT p.name FROM app.parties p WHERE p.company_id = v_co AND p.id = v_cd.party_id),
      'customerPhone', (SELECT p.phone FROM app.parties p WHERE p.company_id = v_co AND p.id = v_cd.party_id),
      'notes', v_cd.notes,
      'subtotal', v_cd.subtotal,
      'discount', v_cd.discount,
      'total', v_cd.total,
      'lines', v_lines
    );

  -- ── (ج) كشف حساب عميل (ذمم مدينة فقط، دون أي معرّفات حسابات داخلية) ──
  ELSIF tok.doc_type = 'customer_statement' THEN
    SELECT p.* INTO v_party
    FROM app.parties p
    JOIN app.party_roles r ON r.company_id = p.company_id AND r.party_id = p.id AND r.role = 'customer'
    WHERE p.company_id = v_co AND p.id = tok.doc_id;
    IF v_party.id IS NULL THEN
      RAISE EXCEPTION 'document not found' USING ERRCODE = 'P0002';
    END IF;

    WITH rec_lines AS (
      SELECT
        jl.entry_date,
        jl.entry_id,
        jl.line_no,
        e.year,
        e.no,
        e.source_type,
        coalesce(jl.memo, e.description, '') AS description,
        jl.amount
      FROM app.journal_lines jl
      JOIN app.journal_entries e ON e.company_id = jl.company_id AND e.id = jl.entry_id
      JOIN app.accounts a ON a.company_id = jl.company_id AND a.id = jl.account_id
      WHERE jl.company_id = v_co
        AND jl.party_id = v_party.id
        AND jl.book = 'main'
        AND a.control_kind = 'receivable'
    ),
    op_val AS (
      SELECT coalesce(sum(amount), 0)::numeric(18,3) AS val
      FROM rec_lines
      WHERE tok.date_from IS NOT NULL AND entry_date < tok.date_from
    ),
    in_range AS (
      SELECT
        entry_date,
        entry_id,
        line_no,
        year::text || '/' || lpad(no::text, 5, '0') AS ref_no,
        source_type,
        description,
        CASE WHEN amount > 0 THEN amount ELSE 0::numeric(18,3) END AS debit,
        CASE WHEN amount < 0 THEN abs(amount) ELSE 0::numeric(18,3) END AS credit,
        (SELECT val FROM op_val) + sum(amount) OVER (ORDER BY entry_date, entry_id, line_no) AS running_balance
      FROM rec_lines
      WHERE (tok.date_from IS NULL OR entry_date >= tok.date_from)
        AND (tok.date_to IS NULL OR entry_date <= tok.date_to)
    )
    SELECT
      (SELECT val FROM op_val),
      coalesce((SELECT sum(amount) FROM rec_lines WHERE tok.date_to IS NULL OR entry_date <= tok.date_to), 0)::numeric(18,3),
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'date', ir.entry_date,
          'reference', ir.ref_no,
          'sourceType', ir.source_type,
          'description', ir.description,
          'debit', ir.debit,
          'credit', ir.credit,
          'balance', ir.running_balance
        ) ORDER BY ir.entry_date, ir.entry_id, ir.line_no)
        FROM in_range ir
      ), '[]'::jsonb)
    INTO v_opening, v_closing, v_lines;

    v_doc := jsonb_build_object(
      'customerName', v_party.name,
      'customerPhone', v_party.phone,
      'dateFrom', tok.date_from,
      'dateTo', tok.date_to,
      'opening', v_opening,
      'closing', v_closing,
      'lines', v_lines
    );
  END IF;

  RETURN jsonb_build_object(
    'docType', tok.doc_type,
    'expiresAt', tok.expires_at,
    'viewsCount', tok.views_count + 1,
    'company', v_company,
    'document', v_doc
  );
END $$;

REVOKE ALL ON FUNCTION app.read_public_share(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.read_public_share(text, text) TO qayd_app;
