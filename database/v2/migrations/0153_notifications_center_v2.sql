-- الترحيل 0153: تطوير مركز التنبيهات الذكي (V2)
-- 1) جدول app.user_notification_states بـ FORCE RLS لمزامنة حالة «تم ✓ / ذكّرني» بين الأجهزة
-- 2) دالة SQL موحّدة app.read_alerts_summary() تجمع كل التنبيهات (14 تصنيفاً: المحاسبة + المخزون + إعادة الطلب + الشيكات + المتجر)
--    في طلب HTTP واحد بدلاً من 8-12 طلباً متوازياً، مع فحص دقيق للصلاحيات لكل قسم وحفظ نطاق الفروع والمخازن
-- 3) أمر notifications.set_state لحفظ/إلغاء تأجيل التنبيهات على الخادم

SET LOCAL ROLE qayd_owner;

-- 1. جدول حالة تأجيل/إنجاز التنبيهات لكل مستخدم داخل الشركة (متزامن عبر الأجهزة)
CREATE TABLE app.user_notification_states (
  company_id uuid NOT NULL REFERENCES app.companies(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  alert_id   text NOT NULL CHECK (char_length(alert_id) BETWEEN 1 AND 64),
  mode       text NOT NULL CHECK (mode IN ('done', 'day', 'week', 'month')),
  until_at   timestamptz NOT NULL,
  sig        text NOT NULL DEFAULT '' CHECK (char_length(sig) <= 120),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, user_id, alert_id)
);

CREATE INDEX user_notification_states_active_idx
  ON app.user_notification_states (company_id, user_id, until_at);

