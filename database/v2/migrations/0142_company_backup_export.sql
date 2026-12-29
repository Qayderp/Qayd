SET LOCAL ROLE qayd_owner;

-- ============================================================================
-- 0142_company_backup_export.sql
-- تصدير نسخة احتياطية يدوية كاملة لبيانات الشركة الحالية فقط (لصاحب صلاحية company.export)
-- معزولة 100% بـ app.company_id() ومستبعدة للأسرار ورموز الجلسات ومفاتيح الذكاء الاصطناعي.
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
    'pos_devices',
    'pos_device_tokens',
    'pos_operator_pins',
    'sessions',
    'outbox',
    'worker_jobs',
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
