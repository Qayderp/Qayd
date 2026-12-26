-- المرحلة 1 (المسار الأول): قوالب الطباعة الحرارية (80mm/58mm)، QR/الباركود، وإعدادات ملصقات الباركود ومعايرة الطابعة.
SET LOCAL ROLE qayd_owner;

-- 1. توسعة إعدادات نقطة البيع والطباعة (app.pos_settings) --------------------------------------------------------
ALTER TABLE app.pos_settings
  ADD COLUMN receipt_width text NOT NULL DEFAULT '80mm' CHECK (receipt_width IN ('80mm', '58mm')),
  ADD COLUMN receipt_header text CHECK (receipt_header IS NULL OR (receipt_header = btrim(receipt_header) AND char_length(receipt_header) >= 1 AND char_length(receipt_header) <= 200)),
  ADD COLUMN receipt_show_qr boolean NOT NULL DEFAULT true,
  ADD COLUMN receipt_show_barcode boolean NOT NULL DEFAULT true,
  ADD COLUMN receipt_paper_saving boolean NOT NULL DEFAULT false,
  ADD COLUMN label_preset text NOT NULL DEFAULT '50x30' CHECK (label_preset IN ('38x25', '50x30', '58x40', 'a4_24', 'shelf')),
  ADD COLUMN label_offset_x_mm numeric(4,1) NOT NULL DEFAULT 0 CHECK (label_offset_x_mm >= -15 AND label_offset_x_mm <= 15),
  ADD COLUMN label_offset_y_mm numeric(4,1) NOT NULL DEFAULT 0 CHECK (label_offset_y_mm >= -15 AND label_offset_y_mm <= 15),
  ADD COLUMN label_show_price boolean NOT NULL DEFAULT true,
  ADD COLUMN label_show_company boolean NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION app_private.pos_settings_of(p_company uuid) RETURNS app.pos_settings
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE s app.pos_settings;
BEGIN
  SELECT * INTO s FROM app.pos_settings x WHERE x.company_id = p_company;
  IF s.company_id IS NULL THEN
    s := ROW(
      p_company, 100, 5, 100, 50, NULL, 'nearest', false, '21', '22', 5, 5, 1000, 'compact', true, 1, now(), now(),
      30, NULL, true,
      '80mm', NULL, true, true, false, '50x30', 0, 0, true, true
    )::app.pos_settings;
    s.version := 0; -- لم يُحفظ بعد
  END IF;
  RETURN s;
END $$;

