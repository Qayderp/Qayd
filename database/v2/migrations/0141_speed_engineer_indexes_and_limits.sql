SET LOCAL ROLE qayd_owner;

-- ============================================================================
-- 0141_speed_engineer_indexes_and_limits.sql
-- الدفعة 2 (Speed-1): فهارس المفاتيح الأجنبية للجداول الحركية والجديدة + حدود LIMIT آمنة
-- ============================================================================

-- 1) فهارس المفاتيح الأجنبية على الجداول الحركية عالية النمو (Tier M)
CREATE INDEX IF NOT EXISTS journal_lines_company_party_idx ON app.journal_lines (company_id, party_id);
CREATE INDEX IF NOT EXISTS journal_lines_company_treasury_idx ON app.journal_lines (company_id, treasury_id);

CREATE INDEX IF NOT EXISTS sales_invoices_company_customer_idx ON app.sales_invoices (company_id, customer_id);
CREATE INDEX IF NOT EXISTS sales_invoices_company_entry_idx ON app.sales_invoices (company_id, entry_id);
CREATE INDEX IF NOT EXISTS sales_invoices_company_shift_idx ON app.sales_invoices (company_id, shift_id);
CREATE INDEX IF NOT EXISTS sales_invoices_company_register_idx ON app.sales_invoices (company_id, register_id);
CREATE INDEX IF NOT EXISTS sales_invoices_company_stock_doc_idx ON app.sales_invoices (company_id, stock_document_id);
CREATE INDEX IF NOT EXISTS sales_invoices_company_rep_idx ON app.sales_invoices (company_id, sales_rep_id);
CREATE INDEX IF NOT EXISTS sales_invoices_company_courier_idx ON app.sales_invoices (company_id, courier_id);
CREATE INDEX IF NOT EXISTS sales_invoices_company_shipment_idx ON app.sales_invoices (company_id, shipment_id);
CREATE INDEX IF NOT EXISTS sales_invoices_company_marketer_idx ON app.sales_invoices (company_id, marketer_id);
CREATE INDEX IF NOT EXISTS sales_invoices_company_reservation_idx ON app.sales_invoices (company_id, reservation_id);

CREATE INDEX IF NOT EXISTS sales_returns_company_customer_idx ON app.sales_returns (company_id, customer_id);
CREATE INDEX IF NOT EXISTS sales_returns_company_invoice_idx ON app.sales_returns (company_id, invoice_id);
CREATE INDEX IF NOT EXISTS sales_returns_company_entry_idx ON app.sales_returns (company_id, entry_id);
CREATE INDEX IF NOT EXISTS sales_returns_company_shift_idx ON app.sales_returns (company_id, shift_id);
CREATE INDEX IF NOT EXISTS sales_returns_company_register_idx ON app.sales_returns (company_id, register_id);
CREATE INDEX IF NOT EXISTS sales_returns_company_stock_doc_idx ON app.sales_returns (company_id, stock_document_id);
CREATE INDEX IF NOT EXISTS sales_returns_company_rep_idx ON app.sales_returns (company_id, sales_rep_id);
CREATE INDEX IF NOT EXISTS sales_returns_company_marketer_idx ON app.sales_returns (company_id, marketer_id);
CREATE INDEX IF NOT EXISTS sales_returns_company_quarantine_idx ON app.sales_returns (company_id, quarantine_id);

CREATE INDEX IF NOT EXISTS purchase_invoices_company_supplier_idx ON app.purchase_invoices (company_id, supplier_id);
CREATE INDEX IF NOT EXISTS purchase_invoices_company_payment_idx ON app.purchase_invoices (company_id, payment_id);
CREATE INDEX IF NOT EXISTS purchase_invoices_company_treasury_idx ON app.purchase_invoices (company_id, treasury_id);
CREATE INDEX IF NOT EXISTS purchase_invoices_company_stock_doc_idx ON app.purchase_invoices (company_id, stock_document_id);
CREATE INDEX IF NOT EXISTS purchase_invoices_company_rev_stock_doc_idx ON app.purchase_invoices (company_id, reversal_stock_document_id);
CREATE INDEX IF NOT EXISTS purchase_invoices_company_var_stock_doc_idx ON app.purchase_invoices (company_id, variance_stock_document_id);
CREATE INDEX IF NOT EXISTS purchase_invoices_company_rev_var_stock_doc_idx ON app.purchase_invoices (company_id, reversal_variance_stock_document_id);

