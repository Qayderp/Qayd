-- الترحيل 0154: حذف مراكز التكلفة غير المستخدمة + إدارة دعوات المستخدمين الجدد وروابط الانضمام المباشرة
-- 1) أمر cost_centers.delete لحذف مركز تكلفة لم يُستخدم في أي قيد أو سند أو مصروف وليس له مراكز فرعية
-- 2) دالة app.list_invitations لعرض الدعوات المعلّقة مع أدوارها
-- 3) دالة app.issue_invitation_link_token لتوليد رابط دعوة مباشر فوري (يعمل حتى بدون SMTP)

SET LOCAL ROLE qayd_owner;

-- استبدال محفّز منع الحذف المطلق على cost_centers بحارس آمن لا يسمح بالحذف إلا عبر أمر cost_centers.delete بعد فحص خلوّه من الالتزامات
CREATE OR REPLACE FUNCTION app_private.guard_cost_center_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, app, pg_temp AS $$
BEGIN
  IF current_setting('app.allow_cost_center_delete', true) = '1' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'rows in %.% cannot be deleted', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = '23001';
END $$;

DROP TRIGGER IF EXISTS t40_keep ON app.cost_centers;
CREATE TRIGGER t40_keep BEFORE DELETE ON app.cost_centers
  FOR EACH ROW EXECUTE FUNCTION app_private.guard_cost_center_delete();

-- 1. حذف مركز تكلفة خالٍ من الالتزامات المالية والمراكز الفرعية
CREATE OR REPLACE FUNCTION app_private.do_cost_centers_delete(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c    uuid := app.company_id();
  v_id uuid := (p ->> 'cost_center')::uuid;
BEGIN
  PERFORM app_private.require_any('coa.manage');

  PERFORM 1 FROM app.cost_centers cc
  WHERE cc.company_id = c AND cc.id = v_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (SELECT 1 FROM app.cost_centers ch WHERE ch.company_id = c AND ch.parent_id = v_id) THEN
    RAISE EXCEPTION 'cost center has children' USING ERRCODE = 'QDSTA';
  END IF;
  IF EXISTS (SELECT 1 FROM app.journal_lines jl WHERE jl.company_id = c AND jl.cost_center_id = v_id) THEN
    RAISE EXCEPTION 'cost center has journal entries' USING ERRCODE = 'QDSTA';
  END IF;
  IF EXISTS (SELECT 1 FROM app.account_vouchers av WHERE av.company_id = c AND av.cost_center_id = v_id) THEN
    RAISE EXCEPTION 'cost center has vouchers' USING ERRCODE = 'QDSTA';
  END IF;
  IF EXISTS (SELECT 1 FROM app.expenses ex WHERE ex.company_id = c AND ex.cost_center_id = v_id) THEN
    RAISE EXCEPTION 'cost center has expenses' USING ERRCODE = 'QDSTA';
  END IF;

  PERFORM set_config('app.allow_cost_center_delete', '1', true);
  DELETE FROM app.cost_centers cc WHERE cc.company_id = c AND cc.id = v_id;
  PERFORM app_private.record_company_event(c, app.user_id(), 'cost_center_deleted', v_id);
  RETURN app_private.res('cost_center', v_id, 1);
END $$;

ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (type, version, scope, handler, permission, scope_source, risk, requires_reason, needs_version, locks_company, max_lines, payload_keys, audited, audit_kind, audit_key, audit_fields, operator_ok) VALUES
  ('cost_centers.delete', 1, 'company', 'do_cost_centers_delete', 'coa.manage', 'company', 'normal', false, false, false, 1, '{cost_center}', true, NULL, NULL, '{}', false)
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- 2. قائمة الدعوات المعلّقة للشركة الحالية مع أسماء الأدوار الممنوحة
CREATE OR REPLACE FUNCTION app.list_invitations(p_after uuid)
RETURNS TABLE (id uuid, email text, created_at timestamptz, expires_at timestamptz, roles jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
BEGIN
  IF NOT app_private.can('members.suspend') THEN
    PERFORM app_private.require_any('members.invite');
  END IF;

  RETURN QUERY
  SELECT
    i.id,
    i.contact AS email,
    i.created_at,
    i.expires_at,
    coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'role_id', ig.role_id,
        'role_name', r.name,
        'branch_id', ig.branch_id,
        'warehouse_id', ig.warehouse_id
      ) ORDER BY r.name)
      FROM app.invitation_grants ig
      JOIN app.roles r ON r.id = ig.role_id
      WHERE ig.company_id = c AND ig.invitation_id = i.id
    ), '[]'::jsonb) AS roles
  FROM app.invitations i
  WHERE i.company_id = c
    AND i.used_at IS NULL
    AND i.revoked_at IS NULL
    AND i.expires_at > now()
    AND (p_after IS NULL OR i.id < p_after)
  ORDER BY i.created_at DESC, i.id DESC
  LIMIT 101;
END $$;

REVOKE ALL ON FUNCTION app.list_invitations(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_invitations(uuid) TO qayd_app;

-- 3. إصدار بصمة رمز جديدة لرابط دعوة مباشر (يُستخدم لنسخ الرابط أو إرساله عبر واتساب فوراً حتى دون SMTP)
CREATE OR REPLACE FUNCTION app.issue_invitation_link_token(p_invitation uuid, p_token_hash bytea)
RETURNS TABLE (id uuid, email text, expires_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
BEGIN
  PERFORM app_private.require_any('members.invite');
  IF p_token_hash IS NULL OR octet_length(p_token_hash) <> 32 THEN
    PERFORM app_private.invalid('token');
  END IF;

  RETURN QUERY
  UPDATE app.invitations i
  SET token_hash = p_token_hash
  WHERE i.company_id = c
    AND i.id = p_invitation
    AND i.used_at IS NULL
    AND i.revoked_at IS NULL
    AND i.expires_at > now()
  RETURNING i.id, i.contact, i.expires_at;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
END $$;

REVOKE ALL ON FUNCTION app.issue_invitation_link_token(uuid, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.issue_invitation_link_token(uuid, bytea) TO qayd_app;