CREATE OR REPLACE FUNCTION app_private.do_pos_set_settings(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  s app.pos_settings := app_private.pos_settings_of(c);
  v_ver integer;
BEGIN
  PERFORM app_private.require('pos.settings.manage');
  IF p ? 'discount_max_pct' THEN s.discount_max_pct := app_private.pos_pct(p -> 'discount_max_pct', 'discount_max_pct'); END IF;
  IF p ? 'cash_difference_max' THEN s.cash_difference_max := app_private.parse_amount(p -> 'cash_difference_max', 'cash_difference_max'); END IF;
  IF p ? 'approve_cash_difference_max' THEN s.approve_cash_difference_max := app_private.parse_amount(p -> 'approve_cash_difference_max', 'approve_cash_difference_max'); END IF;
  IF p ? 'approve_discount_max_pct' THEN s.approve_discount_max_pct := app_private.pos_pct(p -> 'approve_discount_max_pct', 'approve_discount_max_pct'); END IF;
  IF p ? 'rounding_step' THEN
    s.rounding_step := CASE WHEN jsonb_typeof(p -> 'rounding_step') = 'null' THEN NULL ELSE app_private.parse_amount(p -> 'rounding_step', 'rounding_step') END;
    IF s.rounding_step IS NOT NULL AND s.rounding_step NOT IN (0.050, 0.100, 0.250, 0.500, 1.000) THEN
      PERFORM app_private.invalid('rounding_step');
    END IF;
  END IF;
  s.rounding_mode := coalesce(p ->> 'rounding_mode', s.rounding_mode);
  s.scale_enabled := coalesce((p ->> 'scale_enabled')::boolean, s.scale_enabled);
  s.scale_weight_prefix := coalesce(p ->> 'scale_weight_prefix', s.scale_weight_prefix);
  s.scale_price_prefix := coalesce(p ->> 'scale_price_prefix', s.scale_price_prefix);
  s.scale_plu_digits := coalesce((p ->> 'scale_plu_digits')::smallint, s.scale_plu_digits);
  s.scale_value_digits := 10 - s.scale_plu_digits;
  s.scale_divisor := coalesce((p ->> 'scale_divisor')::integer, s.scale_divisor);
  s.product_view := coalesce(p ->> 'product_view', s.product_view);
  s.scan_sound := coalesce((p ->> 'scan_sound')::boolean, s.scan_sound);
  s.default_payment_terms_days := coalesce((p ->> 'default_payment_terms_days')::smallint, s.default_payment_terms_days);
  IF p ? 'receipt_footer' THEN s.receipt_footer := nullif(btrim(coalesce(p ->> 'receipt_footer', '')), ''); END IF;
  s.print_on_checkout := coalesce((p ->> 'print_on_checkout')::boolean, s.print_on_checkout);
  -- حقول قوالب الإيصال والملصقات (0133)
  IF p ? 'receipt_width' THEN
    s.receipt_width := p ->> 'receipt_width';
    IF s.receipt_width NOT IN ('80mm', '58mm') THEN PERFORM app_private.invalid('receipt_width'); END IF;
  END IF;
  IF p ? 'receipt_header' THEN s.receipt_header := nullif(btrim(coalesce(p ->> 'receipt_header', '')), ''); END IF;
  s.receipt_show_qr := coalesce((p ->> 'receipt_show_qr')::boolean, s.receipt_show_qr);
  s.receipt_show_barcode := coalesce((p ->> 'receipt_show_barcode')::boolean, s.receipt_show_barcode);
  s.receipt_paper_saving := coalesce((p ->> 'receipt_paper_saving')::boolean, s.receipt_paper_saving);
  IF p ? 'label_preset' THEN
    s.label_preset := p ->> 'label_preset';
    IF s.label_preset NOT IN ('38x25', '50x30', '58x40', 'a4_24', 'shelf') THEN PERFORM app_private.invalid('label_preset'); END IF;
  END IF;
  IF p ? 'label_offset_x_mm' THEN
    s.label_offset_x_mm := round((p ->> 'label_offset_x_mm')::numeric, 1);
    IF s.label_offset_x_mm < -15 OR s.label_offset_x_mm > 15 THEN PERFORM app_private.invalid('label_offset_x_mm'); END IF;
  END IF;
  IF p ? 'label_offset_y_mm' THEN
    s.label_offset_y_mm := round((p ->> 'label_offset_y_mm')::numeric, 1);
    IF s.label_offset_y_mm < -15 OR s.label_offset_y_mm > 15 THEN PERFORM app_private.invalid('label_offset_y_mm'); END IF;
  END IF;
  s.label_show_price := coalesce((p ->> 'label_show_price')::boolean, s.label_show_price);
  s.label_show_company := coalesce((p ->> 'label_show_company')::boolean, s.label_show_company);

  INSERT INTO app.pos_settings AS x (
    company_id, discount_max_pct, cash_difference_max, approve_cash_difference_max, approve_discount_max_pct,
    rounding_step, rounding_mode, scale_enabled, scale_weight_prefix, scale_price_prefix, scale_plu_digits,
    scale_value_digits, scale_divisor, product_view, scan_sound, default_payment_terms_days, receipt_footer, print_on_checkout,
    receipt_width, receipt_header, receipt_show_qr, receipt_show_barcode, receipt_paper_saving,
    label_preset, label_offset_x_mm, label_offset_y_mm, label_show_price, label_show_company
  )
  VALUES (
    c, s.discount_max_pct, s.cash_difference_max, s.approve_cash_difference_max, s.approve_discount_max_pct,
    s.rounding_step, s.rounding_mode, s.scale_enabled, s.scale_weight_prefix, s.scale_price_prefix, s.scale_plu_digits,
    s.scale_value_digits, s.scale_divisor, s.product_view, s.scan_sound, s.default_payment_terms_days, s.receipt_footer, s.print_on_checkout,
    s.receipt_width, s.receipt_header, s.receipt_show_qr, s.receipt_show_barcode, s.receipt_paper_saving,
    s.label_preset, s.label_offset_x_mm, s.label_offset_y_mm, s.label_show_price, s.label_show_company
  )
  ON CONFLICT (company_id) DO UPDATE SET
    discount_max_pct = EXCLUDED.discount_max_pct,
    cash_difference_max = EXCLUDED.cash_difference_max,
    approve_cash_difference_max = EXCLUDED.approve_cash_difference_max,
    approve_discount_max_pct = EXCLUDED.approve_discount_max_pct,
    rounding_step = EXCLUDED.rounding_step,
    rounding_mode = EXCLUDED.rounding_mode,
    scale_enabled = EXCLUDED.scale_enabled,
    scale_weight_prefix = EXCLUDED.scale_weight_prefix,
    scale_price_prefix = EXCLUDED.scale_price_prefix,
    scale_plu_digits = EXCLUDED.scale_plu_digits,
    scale_value_digits = EXCLUDED.scale_value_digits,
    scale_divisor = EXCLUDED.scale_divisor,
    product_view = EXCLUDED.product_view,
    scan_sound = EXCLUDED.scan_sound,
    default_payment_terms_days = EXCLUDED.default_payment_terms_days,
    receipt_footer = EXCLUDED.receipt_footer,
    print_on_checkout = EXCLUDED.print_on_checkout,
    receipt_width = EXCLUDED.receipt_width,
    receipt_header = EXCLUDED.receipt_header,
    receipt_show_qr = EXCLUDED.receipt_show_qr,
    receipt_show_barcode = EXCLUDED.receipt_show_barcode,
    receipt_paper_saving = EXCLUDED.receipt_paper_saving,
    label_preset = EXCLUDED.label_preset,
    label_offset_x_mm = EXCLUDED.label_offset_x_mm,
    label_offset_y_mm = EXCLUDED.label_offset_y_mm,
    label_show_price = EXCLUDED.label_show_price,
    label_show_company = EXCLUDED.label_show_company,
    version = x.version + 1
  RETURNING x.version INTO v_ver;
  PERFORM app_private.record_company_event(c, app.user_id(), 'pos_settings_set', c);
  RETURN app_private.res('pos_settings', c, v_ver);
END $$;

ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
UPDATE app.command_types
SET payload_keys = payload_keys || '{receipt_width,receipt_header,receipt_show_qr,receipt_show_barcode,receipt_paper_saving,label_preset,label_offset_x_mm,label_offset_y_mm,label_show_price,label_show_company}'::text[]
WHERE type = 'pos.set_settings';
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- 2. تجميع بيانات المتجر والطباعة في إيصالات البيع والمرتجع -------------------------------------------------------
CREATE FUNCTION app_private.store_print_json(p_company uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  s app.pos_settings := app_private.pos_settings_of(p_company);
BEGIN
  RETURN jsonb_build_object(
    'name', (SELECT c.name FROM app.companies c WHERE c.id = p_company),
    'header', s.receipt_header,
    'footer', s.receipt_footer,
    'currency', (SELECT c.base_currency FROM app.companies c WHERE c.id = p_company),
    'receiptWidth', s.receipt_width,
    'showQr', s.receipt_show_qr,
    'showBarcode', s.receipt_show_barcode,
    'paperSaving', s.receipt_paper_saving
  );
END $$;

CREATE OR REPLACE FUNCTION app_private.sales_invoice_json(i app.sales_invoices) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_lines jsonb;
  v_pay jsonb;
  e jsonb;
  k integer := 0;
  pz record;
  v_price numeric;
  v_src text;
  v_d numeric;
BEGIN
  IF i.status = 'posted' THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('line', l.line_no, 'variant', l.variant_id, 'name', pr.name, 'label', v.label, 'sku', v.sku, 'unit', l.unit,
      'factor', l.factor, 'qty', l.qty, 'price', l.price, 'source', l.source, 'discount', l.discount_pct, 'gross', l.gross, 'net', l.net, 'stock', l.stock) ORDER BY l.line_no), '[]')
    INTO v_lines FROM app.sales_invoice_lines l
    JOIN app.product_variants v ON v.company_id = l.company_id AND v.id = l.variant_id
    JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id
    WHERE l.company_id = i.company_id AND l.invoice_id = i.id;
    SELECT coalesce(jsonb_agg(jsonb_build_object('method', p.method, 'amount', p.amount, 'treasury', p.treasury_id, 'treasuryName', t.name) ORDER BY p.method), '[]')
    INTO v_pay FROM app.sales_invoice_payments p LEFT JOIN app.treasuries t ON t.company_id = p.company_id AND t.id = p.treasury_id
    WHERE p.company_id = i.company_id AND p.invoice_id = i.id;
  ELSE
    v_lines := '[]';
    FOR e IN SELECT x FROM jsonb_array_elements(coalesce(i.body -> 'lines', '[]')) x LOOP
      k := k + 1;
      SELECT * INTO pz FROM app_private.resolve_price_core((e ->> 'variant')::uuid, e ->> 'unit', i.customer_id, i.branch_id, i.doc_date);
      v_price := coalesce((e ->> 'price')::numeric, pz.price);
      v_src := CASE WHEN e ? 'price' AND (e ->> 'price')::numeric IS DISTINCT FROM pz.price THEN 'manual' ELSE pz.source END;
      v_d := coalesce((e ->> 'discount')::numeric, 0);
      v_lines := v_lines || jsonb_build_array(jsonb_build_object('line', k, 'variant', e ->> 'variant',
        'name', (SELECT pr.name FROM app.product_variants v JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id WHERE v.company_id = i.company_id AND v.id = (e ->> 'variant')::uuid),
        'label', (SELECT v.label FROM app.product_variants v WHERE v.company_id = i.company_id AND v.id = (e ->> 'variant')::uuid),
        'unit', coalesce(pz.unit, e ->> 'unit'), 'factor', pz.factor, 'qty', (e ->> 'qty')::numeric, 'price', v_price, 'manualPrice', e -> 'price', 'source', v_src,
        'discount', v_d, 'net', CASE WHEN v_price IS NOT NULL THEN round((e ->> 'qty')::numeric * v_price * (1 - v_d / 100), 3) END, 'serials', e -> 'serials'));
    END LOOP;
    v_pay := '[]';
  END IF;
  RETURN jsonb_build_object(
    'id', i.id, 'status', i.status, 'channel', i.channel, 'version', i.version,
    'number', CASE WHEN i.no IS NOT NULL THEN app_private.document_number(i.branch_id, 'invoice', i.year, i.no) END,
    'date', i.doc_date, 'dueDate', i.due_date, 'branch', i.branch_id, 'branchName', (SELECT b.name FROM app.branches b WHERE b.company_id = i.company_id AND b.id = i.branch_id),
    'warehouse', i.warehouse_id, 'register', i.register_id, 'registerName', (SELECT r.name FROM app.pos_registers r WHERE r.company_id = i.company_id AND r.id = i.register_id),
    'shift', i.shift_id, 'customer', i.customer_id, 'customerName', (SELECT p.name FROM app.parties p WHERE p.company_id = i.company_id AND p.id = i.customer_id),
    'customerPhone', (SELECT p.phone FROM app.parties p WHERE p.company_id = i.company_id AND p.id = i.customer_id),
    'rep', i.sales_rep_id, 'repName', (SELECT p.name FROM app.parties p WHERE p.company_id = i.company_id AND p.id = i.sales_rep_id),
    'marketer', i.marketer_id, 'marketerName', (SELECT p.name FROM app.parties p WHERE p.company_id = i.company_id AND p.id = i.marketer_id),
    'reservation', i.reservation_id, 'note', i.note, 'discountPct', i.discount_pct,
    'subtotal', i.subtotal, 'discount', i.discount, 'tax', i.tax, 'total', i.total, 'cash', i.cash, 'card', i.card, 'credit', i.credit,
    'rounding', i.rounding, 'tendered', i.tendered, 'change', i.change_due, 'reprints', i.reprints, 'entry', i.entry_id, 'stockDocument', i.stock_document_id,
    'pay', CASE WHEN i.status = 'draft' THEN i.body -> 'pay' END, 'repManual', coalesce((i.body ->> 'rep_manual')::boolean, false),
    'cashier', (SELECT n.display_name FROM app.company_memberships m, app_private.member_names(m.company_id, ARRAY[m.id]) n WHERE m.company_id = i.company_id AND m.user_id = i.posted_by), 'postedAt', i.posted_at,
    'lines', v_lines, 'payments', v_pay,
    'store', app_private.store_print_json(i.company_id));
