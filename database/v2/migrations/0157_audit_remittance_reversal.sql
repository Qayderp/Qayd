-- Audit Batch 5: عكس كشف التوريد المرحّل (courier.reverse_remittance) مع عكس القيد المحاسبي وإعادة فتح الشحنات
SET LOCAL ROLE qayd_owner;

-- 1. توسيع جدول app.courier_remittances لدعم حالة 'reversed' وأعمدة العكس
ALTER TABLE app.courier_remittances
  ADD COLUMN IF NOT EXISTS reversal_entry_id uuid,
  ADD COLUMN IF NOT EXISTS reversed_by       uuid REFERENCES app.users (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD COLUMN IF NOT EXISTS reversed_at       timestamptz,
  ADD COLUMN IF NOT EXISTS reversal_reason   text;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'app.courier_remittances'::regclass
      AND contype = 'c'
      AND (
        pg_get_constraintdef(oid) LIKE '%''draft'', ''settled'', ''cancelled''%'
        OR pg_get_constraintdef(oid) LIKE '%status = ''settled''%'
      )
  LOOP
    EXECUTE format('ALTER TABLE app.courier_remittances DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE app.courier_remittances
  DROP CONSTRAINT IF EXISTS courier_remittances_reversal_entry_fk,
  ADD CONSTRAINT courier_remittances_reversal_entry_fk
    FOREIGN KEY (company_id, reversal_entry_id) REFERENCES app.journal_entries (company_id, id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE app.courier_remittances
  DROP CONSTRAINT IF EXISTS courier_remittances_status_chk,
  ADD CONSTRAINT courier_remittances_status_chk
    CHECK (status IN ('draft', 'settled', 'cancelled', 'reversed'));

ALTER TABLE app.courier_remittances
  DROP CONSTRAINT IF EXISTS courier_remittances_settled_fields_chk,
  ADD CONSTRAINT courier_remittances_settled_fields_chk
    CHECK ((status IN ('settled', 'reversed')) = (entry_id IS NOT NULL AND settled_by IS NOT NULL AND settled_at IS NOT NULL));

ALTER TABLE app.courier_remittances
  DROP CONSTRAINT IF EXISTS courier_remittances_reversed_fields_chk,
  ADD CONSTRAINT courier_remittances_reversed_fields_chk
    CHECK ((status = 'reversed') = (reversal_entry_id IS NOT NULL AND reversed_by IS NOT NULL AND reversed_at IS NOT NULL));

ALTER TABLE app.courier_remittances
  DROP CONSTRAINT IF EXISTS courier_remittances_reversal_reason_chk,
  ADD CONSTRAINT courier_remittances_reversal_reason_chk
    CHECK (reversal_reason IS NULL OR (reversal_reason = btrim(reversal_reason) AND char_length(reversal_reason) BETWEEN 3 AND 500));

CREATE INDEX IF NOT EXISTS courier_remittances_reversal_entry_idx
  ON app.courier_remittances (company_id, reversal_entry_id) WHERE reversal_entry_id IS NOT NULL;

-- 2. تحديث حارس الختم للسماح فقط بانتقال settled -> reversed دون تعديل أي حقول مالية
CREATE OR REPLACE FUNCTION app_private.guard_courier_remittance() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, app, pg_temp AS $$
BEGIN
  IF OLD.status = 'settled' AND NEW.status = 'reversed' THEN
    IF NEW.entry_id IS DISTINCT FROM OLD.entry_id
       OR NEW.gross_amount IS DISTINCT FROM OLD.gross_amount
       OR NEW.commission IS DISTINCT FROM OLD.commission
       OR NEW.fees IS DISTINCT FROM OLD.fees
       OR NEW.claim_offset IS DISTINCT FROM OLD.claim_offset
       OR NEW.net_amount IS DISTINCT FROM OLD.net_amount
       OR NEW.treasury_id IS DISTINCT FROM OLD.treasury_id THEN
      RAISE EXCEPTION 'remittance is sealed' USING ERRCODE = 'QDSTA', DETAIL = 'REMITTANCE_SEALED';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('settled', 'cancelled', 'reversed') THEN
    RAISE EXCEPTION 'remittance is sealed' USING ERRCODE = 'QDSTA', DETAIL = 'REMITTANCE_SEALED';
  END IF;
  RETURN NEW;
END $$;

-- 3. أمر عكس كشف التوريد المرحّل: courier.reverse_remittance
CREATE OR REPLACE FUNCTION app_private.do_courier_reverse_remittance(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_rem_id uuid := (p ->> 'remittance')::uuid;
  v_reason text := NULLIF(btrim(coalesce(p ->> 'reason', '')), '');
  rem app.courier_remittances;
  v_rev_entry uuid;
  v_num text;
BEGIN
  IF v_rem_id IS NULL THEN PERFORM app_private.invalid('remittance'); END IF;
  IF v_reason IS NULL OR char_length(v_reason) < 3 THEN PERFORM app_private.invalid('reason'); END IF;

  SELECT * INTO rem FROM app.courier_remittances x WHERE x.company_id = c AND x.id = v_rem_id FOR UPDATE;
  IF rem.id IS NULL THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM app_private.require('courier.remittance.settle', rem.branch_id);

  IF rem.status <> 'settled' OR rem.entry_id IS NULL THEN
    RAISE EXCEPTION 'remittance is not settled' USING ERRCODE = 'QDSTA', DETAIL = 'REMITTANCE_SEALED';
  END IF;

  -- لا يُعكس كشف توريد إذا سبق تنفيذ معالجات محاسبية مغلقة على استثناءاته (شطب/رد/إيراد)
  IF EXISTS (
    SELECT 1 FROM app.remittance_exceptions e
    WHERE e.company_id = c AND e.remittance_id = rem.id
      AND e.status NOT IN ('open', 'cancelled')
  ) THEN
    RAISE EXCEPTION 'remittance has closed exceptions' USING ERRCODE = 'QDSTA', DETAIL = 'REMITTANCE_HAS_CLOSED_EXCEPTIONS';
  END IF;

  v_num := app_private.document_number(rem.branch_id, 'courier_remittance', rem.year, rem.no);

  -- عكس القيد المحاسبي الأصلي
  v_rev_entry := app_private.ledger_reverse(
    p_op, rem.entry_id, app_private.op_date(p_op),
    left('عكس كشف توريد ' || v_num || ' — ' || v_reason, 300),
    'courier_remittance', rem.id
  );

  -- إلغاء الاستثناءات المفتوحة المرتبطة بالكشف
  UPDATE app.remittance_exceptions
  SET status = 'cancelled',
      resolution = left('عكس كشف التوريد — ' || v_reason, 500),
      resolved_by = app.user_id(),
      resolved_at = now(),
      version = version + 1
  WHERE company_id = c AND remittance_id = rem.id AND status = 'open';

  -- فك تسوية السطور لتعود الشحنات قابلة لإعادة التوريد بكشف مصحّح
  UPDATE app.remittance_lines
  SET settled = false
  WHERE company_id = c AND remittance_id = rem.id AND settled;

  UPDATE app.courier_remittances
  SET status = 'reversed',
      reversal_entry_id = v_rev_entry,
      reversed_by = app.user_id(),
      reversed_at = now(),
      reversal_reason = v_reason,
      version = version + 1
  WHERE company_id = c AND id = rem.id;

  PERFORM app_private.record_company_event(c, app.user_id(), 'courier_remittance_reversed', rem.id);
  RETURN app_private.res('courier_remittance', rem.id, rem.version + 1);
END $$;

-- 4. تحديث دالتي القراءة لدعم حالة reversed وحقول العكس
CREATE OR REPLACE FUNCTION app.list_remittances(p_q text, p_courier uuid, p_status text, p_after uuid)
RETURNS TABLE (id uuid, number text, courier_id uuid, courier_name text, branch_id uuid, treasury_id uuid, treasury_name text,
  remittance_date date, source text, external_ref text, currency text, gross_amount numeric, commission numeric,
  fees numeric, claim_offset numeric, net_amount numeric, status text, lines_count integer, exceptions_count integer,
  created_at timestamptz, settled_at timestamptz, version integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT app_private.has_any_scope('{logistics.view,courier.manage,courier.remittance.record,courier.remittance.settle,courier.remittance.resolve,reports.finance}') THEN
    PERFORM app_private.require_any('logistics.view');
  END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('draft', 'settled', 'cancelled', 'reversed') THEN
    PERFORM app_private.invalid('status');
  END IF;
  RETURN QUERY SELECT r.id, app_private.document_number(r.branch_id, 'courier_remittance', r.year, r.no),
    r.courier_id, pt.name, r.branch_id, r.treasury_id, tr.name,
    r.remittance_date, r.source, r.external_ref, r.currency, r.gross_amount, r.commission,
    r.fees, r.claim_offset, r.net_amount, r.status,
    (SELECT count(*)::integer FROM app.remittance_lines l WHERE l.company_id = c AND l.remittance_id = r.id),
    (SELECT count(*)::integer FROM app.remittance_lines l WHERE l.company_id = c AND l.remittance_id = r.id AND l.match_status <> 'matched'),
    r.created_at, r.settled_at, r.version
  FROM app.courier_remittances r
  JOIN app.parties pt ON pt.company_id = r.company_id AND pt.id = r.courier_id
  JOIN app.treasuries tr ON tr.company_id = r.company_id AND tr.id = r.treasury_id
  WHERE r.company_id = c
    AND (p_after IS NULL OR r.id < p_after)
    AND (p_courier IS NULL OR r.courier_id = p_courier)
    AND (p_status IS NULL OR r.status = p_status)
    AND (p_q IS NULL OR app_private.q_match(p_q, app_private.document_number(r.branch_id, 'courier_remittance', r.year, r.no), pt.name, r.external_ref, r.note))
  ORDER BY r.id DESC LIMIT 101;
END $$;

CREATE OR REPLACE FUNCTION app.read_remittance(p_id uuid) RETURNS TABLE (id uuid, remittance jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  r app.courier_remittances;
BEGIN
  IF NOT app_private.has_any_scope('{logistics.view,courier.manage,courier.remittance.record,courier.remittance.settle,courier.remittance.resolve,reports.finance}') THEN
    PERFORM app_private.require_any('logistics.view');
  END IF;
  SELECT * INTO r FROM app.courier_remittances x WHERE x.company_id = c AND x.id = p_id;
  IF r.id IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT r.id, jsonb_build_object(
    'id', r.id,
    'number', app_private.document_number(r.branch_id, 'courier_remittance', r.year, r.no),
    'branch', r.branch_id,
    'branchName', (SELECT b.name FROM app.branches b WHERE b.company_id = c AND b.id = r.branch_id),
    'courier', r.courier_id,
    'courierName', (SELECT p.name FROM app.parties p WHERE p.company_id = c AND p.id = r.courier_id),
    'treasury', r.treasury_id,
    'treasuryName', (SELECT t.name FROM app.treasuries t WHERE t.company_id = c AND t.id = r.treasury_id),
    'date', r.remittance_date, 'source', r.source, 'externalRef', r.external_ref, 'currency', r.currency,
    'gross', r.gross_amount, 'commission', r.commission, 'fees', r.fees, 'claimOffset', r.claim_offset, 'net', r.net_amount,
    'status', r.status, 'entry', r.entry_id, 'reversalEntry', r.reversal_entry_id,
    'reversedBy', r.reversed_by, 'reversedAt', r.reversed_at, 'reversalReason', r.reversal_reason,
    'note', r.note,
    'createdBy', r.created_by, 'settledBy', r.settled_by, 'createdAt', r.created_at, 'settledAt', r.settled_at, 'version', r.version,
    'lines', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'line', l.line_no, 'shipment', l.shipment_id,
        'shipmentNumber', CASE WHEN s.id IS NOT NULL THEN app_private.document_number(s.branch_id, 'shipment', s.year, s.no) END,
        'waybill', l.waybill_no, 'expected', l.expected_amount, 'reported', l.reported_amount,
        'commission', l.commission, 'fees', l.fees, 'variance', l.variance,
        'matchStatus', l.match_status, 'settled', l.settled, 'note', l.note
      ) ORDER BY l.line_no), '[]')
      FROM app.remittance_lines l
      LEFT JOIN app.shipments s ON s.company_id = l.company_id AND s.id = l.shipment_id
      WHERE l.company_id = c AND l.remittance_id = r.id),
    'exceptions', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', e.id, 'line', e.line_no, 'kind', e.kind, 'amount', e.amount, 'status', e.status,
        'waybill', e.waybill_no, 'shipment', e.shipment_id, 'resolution', e.resolution, 'entry', e.entry_id,
        'resolvedAt', e.resolved_at, 'version', e.version
      ) ORDER BY e.line_no), '[]')
      FROM app.remittance_exceptions e WHERE e.company_id = c AND e.remittance_id = r.id)
  );
END $$;

-- 5. تسجيل الأمر في app.command_types
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (type, version, scope, handler, permission, scope_source, risk, requires_reason, needs_version, locks_company, max_lines, payload_keys, audited, audit_kind, audit_key, audit_fields, operator_ok)
VALUES (
  'courier.reverse_remittance', 1, 'company', 'do_courier_reverse_remittance',
  'courier.remittance.settle', 'entity', 'high', true, false, false, 1,
  '{remittance,reason}', true, NULL, NULL, '{}', false
)
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;