CREATE INDEX IF NOT EXISTS purchase_receipts_company_order_idx ON app.purchase_receipts (company_id, order_id);
CREATE INDEX IF NOT EXISTS purchase_receipts_company_supplier_idx ON app.purchase_receipts (company_id, supplier_id);
CREATE INDEX IF NOT EXISTS purchase_receipts_company_stock_doc_idx ON app.purchase_receipts (company_id, stock_document_id);
CREATE INDEX IF NOT EXISTS purchase_receipts_company_rev_stock_doc_idx ON app.purchase_receipts (company_id, reversal_stock_document_id);

CREATE INDEX IF NOT EXISTS purchase_orders_company_supplier_idx ON app.purchase_orders (company_id, supplier_id);

CREATE INDEX IF NOT EXISTS shipments_company_invoice_idx ON app.shipments (company_id, invoice_id);
CREATE INDEX IF NOT EXISTS shipments_company_return_idx ON app.shipments (company_id, return_id);
CREATE INDEX IF NOT EXISTS shipments_company_manifest_idx ON app.shipments (company_id, manifest_id);
CREATE INDEX IF NOT EXISTS shipments_company_operator_party_idx ON app.shipments (company_id, operator_party_id);
CREATE INDEX IF NOT EXISTS shipments_company_fee_entry_idx ON app.shipments (company_id, fee_entry_id);
CREATE INDEX IF NOT EXISTS shipments_company_loss_entry_idx ON app.shipments (company_id, loss_entry_id);
CREATE INDEX IF NOT EXISTS shipments_company_quarantine_idx ON app.shipments (company_id, quarantine_id);
CREATE INDEX IF NOT EXISTS shipments_company_return_doc_idx ON app.shipments (company_id, return_document_id);
CREATE INDEX IF NOT EXISTS shipments_company_handover_doc_idx ON app.shipments (company_id, handover_document_id);
CREATE INDEX IF NOT EXISTS shipments_dispatched_by_idx ON app.shipments (dispatched_by);

CREATE INDEX IF NOT EXISTS expenses_company_account_idx ON app.expenses (company_id, account_id);
CREATE INDEX IF NOT EXISTS expenses_company_entry_idx ON app.expenses (company_id, entry_id);
CREATE INDEX IF NOT EXISTS expenses_company_party_idx ON app.expenses (company_id, party_id);
CREATE INDEX IF NOT EXISTS expenses_company_treasury_idx ON app.expenses (company_id, treasury_id);
CREATE INDEX IF NOT EXISTS expenses_company_cost_center_idx ON app.expenses (company_id, cost_center_id);
CREATE INDEX IF NOT EXISTS expenses_company_rev_entry_idx ON app.expenses (company_id, reversal_entry_id);
CREATE INDEX IF NOT EXISTS expenses_reversed_by_idx ON app.expenses (reversed_by);

CREATE INDEX IF NOT EXISTS products_company_category_idx ON app.products (company_id, category_id);
CREATE INDEX IF NOT EXISTS products_company_brand_idx ON app.products (company_id, brand_id);
CREATE INDEX IF NOT EXISTS products_company_activity_idx ON app.products (company_id, activity_id);

