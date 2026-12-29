SET LOCAL ROLE qayd_owner;

-- ============================================================================
-- 0143_company_backup_security_hardening.sql
-- 1) استبعاد كافة جداول الأسرار والمصادقة وجلسات وأجهزة POS الحقيقية من النسخة اليدوية:
--    member_pins, devices, device_enrollments, device_sessions, operator_sessions,
--    device_challenges, invitations, pos_approval_tokens, jobs, ai_settings,
--    sessions, outbox, audit_seals, audit_state.
-- 2) تضمين جدولي role_permissions و role_limits المرتبطين بأدوار الشركة (عبر role_id)
--    لضمان اكتمال صلاحيات وسقوف الأدوار المخصصة في النسخة الاحتياطية.
-- 3) منح USAGE على app_private للدور qayd_backup لدعم النسخ الاحتياطي الكامل على VPS.
-- ============================================================================

CREATE OR REPLACE FUNCTION app.export_company_backup()
RETURNS TABLE (
  format text,
  exported_at timestamptz,
  company_id uuid,
  company jsonb,
  table_count integer,
  total_rows integer,
  tables jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_company uuid := app.company_id();
  v_company_row jsonb;
  v_tables jsonb := '{}'::jsonb;
  v_tbl text;
  v_rows jsonb;
  v_table_count integer := 0;
  v_total_rows integer := 0;
  v_excluded constant text[] := ARRAY[
    'ai_settings',
    'member_pins',
    'devices',
    'device_enrollments',
    'device_sessions',
    'operator_sessions',
    'device_challenges',
    'invitations',
    'pos_approval_tokens',
    'sessions',
    'outbox',
    'jobs',
    'audit_seals',
    'audit_state'
  ];
BEGIN
  PERFORM app_private.require_any('company.export');

  SELECT to_jsonb(c)
    INTO v_company_row
    FROM app.companies c
   WHERE c.id = v_company;

  IF v_company_row IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  FOR v_tbl IN
    SELECT DISTINCT c.relname
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
     WHERE n.nspname = 'app'
       AND c.relkind IN ('r', 'p')
       AND a.attname = 'company_id'
       AND NOT a.attisdropped
       AND c.relname <> ALL(v_excluded)
     ORDER BY c.relname
  LOOP
    EXECUTE format(
      'SELECT COALESCE(jsonb_agg(to_jsonb(t)), ''[]''::jsonb) FROM app.%I t WHERE t.company_id = $1',
      v_tbl
    ) INTO v_rows USING v_company;

    IF jsonb_array_length(v_rows) > 0 THEN
      v_tables := v_tables || jsonb_build_object(v_tbl, v_rows);
      v_table_count := v_table_count + 1;
      v_total_rows := v_total_rows + jsonb_array_length(v_rows);
    END IF;
  END LOOP;

  -- تصدير صلاحيات وسقوف أدوار الشركة المرتبطة بـ role_id (دون عمود company_id مباشر)
  SELECT COALESCE(jsonb_agg(to_jsonb(rp)), '[]'::jsonb)
    INTO v_rows
    FROM app.role_permissions rp
    JOIN app.roles r ON r.id = rp.role_id
   WHERE r.company_id = v_company;

  IF jsonb_array_length(v_rows) > 0 THEN
    v_tables := v_tables || jsonb_build_object('role_permissions', v_rows);
    v_table_count := v_table_count + 1;
    v_total_rows := v_total_rows + jsonb_array_length(v_rows);
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(rl)), '[]'::jsonb)
    INTO v_rows
    FROM app.role_limits rl
    JOIN app.roles r ON r.id = rl.role_id
   WHERE r.company_id = v_company;

  IF jsonb_array_length(v_rows) > 0 THEN
    v_tables := v_tables || jsonb_build_object('role_limits', v_rows);
    v_table_count := v_table_count + 1;
    v_total_rows := v_total_rows + jsonb_array_length(v_rows);
  END IF;

  RETURN QUERY
  SELECT
    'qayd-company-backup-v1'::text,
    now(),
    v_company,
    v_company_row,
    v_table_count,
    v_total_rows,
    v_tables;
END;
$$;

REVOKE ALL ON FUNCTION app.export_company_backup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.export_company_backup() TO qayd_app;

-- تمكين دور النسخ الاحتياطي من قراءة مخطط app_private في بيئات VPS (حيث يملك BYPASSRLS)
GRANT USAGE ON SCHEMA app_private TO qayd_backup;