END $$;

CREATE OR REPLACE FUNCTION app_private.sales_return_json(r app.sales_returns) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
  SELECT jsonb_build_object(
    'id', r.id, 'status', r.status, 'channel', r.channel, 'version', r.version, 'kind', CASE WHEN r.invoice_id IS NULL THEN 'no_invoice' ELSE 'invoice' END,
    'number', CASE WHEN r.no IS NOT NULL THEN app_private.document_number(r.branch_id, 'sales_return', r.year, r.no) END,
    'date', r.doc_date, 'branch', r.branch_id, 'branchName', (SELECT b.name FROM app.branches b WHERE b.company_id = r.company_id AND b.id = r.branch_id),
    'warehouse', r.warehouse_id, 'quarantine', r.quarantine_id, 'register', r.register_id,
    'registerName', (SELECT g.name FROM app.pos_registers g WHERE g.company_id = r.company_id AND g.id = r.register_id), 'shift', r.shift_id,
    'invoice', r.invoice_id, 'invoiceNumber', (SELECT app_private.document_number(i.branch_id, 'invoice', i.year, i.no) FROM app.sales_invoices i
      WHERE i.company_id = r.company_id AND i.id = r.invoice_id AND i.no IS NOT NULL),
    'invoiceDate', (SELECT i.doc_date FROM app.sales_invoices i WHERE i.company_id = r.company_id AND i.id = r.invoice_id),
    'customer', r.customer_id, 'customerName', (SELECT p.name FROM app.parties p WHERE p.company_id = r.company_id AND p.id = r.customer_id),
    'customerPhone', (SELECT p.phone FROM app.parties p WHERE p.company_id = r.company_id AND p.id = r.customer_id),
    'repName', (SELECT p.name FROM app.parties p WHERE p.company_id = r.company_id AND p.id = r.sales_rep_id),
    'exchange', r.exchange_id, 'exchangeInvoice', (SELECT jsonb_build_object('id', i.id, 'number', app_private.document_number(i.branch_id, 'invoice', i.year, i.no), 'total', i.total)
      FROM app.sales_invoices i WHERE i.company_id = r.company_id AND i.exchange_id = r.exchange_id AND r.exchange_id IS NOT NULL),
    'note', r.note, 'late', r.late, 'gross', r.gross, 'discount', r.discount, 'total', r.total, 'cash', r.cash, 'rounding', r.rounding,
    'credit', r.credit, 'storeCredit', r.store_credit, 'cost', r.cost, 'reprints', r.reprints, 'entry', r.entry_id, 'stockDocument', r.stock_document_id,
    'cashier', (SELECT n.display_name FROM app.company_memberships m, app_private.member_names(m.company_id, ARRAY[m.id]) n
      WHERE m.company_id = r.company_id AND m.user_id = r.posted_by), 'postedAt', r.posted_at,
    'refund', CASE WHEN r.status = 'draft' THEN r.body ->> 'refund' END, 'cashTreasury', CASE WHEN r.status = 'draft' THEN r.body ->> 'cash_treasury' END,
    'lines', CASE WHEN r.status = 'posted' THEN (SELECT coalesce(jsonb_agg(jsonb_build_object('line', l.line_no, 'invoiceLine', l.invoice_line_no,
        'variant', l.variant_id, 'name', pr.name, 'label', v.label, 'unit', l.unit, 'qty', l.qty, 'baseQty', l.base_qty, 'price', l.price, 'source', l.price_source,
        'gross', l.gross, 'lineDiscount', l.line_discount, 'invoiceDiscountShare', l.invoice_discount_share, 'net', l.net, 'returnable', l.returnable,
        'inspected', (SELECT coalesce(sum(x.base_qty), 0) FROM app.return_inspections x WHERE x.company_id = l.company_id AND x.return_id = l.return_id AND x.line_no = l.line_no))
        ORDER BY l.line_no), '[]')
      FROM app.sales_return_lines l JOIN app.product_variants v ON v.company_id = l.company_id AND v.id = l.variant_id
      JOIN app.products pr ON pr.company_id = v.company_id AND pr.id = v.product_id WHERE l.company_id = r.company_id AND l.return_id = r.id)
      ELSE coalesce(r.body -> 'lines', '[]') END,
    'refunds', (SELECT coalesce(jsonb_agg(jsonb_build_object('method', f.method, 'amount', f.amount, 'treasury', f.treasury_id, 'treasuryName', t.name) ORDER BY f.method), '[]')
      FROM app.sales_return_refunds f LEFT JOIN app.treasuries t ON t.company_id = f.company_id AND t.id = f.treasury_id
      WHERE f.company_id = r.company_id AND f.return_id = r.id),
    'store', app_private.store_print_json(r.company_id))
$$;