ALTER TABLE app.user_notification_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.user_notification_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.user_notification_states
  USING (company_id = app.company_id() AND user_id = app.user_id())
  WITH CHECK (company_id = app.company_id() AND user_id = app.user_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON app.user_notification_states TO qayd_app;

-- 2. دالة القراءة الموحّدة لمركز التنبيهات الذكي (طلب واحد بدلاً من 8-12 طلباً متوازياً)
CREATE OR REPLACE FUNCTION app.read_alerts_summary()
RETURNS TABLE (alerts jsonb, prefs jsonb, generated_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_company uuid := app.company_id();
  v_user    uuid := app.user_id();
  v_today   date := current_date;
  v_alerts  jsonb := '[]'::jsonb;
  v_prefs   jsonb := '{}'::jsonb;
  v_cnt     integer;
  v_cnt2    integer;
  v_sum     numeric(18,3);
  v_sum2    numeric(18,3);
  v_sample  text;
  v_sample2 text;
  v_carts   jsonb;
  v_wait    jsonb;
BEGIN
  PERFORM app_private.require_member();

  -- 1 & 2. صلاحية الدفعات: منتهية (عاجل) + قريبة خلال 30 يوماً (مهم)
  IF app_private.can('inventory.view') THEN
    SELECT
      count(*) FILTER (WHERE l.expiry_date IS NOT NULL AND l.expiry_date <= v_today),
      string_agg(l.lot_no, '، ') FILTER (WHERE l.expiry_date IS NOT NULL AND l.expiry_date <= v_today),
      count(*) FILTER (WHERE l.expiry_date IS NULL OR l.expiry_date > v_today),
      string_agg(l.lot_no, '، ') FILTER (WHERE l.expiry_date IS NULL OR l.expiry_date > v_today)
    INTO v_cnt, v_sample, v_cnt2, v_sample2
    FROM (SELECT lot_no, expiry_date FROM app.list_lots_expiring(30, NULL)) l;

    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'expired_lots', 'tier', 'urgent', 'icon', 'alert-triangle',
        'count', v_cnt, 'sample', left(coalesce(v_sample, ''), 140),
        'href', '#/inventory/tracking', 'sig', 'exp:' || v_cnt
      ));
    END IF;
    IF coalesce(v_cnt2, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'expiring_lots', 'tier', 'important', 'icon', 'clock',
        'count', v_cnt2, 'sample', left(coalesce(v_sample2, ''), 140),
        'href', '#/inventory/tracking', 'sig', 'soon:' || v_cnt2
      ));
    END IF;
  END IF;

  -- 3. فروقات/عجز ورديات كاشير بانتظار اعتماد المشرف (عاجل)
  IF app_private.can('pos.shift.close_any') THEN
    SELECT count(*), string_agg(coalesce(s.shift ->> 'number', s.register_name), '، ')
    INTO v_cnt, v_sample
    FROM (SELECT shift, register_name FROM app.list_pos_shifts('pending', NULL, NULL)) s;

    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'pending_shifts', 'tier', 'urgent', 'icon', 'store',
        'count', v_cnt, 'sample', left(coalesce(v_sample, ''), 140),
        'href', '#/pos/shift', 'sig', 'sh:' || v_cnt
      ));
    END IF;
  END IF;

  -- 4. طلبات المتجر الإلكتروني بانتظار المراجعة (عاجل) — جديد
  IF app_private.can('reservations.view') THEN
    SELECT count(*), string_agg(coalesce(o.order_no, o.customer_name), '، ')
    INTO v_cnt, v_sample
    FROM (SELECT order_no, customer_name FROM app.list_store_orders(NULL, 'pending_review', NULL)) o;

    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'store_pending_orders', 'tier', 'urgent', 'icon', 'shopping-bag',
        'count', v_cnt, 'sample', left(coalesce(v_sample, ''), 140),
        'href', '#/store/orders', 'sig', 'sto:' || v_cnt
      ));
    END IF;
  END IF;

  -- 5 & 6. الشيكات المستحقة: متأخرة (عاجل) + مستحقة خلال 7 أيام (مهم) — جديد
  IF app_private.can('payments.collect') OR app_private.can('payments.disburse') OR app_private.can('reports.finance') THEN
    SELECT
      count(*) FILTER (WHERE ch.due_date < v_today),
      coalesce(sum(ch.amount) FILTER (WHERE ch.due_date < v_today), 0),
      string_agg(coalesce(ch.cheque_no, ch.party_name), '، ') FILTER (WHERE ch.due_date < v_today),
      count(*) FILTER (WHERE ch.due_date >= v_today AND ch.due_date <= v_today + 7),
      coalesce(sum(ch.amount) FILTER (WHERE ch.due_date >= v_today AND ch.due_date <= v_today + 7), 0),
      string_agg(coalesce(ch.cheque_no, ch.party_name), '، ') FILTER (WHERE ch.due_date >= v_today AND ch.due_date <= v_today + 7)
    INTO v_cnt, v_sum, v_sample, v_cnt2, v_sum2, v_sample2
    FROM app.list_cheques(NULL, NULL, NULL, NULL, NULL, NULL, (v_today + 7), NULL, NULL, NULL) ch
    WHERE ch.status IN ('open', 'deposited');

    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'cheques_overdue', 'tier', 'urgent', 'icon', 'landmark',
        'count', v_cnt, 'amount', v_sum, 'sample', left(coalesce(v_sample, ''), 140),
        'href', '#/accounting/cheques', 'sig', 'chqo:' || v_cnt || ':' || round(v_sum)
      ));
    END IF;
    IF coalesce(v_cnt2, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'cheques_due_soon', 'tier', 'important', 'icon', 'calendar',
        'count', v_cnt2, 'amount', v_sum2, 'sample', left(coalesce(v_sample2, ''), 140),
        'href', '#/accounting/cheques', 'sig', 'chqs:' || v_cnt2 || ':' || round(v_sum2)
      ));
    END IF;
  END IF;

  -- 7. نقص المخزون — أصناف عند أو تحت نقطة إعادة الطلب (مهم) — جديد
  IF app_private.can('inventory.view') THEN
    SELECT count(*), string_agg(coalesce(r.product_name, r.variant_label), '، ')
    INTO v_cnt, v_sample
    FROM (SELECT product_name, variant_label FROM app.report_stock_reorder(NULL, NULL, NULL) LIMIT 100) r;

    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'stock_reorder', 'tier', 'important', 'icon', 'boxes',
        'count', v_cnt, 'sample', left(coalesce(v_sample, ''), 140),
        'href', '#/inventory/reports', 'sig', 'reo:' || v_cnt
      ));
    END IF;
  END IF;

  -- 8. موافقات معلّقة (مهم)
  IF app_private.can('approvals.manage') OR app_private.can('writeoff.approve') OR app_private.can('payroll.approve') THEN
    SELECT count(*) INTO v_cnt FROM app.list_approval_requests('pending', NULL);
    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'pending_approvals', 'tier', 'important', 'icon', 'check-circle-2',
        'count', LEAST(v_cnt, 100), 'more', (v_cnt > 100),
        'href', '#/accounting/approvals', 'sig', 'ap:' || LEAST(v_cnt, 100)
      ));
    END IF;
  END IF;

  -- 9. ديون وفواتير عملاء متأخرة أكثر من 30 يوماً (مهم)
  IF app_private.can('reports.finance') THEN
    SELECT
      count(*) FILTER (WHERE coalesce(a.d31_60, 0) + coalesce(a.d61_90, 0) + coalesce(a.d90_plus, 0) > 0),
      coalesce(sum(coalesce(a.d31_60, 0) + coalesce(a.d61_90, 0) + coalesce(a.d90_plus, 0))
        FILTER (WHERE coalesce(a.d31_60, 0) + coalesce(a.d61_90, 0) + coalesce(a.d90_plus, 0) > 0), 0)
    INTO v_cnt, v_sum
    FROM app.report_aging('receivable', v_today, NULL) a;

    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'overdue_receivables', 'tier', 'important', 'icon', 'receipt',
        'count', v_cnt, 'amount', v_sum,
        'href', '#/accounting/reports', 'sig', 'ar:' || v_cnt || ':' || round(v_sum)
      ));
    END IF;
  END IF;

  -- 10. استثناءات وفروقات توريد شركات الشحن COD (مهم)
  IF app_private.can('logistics.view') OR app_private.can('courier.manage')
     OR app_private.can('courier.remittance.record') OR app_private.can('courier.remittance.settle')
     OR app_private.can('courier.remittance.resolve') OR app_private.can('courier.short.writeoff')
     OR app_private.can('reports.finance') THEN
    SELECT count(*) INTO v_cnt FROM app.list_remittance_exceptions(NULL, 'open', NULL, NULL);
    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'cod_exceptions', 'tier', 'important', 'icon', 'truck',
        'count', LEAST(v_cnt, 100), 'more', (v_cnt > 100),
        'href', '#/sales/remittances', 'sig', 'cod:' || LEAST(v_cnt, 100)
      ));
    END IF;
  END IF;

  -- 11 & 12. استعادة المتجر: قائمة انتظار توفّر مخزونها (مهم) + سلات متروكة مفتوحة (للمتابعة) — جديد
  IF app_private.can('reservations.view') OR app_private.can('catalog.view') THEN
    SELECT r.carts, r.waitlist INTO v_carts, v_wait FROM app.read_store_recovery() r LIMIT 1;

    SELECT count(*), string_agg(coalesce(x ->> 'product_name', x ->> 'customer_name'), '، ')
    INTO v_cnt, v_sample
    FROM jsonb_array_elements(coalesce(v_wait, '[]'::jsonb)) x
    WHERE coalesce((x ->> 'is_restocked')::boolean, false) = true;

    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'store_waitlist_restocked', 'tier', 'important', 'icon', 'sparkles',
        'count', v_cnt, 'sample', left(coalesce(v_sample, ''), 140),
        'href', '#/store/recovery', 'sig', 'wl:' || v_cnt
      ));
    END IF;

    SELECT count(*) INTO v_cnt2
    FROM jsonb_array_elements(coalesce(v_carts, '[]'::jsonb)) x
    WHERE coalesce(x ->> 'status', '') = 'open';

    IF coalesce(v_cnt2, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'store_abandoned_carts', 'tier', 'followup', 'icon', 'shopping-bag',
        'count', v_cnt2,
        'href', '#/store/recovery', 'sig', 'cart:' || v_cnt2
      ));
    END IF;

    -- 13. تقييمات الزبائن بانتظار الاعتماد (للمتابعة) — جديد
    SELECT count(*), string_agg(coalesce(rv.product_name, rv.customer_name), '، ')
    INTO v_cnt, v_sample
    FROM (SELECT product_name, customer_name FROM app.list_store_reviews('pending', NULL)) rv;

    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'store_pending_reviews', 'tier', 'followup', 'icon', 'eye',
        'count', v_cnt, 'sample', left(coalesce(v_sample, ''), 140),
        'href', '#/store/recovery', 'sig', 'rev:' || v_cnt
      ));
    END IF;
  END IF;

  -- 14. مرتجعات في مخزن الحجر بانتظار الفحص (للمتابعة)
  IF app_private.can('returns.inspect') THEN
    SELECT count(*) INTO v_cnt FROM app.list_quarantine(NULL);
    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'quarantine_returns', 'tier', 'followup', 'icon', 'package',
        'count', v_cnt, 'href', '#/inventory/inspection', 'sig', 'qr:' || v_cnt
      ));
    END IF;
  END IF;

  -- 15. دفعات مقدمة غير مخصصة على فواتير (للمتابعة)
  IF app_private.can('reports.finance') OR app_private.can('payments.collect') OR app_private.can('payments.disburse') THEN
    SELECT count(*) INTO v_cnt FROM app.list_unallocated_parties(NULL);
    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'unallocated_parties', 'tier', 'followup', 'icon', 'wallet',
        'count', LEAST(v_cnt, 100), 'more', (v_cnt > 100),
        'href', '#/accounting/payments', 'sig', 'unalloc:' || LEAST(v_cnt, 100)
      ));
    END IF;
  END IF;

  -- 16. تنبيهات تغيّر تكلفة الاستبدال (للمتابعة)
  IF app_private.can('procurement.view') OR app_private.can('procurement.invoice') OR app_private.can('reports.finance') THEN
    SELECT count(*), string_agg(coalesce(rc.name, rc.label), '، ')
    INTO v_cnt, v_sample
    FROM (SELECT name, label FROM app.read_replacement_costs(NULL, 'only', NULL, NULL)) rc;

    IF coalesce(v_cnt, 0) > 0 THEN
      v_alerts := v_alerts || jsonb_build_array(jsonb_build_object(
        'id', 'replacement_alerts', 'tier', 'followup', 'icon', 'bar-chart-3',
        'count', LEAST(v_cnt, 100), 'sample', left(coalesce(v_sample, ''), 140),
        'href', '#/purchases/invoices', 'sig', 'rep:' || LEAST(v_cnt, 100)
      ));
    END IF;
  END IF;

  -- حالات التأجيل/الإنجاز المتزامنة للمستخدم الحالي فقط
  SELECT coalesce(jsonb_object_agg(
    s.alert_id,
    jsonb_build_object(
      'until', floor(extract(epoch FROM s.until_at) * 1000)::bigint,
      'mode', s.mode,
      'sig', s.sig
    )
  ), '{}'::jsonb)
  INTO v_prefs
  FROM app.user_notification_states s
  WHERE s.company_id = v_company
    AND s.user_id = v_user
    AND s.until_at > now();

  RETURN QUERY SELECT v_alerts, v_prefs, now();
