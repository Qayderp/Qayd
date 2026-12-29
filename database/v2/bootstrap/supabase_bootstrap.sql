-- تهيئة قاعدة قيد V2 على Supabase PostgreSQL 16 (بدون SUPERUSER — الباقة المجانية والمدفوعة).
-- يُشغَّل مرة واحدة من Supabase SQL Editor (أو psql بصلاحية postgres)، وقابل لإعادة التشغيل بأمان.
-- كلمات المرور تُضبط خارج Git في الخطوة التالية مباشرة عبر ALTER ROLE ... PASSWORD '...'.

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY[
    'qayd_owner','qayd_context','qayd_auth','qayd_authz','qayd_ops',
    'qayd_migrator','qayd_app','qayd_worker','qayd_backup','qayd_support'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I', r);
    END IF;
    -- لا نمرّر NOSUPERUSER / NOREPLICATION / NOBYPASSRLS لأن PostgreSQL 16 يمنع تعديلها
    -- من غير SUPERUSER (وهي افتراضياً معطّلة عند الإنشاء بدور postgres المقيّد في Supabase).
    EXECUTE format(
      'ALTER ROLE %I NOCREATEDB NOCREATEROLE NOLOGIN NOINHERIT',
      r
    );
  END LOOP;
END $$;

ALTER ROLE qayd_migrator LOGIN;
ALTER ROLE qayd_app      LOGIN CONNECTION LIMIT 30;
ALTER ROLE qayd_worker   LOGIN CONNECTION LIMIT 10;
ALTER ROLE qayd_backup   LOGIN CONNECTION LIMIT 4;

-- منح أدوار البناء لـ qayd_migrator (متوافق مع PostgreSQL 15 و16 و17)
DO $$
DECLARE
  r text;
  is_pg16 boolean := current_setting('server_version_num')::int >= 160000;
BEGIN
  FOREACH r IN ARRAY ARRAY['qayd_owner','qayd_context','qayd_auth','qayd_authz','qayd_ops'] LOOP
    IF is_pg16 THEN
      EXECUTE format('GRANT %I TO qayd_migrator WITH INHERIT FALSE, SET TRUE, ADMIN FALSE', r);
    ELSE
      EXECUTE format('GRANT %I TO qayd_migrator', r);
    END IF;
  END LOOP;

  -- تمكين الدور المنفِّذ (postgres في Supabase، الذي يملك BYPASSRLS) من قراءة مخططات qayd_owner أثناء pg_dump
  IF current_user <> 'qayd_owner' THEN
    IF is_pg16 THEN
      EXECUTE format('GRANT qayd_owner TO %I WITH INHERIT TRUE, SET TRUE', current_user);
    ELSE
      EXECUTE format('GRANT qayd_owner TO %I', current_user);
    END IF;
  END IF;
END $$;

-- حدود أمان زمنية غير متطلبة لـ SUPERUSER
ALTER ROLE qayd_app SET lock_timeout = '2s';
ALTER ROLE qayd_app SET statement_timeout = '5s';
ALTER ROLE qayd_app SET idle_in_transaction_session_timeout = '10s';

ALTER ROLE qayd_worker SET lock_timeout = '2s';
ALTER ROLE qayd_worker SET statement_timeout = '30s';
ALTER ROLE qayd_worker SET idle_in_transaction_session_timeout = '10s';

-- صلاحيات القاعدة الحالية (postgres في Supabase)
DO $$
DECLARE d text := current_database();
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO qayd_migrator, qayd_app, qayd_worker, qayd_backup', d);
  EXECUTE format('GRANT CREATE ON DATABASE %I TO qayd_owner, qayd_context', d);
END $$;

-- مخطط ext وتوافق pgcrypto / pg_trgm مع Supabase (حيث قد تكون مثبتة مسبقاً في extensions)
CREATE SCHEMA IF NOT EXISTS ext;

DO $$
DECLARE
  v_pgcrypto_ns text;
  v_trgm_ns text;
BEGIN
  SELECT n.nspname INTO v_pgcrypto_ns
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
   WHERE e.extname = 'pgcrypto';
  IF v_pgcrypto_ns IS NULL THEN
    CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA ext;
  ELSIF v_pgcrypto_ns <> 'ext' THEN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO qayd_context, qayd_owner', v_pgcrypto_ns);
    EXECUTE format(
      'CREATE OR REPLACE FUNCTION ext.hmac(bytea, bytea, text) RETURNS bytea LANGUAGE sql IMMUTABLE STRICT AS $f$ SELECT %I.hmac($1, $2, $3) $f$',
      v_pgcrypto_ns
    );
    EXECUTE format(
      'CREATE OR REPLACE FUNCTION ext.gen_random_bytes(integer) RETURNS bytea LANGUAGE sql VOLATILE STRICT AS $f$ SELECT %I.gen_random_bytes($1) $f$',
      v_pgcrypto_ns
    );
    EXECUTE format(
      'CREATE OR REPLACE FUNCTION ext.digest(bytea, text) RETURNS bytea LANGUAGE sql IMMUTABLE STRICT AS $f$ SELECT %I.digest($1, $2) $f$',
      v_pgcrypto_ns
    );
  END IF;

  SELECT n.nspname INTO v_trgm_ns
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
   WHERE e.extname = 'pg_trgm';
  IF v_trgm_ns IS NULL THEN
    CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA ext;
  END IF;
END $$;

REVOKE ALL ON SCHEMA ext FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ext FROM PUBLIC;
GRANT USAGE ON SCHEMA ext TO qayd_context, qayd_owner;
GRANT EXECUTE ON FUNCTION ext.hmac(bytea, bytea, text), ext.gen_random_bytes(integer), ext.digest(bytea, text) TO qayd_context;

-- عزل أدوار Supabase العامة (anon / authenticated) عن مخططات قيد تماماً
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA ext FROM %I', r);
    END IF;
  END LOOP;
END $$;