-- 2) فهارس المفاتيح الأجنبية للجداول الجديدة (0135 / 0136) وجدول device_challenges
CREATE INDEX IF NOT EXISTS cheques_company_party_idx ON app.cheques (company_id, party_id);
CREATE INDEX IF NOT EXISTS cheques_company_treasury_idx ON app.cheques (company_id, treasury_id);
CREATE INDEX IF NOT EXISTS cheques_company_branch_idx ON app.cheques (company_id, branch_id);
CREATE INDEX IF NOT EXISTS cheques_company_entry_idx ON app.cheques (company_id, entry_id);
CREATE INDEX IF NOT EXISTS cheques_company_counter_account_idx ON app.cheques (company_id, counter_account_id);
CREATE INDEX IF NOT EXISTS cheques_company_endorsed_account_idx ON app.cheques (company_id, endorsed_account_id);

CREATE INDEX IF NOT EXISTS commercial_docs_company_party_idx ON app.commercial_docs (company_id, party_id);
CREATE INDEX IF NOT EXISTS commercial_docs_company_branch_idx ON app.commercial_docs (company_id, branch_id);
CREATE INDEX IF NOT EXISTS commercial_docs_company_warehouse_idx ON app.commercial_docs (company_id, warehouse_id);

CREATE INDEX IF NOT EXISTS bom_orders_company_recipe_idx ON app.bom_orders (company_id, recipe_id);
CREATE INDEX IF NOT EXISTS bom_orders_company_branch_idx ON app.bom_orders (company_id, branch_id);
CREATE INDEX IF NOT EXISTS bom_orders_company_warehouse_idx ON app.bom_orders (company_id, warehouse_id);
CREATE INDEX IF NOT EXISTS bom_components_company_variant_idx ON app.bom_components (company_id, component_variant_id);
CREATE INDEX IF NOT EXISTS bom_recipes_company_finished_variant_idx ON app.bom_recipes (company_id, finished_variant_id);

CREATE INDEX IF NOT EXISTS rep_targets_user_idx ON app.rep_targets (user_id);
CREATE INDEX IF NOT EXISTS device_challenges_company_idx ON app.device_challenges (company_id);

-- 3) سقف LIMIT آمن (200) على دوال القوائم غير المحدودة: list_couriers, list_price_lists, list_pos_incoming_floats
CREATE OR REPLACE FUNCTION app.list_pos_incoming_floats(p_register uuid DEFAULT NULL)
RETURNS TABLE (transfer_id uuid, amount numeric, from_name text, sent_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_op uuid := app_private.operator_register();
  v_reg uuid := coalesce(p_register, v_op);
  r app.pos_registers;
BEGIN
  IF v_op IS NOT NULL AND v_reg <> v_op THEN
    RAISE EXCEPTION 'operator scope' USING ERRCODE = 'QDOPS';
  END IF;
  r := app_private.pos_register_row(v_reg);
  PERFORM app_private.require('pos.sell', r.branch_id, NULL, r.id);
  RETURN QUERY
  SELECT t.id, t.amount, f.name, t.created_at
  FROM app.treasury_transfers t
  JOIN app.treasuries d ON d.company_id = t.company_id AND d.id = t.to_treasury_id AND d.register_id = r.id AND d.kind = 'drawer'
  JOIN app.treasuries f ON f.company_id = t.company_id AND f.id = t.from_treasury_id
  WHERE t.company_id = r.company_id AND t.status = 'sent'
  ORDER BY t.created_at
  LIMIT 200;
END $$;
GRANT EXECUTE ON FUNCTION app.list_pos_incoming_floats(uuid) TO qayd_app;

CREATE OR REPLACE FUNCTION app.list_price_lists()
RETURNS TABLE (id uuid, no integer, name text, currency text, status text, items integer, assignments jsonb, version integer, updated_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
BEGIN
  PERFORM app_private.require_any('prices.view');
  RETURN QUERY
  SELECT l.id, l.no, l.name, l.currency, l.status,
    (SELECT count(*)::integer FROM app.price_list_items i WHERE i.company_id = l.company_id AND i.list_id = l.id AND i.status = 'active'),
    (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'scope', a.scope, 'branch', a.branch_id, 'branchName', b.name,
       'customer', a.party_id, 'customerName', pa.name, 'startsOn', a.starts_on, 'endsOn', a.ends_on) ORDER BY a.created_at), '[]')
     FROM app.price_list_assignments a
     LEFT JOIN app.branches b ON b.company_id = a.company_id AND b.id = a.branch_id
     LEFT JOIN app.parties pa ON pa.company_id = a.company_id AND pa.id = a.party_id
     WHERE a.company_id = l.company_id AND a.list_id = l.id AND a.status = 'active'),
    l.version, l.updated_at
  FROM app.price_lists l WHERE l.company_id = app.company_id()
  ORDER BY l.status, l.no
  LIMIT 200;