END $$;

REVOKE ALL ON FUNCTION app.read_alerts_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.read_alerts_summary() TO qayd_app;

-- 3. أمر مزامنة حالة التنبيه (تم ✓ / ذكّرني / إلغاء التأجيل) على الخادم
CREATE OR REPLACE FUNCTION app_private.do_notifications_set_state(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_member uuid := app_private.require_member();
  c        uuid := app.company_id();
  u        uuid := app.user_id();
  v_alert  text := trim(coalesce(p ->> 'alert_id', ''));
  v_mode   text := coalesce(p ->> 'mode', '');
  v_sig    text := left(coalesce(p ->> 'sig', ''), 120);
  v_until  timestamptz;
BEGIN
  IF v_alert = '' OR char_length(v_alert) > 64 THEN
    PERFORM app_private.invalid('alert_id');
  END IF;

  IF v_mode = 'clear' THEN
    DELETE FROM app.user_notification_states
    WHERE company_id = c AND user_id = u AND alert_id = v_alert;
    RETURN app_private.res('notification_state', v_member, 1) || jsonb_build_object('alert_id', v_alert, 'mode', 'clear');
  END IF;

  IF v_mode NOT IN ('done', 'day', 'week', 'month') THEN
    PERFORM app_private.invalid('mode');
  END IF;

  v_until := coalesce(
    NULLIF(p ->> 'until_at', '')::timestamptz,
    now() + CASE v_mode
      WHEN 'week'  THEN interval '7 days'
      WHEN 'month' THEN interval '30 days'
      ELSE interval '1 day'
    END
  );

  INSERT INTO app.user_notification_states (company_id, user_id, alert_id, mode, until_at, sig, updated_at)
  VALUES (c, u, v_alert, v_mode, v_until, v_sig, now())
  ON CONFLICT (company_id, user_id, alert_id) DO UPDATE
    SET mode = EXCLUDED.mode,
        until_at = EXCLUDED.until_at,
        sig = EXCLUDED.sig,
        updated_at = now();

  RETURN app_private.res('notification_state', v_member, 1) || jsonb_build_object(
    'alert_id', v_alert,
    'mode', v_mode,
    'until', floor(extract(epoch FROM v_until) * 1000)::bigint,
    'sig', v_sig
  );
END $$;

ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (type, version, scope, handler, permission, scope_source, risk, requires_reason, needs_version, locks_company, max_lines, payload_keys, audited, audit_kind, audit_key, audit_fields, operator_ok) VALUES
  ('notifications.set_state', 1, 'company', 'do_notifications_set_state', NULL, 'company', 'normal', false, false, false, 1, '{alert_id,mode,sig,until_at}', false, NULL, NULL, '{}', false)
ON CONFLICT (type, version) DO NOTHING;
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;
