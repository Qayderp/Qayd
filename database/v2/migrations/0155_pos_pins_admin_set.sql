-- السماح للمالك/المدير بتعيين رمز نقطة البيع (PIN) لأي عضو في الشركة إضافةً لتعيين المستخدم لرمزه الشخصي.
SET LOCAL ROLE qayd_owner;

ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
UPDATE app.command_types
   SET payload_keys = '{pinHash,membership}'
 WHERE type = 'pins.set' AND version = 1;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION app_private.do_pins_set(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_member uuid := app_private.require_member();
  v_target uuid := v_member;
  h jsonb := p -> 'pinHash';
BEGIN
  PERFORM app_private.require_fresh();
  IF p ? 'membership' AND NULLIF(p ->> 'membership', '') IS NOT NULL THEN
    v_target := (p ->> 'membership')::uuid;
    IF v_target IS DISTINCT FROM v_member THEN
      PERFORM app_private.require_any('members.suspend');
      IF NOT EXISTS (
        SELECT 1 FROM app.company_memberships m
        WHERE m.company_id = app.company_id() AND m.id = v_target AND m.status = 'active'
      ) THEN
        RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
      END IF;
    END IF;
  END IF;

  IF jsonb_typeof(h) IS DISTINCT FROM 'object' OR (h - '{salt,derived,memory,passes,parallelism,kid}'::text[]) <> '{}'::jsonb
     OR jsonb_typeof(h -> 'memory') IS DISTINCT FROM 'number' OR jsonb_typeof(h -> 'passes') IS DISTINCT FROM 'number'
     OR jsonb_typeof(h -> 'parallelism') IS DISTINCT FROM 'number' OR jsonb_typeof(h -> 'kid') IS DISTINCT FROM 'number' THEN
    PERFORM app_private.invalid('pinHash');
  END IF;

  INSERT INTO app.member_pins AS m (company_id, membership_id, salt, memory_kib, passes, parallelism, pepper_kid, verifier)
  VALUES (app.company_id(), v_target, app_private.hex_arg(h ->> 'salt', 16, 'pinHash'), (h ->> 'memory')::integer, (h ->> 'passes')::smallint,
    (h ->> 'parallelism')::smallint, (h ->> 'kid')::smallint, sha256(app_private.hex_arg(h ->> 'derived', 32, 'pinHash')))
  ON CONFLICT (company_id, membership_id) DO UPDATE SET salt = EXCLUDED.salt, memory_kib = EXCLUDED.memory_kib, passes = EXCLUDED.passes,
    parallelism = EXCLUDED.parallelism, pepper_kid = EXCLUDED.pepper_kid, verifier = EXCLUDED.verifier, attempts = 0, pending = 0, locked_at = NULL, set_at = now();

  PERFORM app_private.end_operators(app.company_id(), NULL, v_target, 'pin');
  PERFORM app_private.record_company_event(app.company_id(), app.user_id(), 'pin_set', v_target);
  RETURN app_private.res('membership', v_target);
END $$;