END $$;
GRANT EXECUTE ON FUNCTION app.list_price_lists() TO qayd_app;

CREATE OR REPLACE FUNCTION app.list_couriers() RETURNS TABLE (id uuid, name text, phone text, code text, kind text, principal text, mode text, serials_allowed boolean,
  fee numeric, refusal_fee numeric, liable boolean, status text, branch_id uuid, transit_warehouse_id uuid, storage_warehouse_id uuid, quarantine_3pl_id uuid,
  custody numeric, claims numeric, goods_value numeric, goods_qty numeric, storage_value numeric, storage_qty numeric,
  shipments_out integer, cod_out numeric, version integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT app_private.has_any_scope('{logistics.view,courier.manage,shipments.dispatch,shipments.deliver}') THEN
    PERFORM app_private.require_any('logistics.view');
  END IF;
  RETURN QUERY SELECT cp.party_id, p.name, p.phone, p.code, cp.kind, cp.delivery_principal, cp.fulfillment_mode, cp.serials_allowed,
    cp.default_fee, cp.refusal_fee, cp.liable_for_loss, cp.status, cp.branch_id, cp.transit_warehouse_id, cp.storage_warehouse_id, cp.quarantine_3pl_id,
    app_private.custody_party_balance(cp.party_id), app_private.claims_party_balance(cp.party_id),
    coalesce(sb.goods_value, 0), coalesce(sb.goods_qty, 0),
    coalesce(sb.storage_value, 0), coalesce(sb.storage_qty, 0),
    coalesce(sh.shipments_out, 0), coalesce(sh.cod_out, 0),
    cp.version
  FROM app.courier_profiles cp
  JOIN app.parties p ON p.company_id = cp.company_id AND p.id = cp.party_id
  LEFT JOIN LATERAL (
    SELECT
      coalesce(sum(b.value) FILTER (WHERE b.warehouse_id = cp.transit_warehouse_id), 0) AS goods_value,
      coalesce(sum(b.on_hand) FILTER (WHERE b.warehouse_id = cp.transit_warehouse_id), 0) AS goods_qty,
      coalesce(sum(b.value) FILTER (WHERE cp.storage_warehouse_id IS NOT NULL AND b.warehouse_id = cp.storage_warehouse_id), 0) AS storage_value,
      coalesce(sum(b.on_hand) FILTER (WHERE cp.storage_warehouse_id IS NOT NULL AND b.warehouse_id = cp.storage_warehouse_id), 0) AS storage_qty
    FROM app.stock_balances b
    WHERE b.company_id = c
      AND (b.warehouse_id = cp.transit_warehouse_id OR (cp.storage_warehouse_id IS NOT NULL AND b.warehouse_id = cp.storage_warehouse_id))
  ) sb ON true
  LEFT JOIN LATERAL (
    SELECT
      count(*)::integer AS shipments_out,
      coalesce(sum(s.cod_amount) FILTER (WHERE s.status = 'out'), 0) AS cod_out
    FROM app.shipments s
    WHERE s.company_id = c AND s.courier_id = cp.party_id AND s.status IN ('out', 'returning')
  ) sh ON true
  WHERE cp.company_id = c ORDER BY p.name, cp.party_id
  LIMIT 200;
END $$;
GRANT EXECUTE ON FUNCTION app.list_couriers() TO qayd_app;
