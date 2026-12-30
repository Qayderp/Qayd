-- الترحيل 0145: وحدة المتجر الإلكتروني المتكاملة (Storefront Module) — منقولة ومكيّفة من Orbit Boutique إلى بنية قيد V2
-- عزل كامل لكل شركة بـ FORCE ROW LEVEL SECURITY، بدون تسريب أسعار التكلفة (Zero Cost-Price Leak)،
-- ودعم وضعي استلام الطلب: «قيد المراجعة» مع تحويل بضغطة زر إلى طلب/حجز قيد، أو «حجز مباشر تلقائي» من طلب الزبون.
SET LOCAL ROLE qayd_context;
CREATE FUNCTION app_private.sign_storefront_context(p_company uuid, p_actor uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
BEGIN
  PERFORM app_private.sign_context(p_company, coalesce(p_actor, '00000000-0000-0000-0000-000000000000'::uuid), '00000000-0000-0000-0000-000000000000'::uuid);
END $$;
REVOKE ALL ON FUNCTION app_private.sign_storefront_context(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.sign_storefront_context(uuid, uuid) TO qayd_owner;
SET LOCAL ROLE qayd_owner;

-- ====================================================================================================
-- 1. الجداول الأساسية لوحدة المتجر (كلها معزولة بـ company_id وFORCE ROW LEVEL SECURITY)
-- ====================================================================================================

-- 1.1 فهرس الروابط العامة (Slug -> company_id) للحل الآمن تحت FORCE RLS
CREATE TABLE app.store_slugs (
  slug       text PRIMARY KEY CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'),
  company_id uuid NOT NULL UNIQUE REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  is_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 1.2 إعدادات وهوية ومظهر المتجر الإلكتروني لكل شركة
CREATE TABLE app.store_settings (
  company_id              uuid PRIMARY KEY REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  slug                    text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'),
  is_enabled              boolean NOT NULL DEFAULT false,
  store_name              text CHECK (store_name IS NULL OR (store_name = btrim(store_name) AND char_length(store_name) BETWEEN 1 AND 120)),
  tagline                 text CHECK (tagline IS NULL OR char_length(tagline) <= 240),
  whatsapp_phone          text CHECK (whatsapp_phone IS NULL OR char_length(whatsapp_phone) BETWEEN 6 AND 25),
  instagram_url           text CHECK (instagram_url IS NULL OR char_length(instagram_url) <= 240),
  facebook_url            text CHECK (facebook_url IS NULL OR char_length(facebook_url) <= 240),
  tiktok_url              text CHECK (tiktok_url IS NULL OR char_length(tiktok_url) <= 240),
  currency_label          text NOT NULL DEFAULT 'د.ل' CHECK (char_length(currency_label) BETWEEN 1 AND 12),
  default_branch_id       uuid,
  default_warehouse_id    uuid,
  order_mode              text NOT NULL DEFAULT 'review' CHECK (order_mode IN ('review', 'auto_reserve')),
  auto_reserve_actor_id   uuid REFERENCES app.users (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  free_shipping_threshold numeric(14,3) CHECK (free_shipping_threshold IS NULL OR free_shipping_threshold >= 0),
  meta_pixel_id           text CHECK (meta_pixel_id IS NULL OR meta_pixel_id ~ '^[0-9]{5,25}$'),
  theme_config            jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(theme_config) = 'object' AND pg_column_size(theme_config) <= 32768),
  version                 integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, default_branch_id) REFERENCES app.branches (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, default_warehouse_id) REFERENCES app.warehouses (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- 1.3 إعدادات عرض الأصناف في المتجر (مرتبطة 1:1 مع app.products دون تكرار بيانات الصنف)
CREATE TABLE app.store_product_settings (
  company_id         uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  product_id         uuid NOT NULL,
  show_in_storefront boolean NOT NULL DEFAULT false,
  is_featured        boolean NOT NULL DEFAULT false,
  sort_order         integer NOT NULL DEFAULT 100 CHECK (sort_order BETWEEN 0 AND 99999),
  badge              text CHECK (badge IS NULL OR char_length(badge) <= 40),
  compare_at_price   numeric(14,3) CHECK (compare_at_price IS NULL OR compare_at_price >= 0),
  store_description  text CHECK (store_description IS NULL OR char_length(store_description) <= 2000),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, product_id),
  FOREIGN KEY (company_id, product_id) REFERENCES app.products (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX store_product_visible_idx
  ON app.store_product_settings (company_id, is_featured DESC, sort_order, product_id)
  WHERE show_in_storefront = true;

-- 1.4 أسعار الشحن للمدن الليبية (مرتبطة مباشرة بجدول app.cities القائم في قيد)
CREATE TABLE app.store_shipping_rates (
  company_id uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  city_id    smallint NOT NULL REFERENCES app.cities (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  fee        numeric(14,3) NOT NULL DEFAULT 0 CHECK (fee >= 0),
  eta_text   text CHECK (eta_text IS NULL OR char_length(eta_text) <= 60),
  is_active  boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, city_id)
);

-- 1.5 أكواد الخصم والعروض (الكوبونات)
CREATE TABLE app.store_promo_codes (
  company_id       uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id               uuid NOT NULL,
  code             text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{3,32}$'),
  discount_type    text NOT NULL CHECK (discount_type IN ('percent', 'fixed', 'free_shipping')),
  discount_value   numeric(14,3) NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
  min_order_amount numeric(14,3) NOT NULL DEFAULT 0 CHECK (min_order_amount >= 0),
  max_uses         integer CHECK (max_uses IS NULL OR max_uses > 0),
  used_count       integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  expires_at       timestamptz,
  is_active        boolean NOT NULL DEFAULT true,
  version          integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, code),
  CHECK (discount_type <> 'percent' OR discount_value <= 100)
);

-- 1.6 طلبات المتجر الإلكترونية وسطورها (مع ربط اختياري/مباشر بـ app.reservations في قيد)
CREATE TABLE app.store_orders (
  company_id        uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id                uuid NOT NULL,
  order_no          text NOT NULL CHECK (char_length(order_no) BETWEEN 4 AND 32),
  status            text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'confirmed', 'converted', 'cancelled')),
  customer_name     text NOT NULL CHECK (char_length(btrim(customer_name)) BETWEEN 2 AND 120),
  customer_phone    text NOT NULL CHECK (char_length(customer_phone) BETWEEN 6 AND 25),
  customer_phone2   text CHECK (customer_phone2 IS NULL OR char_length(customer_phone2) BETWEEN 6 AND 25),
  fulfillment       text NOT NULL DEFAULT 'courier' CHECK (fulfillment IN ('courier', 'pickup')),
  city_id           smallint REFERENCES app.cities (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  area              text CHECK (area IS NULL OR char_length(area) <= 120),
  street            text CHECK (street IS NULL OR char_length(street) <= 160),
  landmark          text CHECK (landmark IS NULL OR char_length(landmark) <= 160),
  note              text CHECK (note IS NULL OR char_length(note) <= 400),
  promo_code        text CHECK (promo_code IS NULL OR char_length(promo_code) <= 32),
  subtotal          numeric(14,3) NOT NULL CHECK (subtotal >= 0),
  discount_amount   numeric(14,3) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  delivery_fee      numeric(14,3) NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  total             numeric(14,3) NOT NULL CHECK (total >= 0),
  reservation_id    uuid,
  auto_reserve_note text CHECK (auto_reserve_note IS NULL OR char_length(auto_reserve_note) <= 240),
  source_ip_hash    text CHECK (source_ip_hash IS NULL OR char_length(source_ip_hash) <= 64),
  version           integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, order_no),
  FOREIGN KEY (company_id, reservation_id) REFERENCES app.reservations (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX store_orders_status_created_idx ON app.store_orders (company_id, status, created_at DESC, id);
CREATE INDEX store_orders_phone_idx ON app.store_orders (company_id, customer_phone);
CREATE INDEX store_orders_reservation_idx ON app.store_orders (company_id, reservation_id) WHERE reservation_id IS NOT NULL;

CREATE TABLE app.store_order_lines (
  company_id    uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  order_id      uuid NOT NULL,
  line_no       smallint NOT NULL CHECK (line_no > 0),
  product_id    uuid NOT NULL,
  variant_id    uuid NOT NULL,
  product_name  text NOT NULL CHECK (char_length(product_name) BETWEEN 1 AND 160),
  variant_label text CHECK (variant_label IS NULL OR char_length(variant_label) <= 120),
  qty           numeric(14,3) NOT NULL CHECK (qty > 0),
  unit_price    numeric(14,3) NOT NULL CHECK (unit_price >= 0),
  line_total    numeric(14,3) NOT NULL CHECK (line_total >= 0),
  PRIMARY KEY (company_id, order_id, line_no),
  FOREIGN KEY (company_id, order_id) REFERENCES app.store_orders (company_id, id) ON DELETE CASCADE ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, product_id) REFERENCES app.products (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, variant_id) REFERENCES app.product_variants (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- 1.7 السلات المتروكة وقائمة انتظار المقاسات والألوان (الاسترجاع عبر واتساب)
CREATE TABLE app.store_abandoned_carts (
  company_id     uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id             uuid NOT NULL,
  session_key    text NOT NULL CHECK (char_length(session_key) BETWEEN 4 AND 80),
  customer_name  text CHECK (customer_name IS NULL OR char_length(customer_name) <= 120),
  customer_phone text CHECK (customer_phone IS NULL OR char_length(customer_phone) <= 25),
  city_id        smallint REFERENCES app.cities (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  items          jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(items) = 'array' AND pg_column_size(items) <= 16384),
  subtotal       numeric(14,3) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'contacted', 'recovered', 'dismissed')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, session_key)
);
CREATE INDEX store_abandoned_carts_status_idx ON app.store_abandoned_carts (company_id, status, updated_at DESC);

CREATE TABLE app.store_waitlist (
  company_id     uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  id             uuid NOT NULL,
  product_id     uuid NOT NULL,
  variant_id     uuid,
  customer_name  text CHECK (customer_name IS NULL OR char_length(customer_name) <= 120),
  customer_phone text NOT NULL CHECK (char_length(customer_phone) BETWEEN 6 AND 25),
  status         text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'notified', 'converted', 'dismissed')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES app.products (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (company_id, variant_id) REFERENCES app.product_variants (company_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX store_waitlist_status_idx ON app.store_waitlist (company_id, status, created_at DESC);

-- 1.8 حماية معدل الطلبات العامة (CGNAT-safe Rate Limiting)
CREATE TABLE app.store_rate_limits (
  company_id   uuid NOT NULL REFERENCES app.companies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  bucket_key   text NOT NULL CHECK (char_length(bucket_key) BETWEEN 3 AND 120),
  window_start timestamptz NOT NULL,
  hits         integer NOT NULL DEFAULT 1 CHECK (hits > 0),
  PRIMARY KEY (company_id, bucket_key, window_start)
);

-- ====================================================================================================
-- 2. تفعيل وفرض RLS على جميع جداول المتجر (100% امتثال لبوابة الإطلاق)
-- ====================================================================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'store_slugs', 'store_settings', 'store_product_settings', 'store_shipping_rates',
    'store_promo_codes', 'store_orders', 'store_order_lines',
    'store_abandoned_carts', 'store_waitlist', 'store_rate_limits'
  ] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON app.%I FOR ALL TO qayd_app, qayd_owner USING (company_id = (SELECT app.company_id())) WITH CHECK (company_id = (SELECT app.company_id()))', t);
  END LOOP;
END $$;

-- سياسة قراءة الرابط العام المفعّل فقط لصالح qayd_owner داخل دوال الواجهة العامة SECURITY DEFINER
CREATE POLICY public_slug_resolve ON app.store_slugs FOR SELECT TO qayd_owner USING (is_enabled = true);

-- ====================================================================================================
-- 3. مساعدات داخلية (حل الرابط العام، حساب المتاح، وتنفيذ التحويل إلى حجز قيد)
-- ====================================================================================================

CREATE FUNCTION app_private.store_resolve_slug(p_slug text) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_slug text := lower(btrim(coalesce(p_slug, '')));
  v_co uuid;
BEGIN
  IF v_slug = '' OR v_slug !~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$' THEN
    RAISE EXCEPTION 'store not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT s.company_id INTO v_co FROM app.store_slugs s WHERE s.slug = v_slug AND s.is_enabled = true;
  IF v_co IS NULL THEN
    RAISE EXCEPTION 'store not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM app_private.sign_storefront_context(v_co, NULL);
  RETURN v_co;
END $$;

CREATE FUNCTION app_private.store_available_qty(p_company uuid, p_variant uuid, p_warehouse uuid) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog, app, pg_temp AS $$
  SELECT greatest(0::numeric,
    coalesce((SELECT sum(s.on_hand) FROM app.stock_balances s
      WHERE s.company_id = p_company AND s.variant_id = p_variant AND (p_warehouse IS NULL OR s.warehouse_id = p_warehouse)), 0)
    - coalesce((SELECT sum(sc.open) FROM app.stock_claims sc
      WHERE sc.company_id = p_company AND sc.variant_id = p_variant AND (p_warehouse IS NULL OR sc.warehouse_id = p_warehouse)
        AND sc.open > 0 AND (sc.expires_at IS NULL OR sc.expires_at > now())), 0)
  )
$$;

CREATE FUNCTION app_private.store_rate_hit(p_company uuid, p_bucket text, p_limit integer, p_window_secs integer) RETURNS boolean
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  v_win timestamptz := to_timestamp(floor(extract(epoch FROM now()) / p_window_secs) * p_window_secs);
  v_hits integer;
BEGIN
  DELETE FROM app.store_rate_limits WHERE company_id = p_company AND window_start < now() - interval '2 hours';
  INSERT INTO app.store_rate_limits (company_id, bucket_key, window_start, hits)
  VALUES (p_company, left(p_bucket, 120), v_win, 1)
  ON CONFLICT (company_id, bucket_key, window_start) DO UPDATE SET hits = app.store_rate_limits.hits + 1
  RETURNING hits INTO v_hits;
  RETURN v_hits <= p_limit;
END $$;

-- ====================================================================================================
-- 4. دوال القراءة الإدارية (COMPANY_READS)
-- ====================================================================================================

CREATE FUNCTION app.read_store_settings() RETURNS TABLE (configured boolean, settings jsonb, stats jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  s app.store_settings;
  v_co_name text;
  v_stats jsonb;
BEGIN
  IF NOT (app_private.can('company.manage') OR app_private.can('catalog.view') OR app_private.can('reservations.view')) THEN
    PERFORM app_private.require_any('catalog.view');
  END IF;
  SELECT name INTO v_co_name FROM app.companies WHERE id = c;
  SELECT * INTO s FROM app.store_settings WHERE company_id = c;

  SELECT jsonb_build_object(
    'published_products', (SELECT count(*)::int FROM app.store_product_settings sp JOIN app.products p ON p.company_id = sp.company_id AND p.id = sp.product_id WHERE sp.company_id = c AND sp.show_in_storefront = true AND p.status = 'active'),
    'pending_orders', (SELECT count(*)::int FROM app.store_orders o WHERE o.company_id = c AND o.status = 'pending_review'),
    'converted_orders', (SELECT count(*)::int FROM app.store_orders o WHERE o.company_id = c AND o.status = 'converted'),
    'total_orders', (SELECT count(*)::int FROM app.store_orders o WHERE o.company_id = c),
    'active_promos', (SELECT count(*)::int FROM app.store_promo_codes pr WHERE pr.company_id = c AND pr.is_active = true AND (pr.expires_at IS NULL OR pr.expires_at > now())),
    'open_carts', (SELECT count(*)::int FROM app.store_abandoned_carts ac WHERE ac.company_id = c AND ac.status = 'open'),
    'waiting_list', (SELECT count(*)::int FROM app.store_waitlist wl WHERE wl.company_id = c AND wl.status = 'waiting')
  ) INTO v_stats;

  RETURN QUERY SELECT (s.company_id IS NOT NULL), jsonb_build_object(
    'slug', coalesce(s.slug, ''),
    'is_enabled', coalesce(s.is_enabled, false),
    'store_name', coalesce(s.store_name, v_co_name, 'متجر قيد'),
    'tagline', coalesce(s.tagline, ''),
    'whatsapp_phone', coalesce(s.whatsapp_phone, ''),
    'instagram_url', coalesce(s.instagram_url, ''),
    'facebook_url', coalesce(s.facebook_url, ''),
    'tiktok_url', coalesce(s.tiktok_url, ''),
    'currency_label', coalesce(s.currency_label, 'د.ل'),
    'default_branch_id', s.default_branch_id,
    'default_warehouse_id', s.default_warehouse_id,
    'order_mode', coalesce(s.order_mode, 'review'),
    'free_shipping_threshold', s.free_shipping_threshold,
    'meta_pixel_id', coalesce(s.meta_pixel_id, ''),
    'theme_config', coalesce(s.theme_config, '{}'::jsonb),
    'version', coalesce(s.version, 0)
  ), v_stats;
END $$;
GRANT EXECUTE ON FUNCTION app.read_store_settings() TO qayd_app;

CREATE FUNCTION app.list_store_catalog(p_q text, p_visible text, p_after uuid)
RETURNS TABLE (
  id uuid, code text, name text, category text, brand text, price numeric, status text,
  image_url text, variants_count integer, available_qty numeric,
  show_in_storefront boolean, is_featured boolean, sort_order integer,
  badge text, compare_at_price numeric, store_description text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  q text := nullif(lower(btrim(p_q)), '');
  v_wh uuid;
BEGIN
  PERFORM app_private.require_any('catalog.view');
  SELECT default_warehouse_id INTO v_wh FROM app.store_settings WHERE company_id = c;
  RETURN QUERY
  SELECT
    p.id, p.code, p.name, cat.name, br.name, p.price, p.status,
    p.image_url,
    (SELECT count(*)::int FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id AND v.status = 'active'),
    coalesce((SELECT sum(app_private.store_available_qty(c, v.id, v_wh))
      FROM app.product_variants v WHERE v.company_id = c AND v.product_id = p.id AND v.status = 'active'), 0),
    coalesce(sp.show_in_storefront, false),
    coalesce(sp.is_featured, false),
    coalesce(sp.sort_order, 100),
    sp.badge,
    sp.compare_at_price,
    sp.store_description
  FROM app.products p
  LEFT JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
  LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
  LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
  WHERE p.company_id = c
    AND p.kind <> 'service'
    AND (p_after IS NULL OR p.id > p_after)
    AND (q IS NULL OR lower(p.name) LIKE '%' || q || '%' OR p.code = btrim(p_q))
    AND (p_visible IS NULL OR p_visible = '' OR (p_visible = 'visible' AND coalesce(sp.show_in_storefront, false) = true)
      OR (p_visible = 'hidden' AND coalesce(sp.show_in_storefront, false) = false))
  ORDER BY coalesce(sp.show_in_storefront, false) DESC, coalesce(sp.sort_order, 100), p.id
  LIMIT 101;
END $$;
GRANT EXECUTE ON FUNCTION app.list_store_catalog(text, text, uuid) TO qayd_app;

CREATE FUNCTION app.read_store_shipping() RETURNS TABLE (cities jsonb, total integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT (app_private.can('company.manage') OR app_private.can('catalog.view') OR app_private.can('reservations.view')) THEN
    PERFORM app_private.require_any('catalog.view');
  END IF;
  RETURN QUERY SELECT coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'city_id', ci.id,
      'name', ci.name,
      'name_en', ci.name_en,
      'region', ci.region,
      'fee', coalesce(sr.fee, 0),
      'eta_text', coalesce(sr.eta_text, ''),
      'is_active', coalesce(sr.is_active, false),
      'configured', (sr.city_id IS NOT NULL)
    ) ORDER BY ci.id)
    FROM app.cities ci
    LEFT JOIN app.store_shipping_rates sr ON sr.company_id = c AND sr.city_id = ci.id
  ), '[]'::jsonb), (SELECT count(*)::integer FROM app.cities);
END $$;
GRANT EXECUTE ON FUNCTION app.read_store_shipping() TO qayd_app;

CREATE FUNCTION app.list_store_promos(p_after uuid)
RETURNS TABLE (
  id uuid, code text, discount_type text, discount_value numeric,
  min_order_amount numeric, max_uses integer, used_count integer,
  expires_at timestamptz, is_active boolean, created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT (app_private.can('company.manage') OR app_private.can('catalog.view')) THEN
    PERFORM app_private.require_any('catalog.view');
  END IF;
  RETURN QUERY
  SELECT pr.id, pr.code, pr.discount_type, pr.discount_value,
    pr.min_order_amount, pr.max_uses, pr.used_count,
    pr.expires_at, pr.is_active, pr.created_at
  FROM app.store_promo_codes pr
  WHERE pr.company_id = c AND (p_after IS NULL OR pr.id > p_after)
  ORDER BY pr.created_at DESC, pr.id
  LIMIT 101;
END $$;
GRANT EXECUTE ON FUNCTION app.list_store_promos(uuid) TO qayd_app;

CREATE FUNCTION app.list_store_orders(p_q text, p_status text, p_after uuid)
RETURNS TABLE (
  id uuid, order_no text, status text, customer_name text, customer_phone text,
  fulfillment text, city_id smallint, city_name text, area text, street text, landmark text,
  note text, promo_code text, subtotal numeric, discount_amount numeric, delivery_fee numeric, total numeric,
  reservation_id uuid, reservation_no bigint, auto_reserve_note text,
  lines jsonb, created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  q text := nullif(lower(btrim(p_q)), '');
BEGIN
  PERFORM app_private.require_any('reservations.view');
  RETURN QUERY
  SELECT
    o.id, o.order_no, o.status, o.customer_name, o.customer_phone,
    o.fulfillment, o.city_id, ci.name, o.area, o.street, o.landmark,
    o.note, o.promo_code, o.subtotal, o.discount_amount, o.delivery_fee, o.total,
    o.reservation_id, r.no, o.auto_reserve_note,
    coalesce((SELECT jsonb_agg(jsonb_build_object(
      'line_no', l.line_no, 'product_id', l.product_id, 'variant_id', l.variant_id,
      'product_name', l.product_name, 'variant_label', l.variant_label,
      'qty', l.qty, 'unit_price', l.unit_price, 'line_total', l.line_total
    ) ORDER BY l.line_no) FROM app.store_order_lines l WHERE l.company_id = c AND l.order_id = o.id), '[]'::jsonb),
    o.created_at
  FROM app.store_orders o
  LEFT JOIN app.cities ci ON ci.id = o.city_id
  LEFT JOIN app.reservations r ON r.company_id = o.company_id AND r.id = o.reservation_id
  WHERE o.company_id = c
    AND (p_after IS NULL OR o.id > p_after)
    AND (p_status IS NULL OR p_status = '' OR o.status = p_status)
    AND (q IS NULL OR lower(o.order_no) LIKE '%' || q || '%' OR lower(o.customer_name) LIKE '%' || q || '%' OR o.customer_phone LIKE '%' || q || '%')
  ORDER BY o.created_at DESC, o.id
  LIMIT 101;
END $$;
GRANT EXECUTE ON FUNCTION app.list_store_orders(text, text, uuid) TO qayd_app;

CREATE FUNCTION app.read_store_recovery() RETURNS TABLE (carts jsonb, waitlist jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE c uuid := app.company_id();
BEGIN
  IF NOT (app_private.can('reservations.view') OR app_private.can('catalog.view')) THEN
    PERFORM app_private.require_any('reservations.view');
  END IF;
  RETURN QUERY SELECT coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', ac.id, 'session_key', ac.session_key,
        'customer_name', ac.customer_name, 'customer_phone', ac.customer_phone,
        'city_name', ci.name, 'items', ac.items, 'subtotal', ac.subtotal,
        'status', ac.status, 'updated_at', ac.updated_at
      ) ORDER BY ac.updated_at DESC)
      FROM app.store_abandoned_carts ac
      LEFT JOIN app.cities ci ON ci.id = ac.city_id
      WHERE ac.company_id = c
    ), '[]'::jsonb), coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', wl.id, 'product_id', wl.product_id, 'product_name', p.name,
        'variant_id', wl.variant_id, 'variant_label', v.label,
        'customer_name', wl.customer_name, 'customer_phone', wl.customer_phone,
        'status', wl.status, 'created_at', wl.created_at
      ) ORDER BY wl.created_at DESC)
      FROM app.store_waitlist wl
      JOIN app.products p ON p.company_id = wl.company_id AND p.id = wl.product_id
      LEFT JOIN app.product_variants v ON v.company_id = wl.company_id AND v.id = wl.variant_id
      WHERE wl.company_id = c
    ), '[]'::jsonb);
END $$;
GRANT EXECUTE ON FUNCTION app.read_store_recovery() TO qayd_app;

-- ====================================================================================================
-- 5. دوال الأوامر الإدارية (app_private.do_store_*)
-- ====================================================================================================

CREATE FUNCTION app_private.do_store_save_settings(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  u uuid := app.user_id();
  v_slug text := lower(btrim(coalesce(p ->> 'slug', '')));
  v_enabled boolean := coalesce((p ->> 'enabled')::boolean, false);
  v_branch uuid := nullif(p ->> 'branch', '')::uuid;
  v_wh uuid := nullif(p ->> 'warehouse', '')::uuid;
  v_mode text := coalesce(nullif(btrim(p ->> 'order_mode'), ''), 'review');
  v_ver integer;
BEGIN
  PERFORM app_private.require('company.manage');
  IF v_slug !~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$' THEN
    PERFORM app_private.invalid('slug');
  END IF;
  IF v_mode NOT IN ('review', 'auto_reserve') THEN
    PERFORM app_private.invalid('order_mode');
  END IF;
  IF v_branch IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.branches b WHERE b.company_id = c AND b.id = v_branch) THEN
    PERFORM app_private.invalid('branch');
  END IF;
  IF v_wh IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.warehouses w WHERE w.company_id = c AND w.id = v_wh) THEN
    PERFORM app_private.invalid('warehouse');
  END IF;
  IF v_mode = 'auto_reserve' AND (v_branch IS NULL OR v_wh IS NULL) THEN
    PERFORM app_private.invalid('warehouse');
  END IF;

  -- تحقق أن الرابط غير محجوز لشركة أخرى
  IF EXISTS (SELECT 1 FROM app.store_slugs s WHERE s.slug = v_slug AND s.company_id <> c) THEN
    RAISE EXCEPTION 'slug already in use' USING ERRCODE = '23505', DETAIL = 'SLUG_TAKEN';
  END IF;

  INSERT INTO app.store_settings (
    company_id, slug, is_enabled, store_name, tagline, whatsapp_phone,
    instagram_url, facebook_url, tiktok_url, currency_label,
    default_branch_id, default_warehouse_id, order_mode, auto_reserve_actor_id,
    free_shipping_threshold, meta_pixel_id, theme_config
  ) VALUES (
    c, v_slug, v_enabled,
    nullif(btrim(p ->> 'store_name'), ''),
    nullif(btrim(p ->> 'tagline'), ''),
    nullif(btrim(p ->> 'whatsapp_phone'), ''),
    nullif(btrim(p ->> 'instagram_url'), ''),
    nullif(btrim(p ->> 'facebook_url'), ''),
    nullif(btrim(p ->> 'tiktok_url'), ''),
    coalesce(nullif(btrim(p ->> 'currency_label'), ''), 'د.ل'),
    v_branch, v_wh, v_mode,
    CASE WHEN v_mode = 'auto_reserve' THEN u ELSE NULL END,
    CASE WHEN p ? 'free_shipping_threshold' AND p ->> 'free_shipping_threshold' IS NOT NULL THEN (p ->> 'free_shipping_threshold')::numeric ELSE NULL END,
    nullif(btrim(p ->> 'meta_pixel_id'), ''),
    coalesce(p -> 'theme_config', '{}'::jsonb)
  )
  ON CONFLICT (company_id) DO UPDATE SET
    slug = EXCLUDED.slug,
    is_enabled = EXCLUDED.is_enabled,
    store_name = coalesce(EXCLUDED.store_name, app.store_settings.store_name),
    tagline = coalesce(EXCLUDED.tagline, app.store_settings.tagline),
    whatsapp_phone = CASE WHEN p ? 'whatsapp_phone' THEN EXCLUDED.whatsapp_phone ELSE app.store_settings.whatsapp_phone END,
    instagram_url = CASE WHEN p ? 'instagram_url' THEN EXCLUDED.instagram_url ELSE app.store_settings.instagram_url END,
    facebook_url = CASE WHEN p ? 'facebook_url' THEN EXCLUDED.facebook_url ELSE app.store_settings.facebook_url END,
    tiktok_url = CASE WHEN p ? 'tiktok_url' THEN EXCLUDED.tiktok_url ELSE app.store_settings.tiktok_url END,
    currency_label = coalesce(EXCLUDED.currency_label, app.store_settings.currency_label),
    default_branch_id = CASE WHEN p ? 'branch' THEN EXCLUDED.default_branch_id ELSE app.store_settings.default_branch_id END,
    default_warehouse_id = CASE WHEN p ? 'warehouse' THEN EXCLUDED.default_warehouse_id ELSE app.store_settings.default_warehouse_id END,
    order_mode = EXCLUDED.order_mode,
    auto_reserve_actor_id = CASE WHEN EXCLUDED.order_mode = 'auto_reserve' THEN u ELSE app.store_settings.auto_reserve_actor_id END,
    free_shipping_threshold = CASE WHEN p ? 'free_shipping_threshold' THEN EXCLUDED.free_shipping_threshold ELSE app.store_settings.free_shipping_threshold END,
    meta_pixel_id = CASE WHEN p ? 'meta_pixel_id' THEN EXCLUDED.meta_pixel_id ELSE app.store_settings.meta_pixel_id END,
    theme_config = CASE WHEN p ? 'theme_config' THEN EXCLUDED.theme_config ELSE app.store_settings.theme_config END,
    version = app.store_settings.version + 1,
    updated_at = now()
  RETURNING version INTO v_ver;

  DELETE FROM app.store_slugs WHERE company_id = c AND slug <> v_slug;
  INSERT INTO app.store_slugs (slug, company_id, is_enabled, updated_at)
  VALUES (v_slug, c, v_enabled, now())
  ON CONFLICT (slug) DO UPDATE SET is_enabled = EXCLUDED.is_enabled, updated_at = now();

  PERFORM app_private.record_company_event(c, u, 'store_settings_saved', c);
  RETURN app_private.res('store_settings', c, v_ver) || jsonb_build_object('slug', v_slug);
END $$;

CREATE FUNCTION app_private.do_store_set_product(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_prod uuid := (p ->> 'product')::uuid;
BEGIN
  PERFORM app_private.require_any('catalog.manage');
  IF NOT EXISTS (SELECT 1 FROM app.products x WHERE x.company_id = c AND x.id = v_prod) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO app.store_product_settings (
    company_id, product_id, show_in_storefront, is_featured, sort_order, badge, compare_at_price, store_description, updated_at
  ) VALUES (
    c, v_prod,
    coalesce((p ->> 'visible')::boolean, false),
    coalesce((p ->> 'featured')::boolean, false),
    coalesce((p ->> 'sort_order')::integer, 100),
    nullif(btrim(p ->> 'badge'), ''),
    CASE WHEN p ? 'compare_at_price' AND p ->> 'compare_at_price' IS NOT NULL THEN (p ->> 'compare_at_price')::numeric ELSE NULL END,
    nullif(btrim(p ->> 'description'), ''),
    now()
  )
  ON CONFLICT (company_id, product_id) DO UPDATE SET
    show_in_storefront = CASE WHEN p ? 'visible' THEN EXCLUDED.show_in_storefront ELSE app.store_product_settings.show_in_storefront END,
    is_featured = CASE WHEN p ? 'featured' THEN EXCLUDED.is_featured ELSE app.store_product_settings.is_featured END,
    sort_order = CASE WHEN p ? 'sort_order' THEN EXCLUDED.sort_order ELSE app.store_product_settings.sort_order END,
    badge = CASE WHEN p ? 'badge' THEN EXCLUDED.badge ELSE app.store_product_settings.badge END,
    compare_at_price = CASE WHEN p ? 'compare_at_price' THEN EXCLUDED.compare_at_price ELSE app.store_product_settings.compare_at_price END,
    store_description = CASE WHEN p ? 'description' THEN EXCLUDED.store_description ELSE app.store_product_settings.store_description END,
    updated_at = now();
  PERFORM app_private.record_company_event(c, app.user_id(), 'store_product_updated', v_prod);
  RETURN app_private.res('store_product', v_prod, 1);
END $$;

CREATE FUNCTION app_private.do_store_set_shipping_rate(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_city smallint := (p ->> 'city')::smallint;
BEGIN
  PERFORM app_private.require('company.manage');
  IF NOT EXISTS (SELECT 1 FROM app.cities x WHERE x.id = v_city) THEN
    PERFORM app_private.invalid('city');
  END IF;
  INSERT INTO app.store_shipping_rates (company_id, city_id, fee, eta_text, is_active, updated_at)
  VALUES (
    c, v_city,
    coalesce((p ->> 'fee')::numeric, 0),
    nullif(btrim(p ->> 'eta'), ''),
    coalesce((p ->> 'active')::boolean, true),
    now()
  )
  ON CONFLICT (company_id, city_id) DO UPDATE SET
    fee = EXCLUDED.fee,
    eta_text = EXCLUDED.eta_text,
    is_active = EXCLUDED.is_active,
    updated_at = now();
  PERFORM app_private.record_company_event(c, app.user_id(), 'store_shipping_updated', c);
  RETURN app_private.res('store_shipping', c, v_city::integer);
END $$;

CREATE FUNCTION app_private.do_store_upsert_promo(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := coalesce(nullif(p ->> 'id', '')::uuid, app_private.new_id());
  v_code text := upper(btrim(coalesce(p ->> 'code', '')));
  v_type text := coalesce(p ->> 'discount_type', 'percent');
  v_val numeric := coalesce((p ->> 'discount_value')::numeric, 0);
BEGIN
  PERFORM app_private.require('company.manage');
  IF v_code !~ '^[A-Z0-9_-]{3,32}$' THEN PERFORM app_private.invalid('code'); END IF;
  IF v_type NOT IN ('percent', 'fixed', 'free_shipping') THEN PERFORM app_private.invalid('discount_type'); END IF;
  IF v_val < 0 OR (v_type = 'percent' AND v_val > 100) THEN PERFORM app_private.invalid('discount_value'); END IF;

  INSERT INTO app.store_promo_codes (
    company_id, id, code, discount_type, discount_value, min_order_amount, max_uses, expires_at, is_active
  ) VALUES (
    c, v_id, v_code, v_type, v_val,
    coalesce((p ->> 'min_order')::numeric, 0),
    CASE WHEN p ? 'max_uses' AND p ->> 'max_uses' IS NOT NULL THEN (p ->> 'max_uses')::integer ELSE NULL END,
    CASE WHEN p ? 'expires_at' AND nullif(p ->> 'expires_at', '') IS NOT NULL THEN (p ->> 'expires_at')::timestamptz ELSE NULL END,
    coalesce((p ->> 'active')::boolean, true)
  )
  ON CONFLICT (company_id, id) DO UPDATE SET
    code = EXCLUDED.code,
    discount_type = EXCLUDED.discount_type,
    discount_value = EXCLUDED.discount_value,
    min_order_amount = EXCLUDED.min_order_amount,
    max_uses = EXCLUDED.max_uses,
    expires_at = EXCLUDED.expires_at,
    is_active = EXCLUDED.is_active,
    version = app.store_promo_codes.version + 1,
    updated_at = now();
  PERFORM app_private.record_company_event(c, app.user_id(), 'store_promo_saved', v_id);
  RETURN app_private.res('store_promo', v_id, 1) || jsonb_build_object('code', v_code);
END $$;

CREATE FUNCTION app_private.do_store_delete_promo(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'promo')::uuid;
BEGIN
  PERFORM app_private.require('company.manage');
  DELETE FROM app.store_promo_codes WHERE company_id = c AND id = v_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM app_private.record_company_event(c, app.user_id(), 'store_promo_deleted', v_id);
  RETURN app_private.res('store_promo', v_id, 1);
END $$;

CREATE FUNCTION app_private.do_store_update_order_status(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'order')::uuid;
  v_st text := coalesce(p ->> 'status', '');
BEGIN
  PERFORM app_private.require_any('reservations.create');
  IF v_st NOT IN ('pending_review', 'confirmed', 'cancelled') THEN
    PERFORM app_private.invalid('status');
  END IF;
  UPDATE app.store_orders
  SET status = v_st,
      note = CASE WHEN p ? 'note' THEN nullif(btrim(p ->> 'note'), '') ELSE note END,
      version = version + 1,
      updated_at = now()
  WHERE company_id = c AND id = v_id AND status <> 'converted';
  IF NOT FOUND THEN RAISE EXCEPTION 'not found or already converted' USING ERRCODE = 'P0002'; END IF;
  PERFORM app_private.record_company_event(c, app.user_id(), 'store_order_status_updated', v_id);
  RETURN app_private.res('store_order', v_id, 1) || jsonb_build_object('status', v_st);
END $$;

CREATE FUNCTION app_private.do_store_convert_order(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_id uuid := (p ->> 'order')::uuid;
  o app.store_orders;
  s app.store_settings;
  v_branch uuid;
  v_wh uuid;
  v_lines jsonb;
  v_res jsonb;
  v_res_id uuid;
BEGIN
  SELECT * INTO o FROM app.store_orders WHERE company_id = c AND id = v_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF o.status = 'converted' AND o.reservation_id IS NOT NULL THEN
    RETURN app_private.res('store_order', o.id, o.version) || jsonb_build_object('reservation', o.reservation_id, 'already_converted', true);
  END IF;
  IF o.status = 'cancelled' THEN
    RAISE EXCEPTION 'order is cancelled' USING ERRCODE = 'QDSTA';
  END IF;

  SELECT * INTO s FROM app.store_settings WHERE company_id = c;
  v_branch := coalesce(nullif(p ->> 'branch', '')::uuid, s.default_branch_id);
  v_wh := coalesce(nullif(p ->> 'warehouse', '')::uuid, s.default_warehouse_id);
  IF v_branch IS NULL OR v_wh IS NULL THEN
    PERFORM app_private.invalid('warehouse');
  END IF;

  SELECT jsonb_agg(jsonb_build_object('variant', l.variant_id, 'qty', l.qty) ORDER BY l.line_no)
  INTO v_lines
  FROM app.store_order_lines l
  WHERE l.company_id = c AND l.order_id = o.id;

  IF v_lines IS NULL OR jsonb_array_length(v_lines) = 0 THEN
    PERFORM app_private.invalid('lines');
  END IF;

  v_res := app_private.do_orders_create(p_op, jsonb_strip_nulls(jsonb_build_object(
    'branch', v_branch,
    'warehouse', v_wh,
    'name', o.customer_name,
    'phone', o.customer_phone,
    'phone2', o.customer_phone2,
    'source', 'storefront',
    'fulfillment', o.fulfillment,
    'city', o.city_id,
    'area', o.area,
    'street', o.street,
    'landmark', o.landmark,
    'discount', o.discount_amount,
    'fee', o.delivery_fee,
    'fee_payer', 'customer',
    'note', concat_ws(' | ', 'طلب متجر #' || o.order_no, o.note),
    'lines', v_lines,
    'waitlist', true
  )), NULL);

  v_res_id := (v_res ->> 'id')::uuid;
  UPDATE app.store_orders
  SET status = 'converted', reservation_id = v_res_id, auto_reserve_note = NULL, version = version + 1, updated_at = now()
  WHERE company_id = c AND id = o.id;

  PERFORM app_private.record_company_event(c, app.user_id(), 'store_order_converted', o.id);
  RETURN app_private.res('store_order', o.id, o.version + 1) || jsonb_build_object('reservation', v_res_id);
END $$;

CREATE FUNCTION app_private.do_store_update_recovery(p_op uuid, p jsonb, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid := app.company_id();
  v_kind text := coalesce(p ->> 'kind', '');
  v_id uuid := (p ->> 'id')::uuid;
  v_st text := coalesce(p ->> 'status', '');
BEGIN
  PERFORM app_private.require_any('reservations.view');
  IF v_kind = 'cart' THEN
    IF v_st NOT IN ('open', 'contacted', 'recovered', 'dismissed') THEN PERFORM app_private.invalid('status'); END IF;
    UPDATE app.store_abandoned_carts SET status = v_st, updated_at = now() WHERE company_id = c AND id = v_id;
  ELSIF v_kind = 'waitlist' THEN
    IF v_st NOT IN ('waiting', 'notified', 'converted', 'dismissed') THEN PERFORM app_private.invalid('status'); END IF;
    UPDATE app.store_waitlist SET status = v_st, updated_at = now() WHERE company_id = c AND id = v_id;
  ELSE
    PERFORM app_private.invalid('kind');
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM app_private.record_company_event(c, app.user_id(), 'store_recovery_updated', v_id);
  RETURN app_private.res('store_recovery', v_id, 1) || jsonb_build_object('kind', v_kind, 'status', v_st);
END $$;

-- تسجيل الأوامر الإدارية للمتجر في app.command_types
ALTER TABLE app.command_types NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.command_types (type, version, scope, handler, permission, scope_source, risk, requires_reason, needs_version, locks_company, max_lines, payload_keys, audited, audit_kind, audit_key, audit_fields, operator_ok) VALUES
  ('store.save_settings', 1, 'company', 'do_store_save_settings', 'company.manage', 'company', 'normal', false, false, false, 1,
   '{slug,enabled,store_name,tagline,whatsapp_phone,instagram_url,facebook_url,tiktok_url,currency_label,branch,warehouse,order_mode,free_shipping_threshold,meta_pixel_id,theme_config}', true, NULL, NULL, '{}', false),
  ('store.set_product', 1, 'company', 'do_store_set_product', 'catalog.manage', 'company', 'normal', false, false, false, 1,
   '{product,visible,featured,sort_order,badge,compare_at_price,description}', true, NULL, NULL, '{}', false),
  ('store.set_shipping_rate', 1, 'company', 'do_store_set_shipping_rate', 'company.manage', 'company', 'normal', false, false, false, 1,
   '{city,fee,eta,active}', true, NULL, NULL, '{}', false),
  ('store.upsert_promo', 1, 'company', 'do_store_upsert_promo', 'company.manage', 'company', 'normal', false, false, false, 1,
   '{id,code,discount_type,discount_value,min_order,max_uses,expires_at,active}', true, NULL, NULL, '{}', false),
  ('store.delete_promo', 1, 'company', 'do_store_delete_promo', 'company.manage', 'company', 'normal', false, false, false, 1,
   '{promo}', true, NULL, NULL, '{}', false),
  ('store.update_order_status', 1, 'company', 'do_store_update_order_status', 'reservations.create', 'company', 'normal', false, false, false, 1,
   '{order,status,note}', true, NULL, NULL, '{}', false),
  ('store.convert_order', 1, 'company', 'do_store_convert_order', 'reservations.create', 'company', 'normal', false, false, false, 1,
   '{order,branch,warehouse}', true, NULL, NULL, '{}', false),
  ('store.update_recovery', 1, 'company', 'do_store_update_recovery', 'reservations.view', 'company', 'normal', false, false, false, 1,
   '{kind,id,status}', true, NULL, NULL, '{}', false);
ALTER TABLE app.command_types FORCE ROW LEVEL SECURITY;

-- ====================================================================================================
-- 6. دوال الواجهة العامة للزبائن (Zero Cost-Price Leak + Tenant-Isolated via sign_context)
-- ====================================================================================================

-- 6.1 حزمة المتجر العام الكاملة (إعدادات، ثيم، تصنيفات، علامات، مدن شحن، أصناف منشورة + تنويعات + متاح)
CREATE FUNCTION app.get_public_storefront_bundle(p_slug text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  s app.store_settings;
  v_wh uuid;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  SELECT * INTO s FROM app.store_settings WHERE company_id = c AND is_enabled = true;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'store not found' USING ERRCODE = 'P0002';
  END IF;
  v_wh := s.default_warehouse_id;

  RETURN jsonb_build_object(
    'store', jsonb_build_object(
      'slug', s.slug,
      'name', coalesce(s.store_name, 'متجر قيد'),
      'tagline', coalesce(s.tagline, ''),
      'whatsapp_phone', coalesce(s.whatsapp_phone, ''),
      'instagram_url', coalesce(s.instagram_url, ''),
      'facebook_url', coalesce(s.facebook_url, ''),
      'tiktok_url', coalesce(s.tiktok_url, ''),
      'currency_label', s.currency_label,
      'free_shipping_threshold', s.free_shipping_threshold,
      'meta_pixel_id', s.meta_pixel_id,
      'order_mode', s.order_mode,
      'theme', coalesce(s.theme_config, '{}'::jsonb)
    ),
    'categories', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', cat.id, 'name', cat.name, 'parent_id', cat.parent_id) ORDER BY cat.depth, cat.name)
      FROM app.categories cat
      WHERE cat.company_id = c AND cat.status = 'active'
        AND EXISTS (
          SELECT 1 FROM app.products p
          JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
          WHERE p.company_id = c AND p.category_id = cat.id AND p.status = 'active' AND sp.show_in_storefront = true
        )
    ), '[]'::jsonb),
    'brands', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', br.id, 'name', br.name) ORDER BY br.name)
      FROM app.brands br
      WHERE br.company_id = c
        AND EXISTS (
          SELECT 1 FROM app.products p
          JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
          WHERE p.company_id = c AND p.brand_id = br.id AND p.status = 'active' AND sp.show_in_storefront = true
        )
    ), '[]'::jsonb),
    'shipping_cities', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'city_id', ci.id, 'name', ci.name, 'region', ci.region, 'fee', sr.fee, 'eta', coalesce(sr.eta_text, '')
      ) ORDER BY ci.id)
      FROM app.store_shipping_rates sr
      JOIN app.cities ci ON ci.id = sr.city_id
      WHERE sr.company_id = c AND sr.is_active = true
    ), '[]'::jsonb),
    'products', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', p.id,
        'code', p.code,
        'name', p.name,
        'category_id', p.category_id,
        'category_name', cat.name,
        'brand_id', p.brand_id,
        'brand_name', br.name,
        'price', coalesce(p.price, 0),
        'compare_at_price', sp.compare_at_price,
        'badge', sp.badge,
        'is_featured', sp.is_featured,
        'description', coalesce(sp.store_description, ''),
        'image_url', CASE
          WHEN p.image_url IS NOT NULL THEN '/api/v2/public/store/' || s.slug || '/media/' || substring(p.image_url FROM '[^/]+$')
          ELSE NULL
        END,
        'variants', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', v.id,
            'sku', v.sku,
            'label', coalesce(v.label, p.base_unit),
            'price', coalesce(v.price, p.price, 0),
            'available_qty', app_private.store_available_qty(c, v.id, v_wh),
            'attributes', coalesce((
              SELECT jsonb_agg(jsonb_build_object('name', ad.name, 'value', av.value) ORDER BY ad.name)
              FROM app.variant_values vv
              JOIN app.attribute_values av ON av.company_id = vv.company_id AND av.id = vv.value_id
              JOIN app.attribute_definitions ad ON ad.company_id = av.company_id AND ad.id = av.definition_id
              WHERE vv.company_id = c AND vv.variant_id = v.id
            ), '[]'::jsonb)
          ) ORDER BY v.id)
          FROM app.product_variants v
          WHERE v.company_id = c AND v.product_id = p.id AND v.status = 'active'
        ), '[]'::jsonb)
      ) ORDER BY sp.is_featured DESC, sp.sort_order, p.name)
      FROM app.store_product_settings sp
      JOIN app.products p ON p.company_id = sp.company_id AND p.id = sp.product_id
      LEFT JOIN app.categories cat ON cat.company_id = p.company_id AND cat.id = p.category_id
      LEFT JOIN app.brands br ON br.company_id = p.company_id AND br.id = p.brand_id
      WHERE sp.company_id = c AND sp.show_in_storefront = true AND p.status = 'active' AND p.kind <> 'service'
    ), '[]'::jsonb)
  );
END $$;
GRANT EXECUTE ON FUNCTION app.get_public_storefront_bundle(text) TO qayd_app;

-- 6.2 التحقق من صلاحية صورة منتج منشور في المتجر العام (يمنع تسريب صور الأصناف المخفية أو الشركات الأخرى)
CREATE FUNCTION app.resolve_public_store_media(p_slug text, p_file text) RETURNS TABLE (company_id uuid, file_name text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  v_expected text;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  IF p_file IS NULL OR p_file !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{16}\.webp$' THEN
    RETURN;
  END IF;
  v_expected := '/api/v2/media/products/' || c::text || '/' || p_file;
  IF EXISTS (
    SELECT 1 FROM app.products p
    JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
    WHERE p.company_id = c AND p.image_url = v_expected AND p.status = 'active' AND sp.show_in_storefront = true
  ) THEN
    RETURN QUERY SELECT c, p_file;
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION app.resolve_public_store_media(text, text) TO qayd_app;

-- 6.3 التحقق من كود الخصم في المتجر العام
CREATE FUNCTION app.validate_public_promo(p_slug text, p_code text, p_subtotal numeric) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  pr app.store_promo_codes;
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_sub numeric := greatest(0::numeric, coalesce(p_subtotal, 0));
  v_disc numeric := 0;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  SELECT * INTO pr FROM app.store_promo_codes x
  WHERE x.company_id = c AND x.code = v_code AND x.is_active = true;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'كود الخصم غير موجود أو غير مفعّل');
  END IF;
  IF pr.expires_at IS NOT NULL AND pr.expires_at <= now() THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'انتهت صلاحية كود الخصم');
  END IF;
  IF pr.max_uses IS NOT NULL AND pr.used_count >= pr.max_uses THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'وصل كود الخصم للحد الأقصى للاستخدام');
  END IF;
  IF v_sub < pr.min_order_amount THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'الحد الأدنى للطلب لهذا الكود هو ' || pr.min_order_amount::text);
  END IF;

  IF pr.discount_type = 'percent' THEN
    v_disc := round(v_sub * (pr.discount_value / 100.0), 3);
  ELSIF pr.discount_type = 'fixed' THEN
    v_disc := least(v_sub, pr.discount_value);
  END IF;

  RETURN jsonb_build_object(
    'valid', true,
    'code', pr.code,
    'discount_type', pr.discount_type,
    'discount_value', pr.discount_value,
    'discount_amount', v_disc,
    'free_shipping', (pr.discount_type = 'free_shipping')
  );
END $$;
GRANT EXECUTE ON FUNCTION app.validate_public_promo(text, text, numeric) TO qayd_app;

-- 6.4 إنشاء طلب متجر عام (حساب الأسعار 100% من القاعدة + دعم وضع المراجعة أو الحجز المباشر التلقائي)
CREATE FUNCTION app.create_public_store_order(p_slug text, p_payload jsonb, p_ip_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  s app.store_settings;
  v_name text := btrim(coalesce(p_payload ->> 'customer_name', ''));
  v_phone text := app_private.norm_phone(coalesce(p_payload ->> 'customer_phone', ''));
  v_phone2 text := CASE WHEN nullif(btrim(coalesce(p_payload ->> 'customer_phone2', '')), '') IS NOT NULL THEN app_private.norm_phone(p_payload ->> 'customer_phone2') END;
  v_fulfill text := coalesce(nullif(btrim(p_payload ->> 'fulfillment'), ''), 'courier');
  v_city smallint := CASE WHEN p_payload ? 'city_id' AND nullif(p_payload ->> 'city_id', '') IS NOT NULL THEN (p_payload ->> 'city_id')::smallint END;
  v_items jsonb := p_payload -> 'items';
  v_item jsonb;
  v_line_no smallint := 0;
  v_order_id uuid := app_private.new_id();
  v_order_no text;
  v_subtotal numeric := 0;
  v_discount numeric := 0;
  v_fee numeric := 0;
  v_free_ship boolean := false;
  v_promo_code text := upper(btrim(coalesce(p_payload ->> 'promo_code', '')));
  v_promo app.store_promo_codes;
  v_total numeric;
  v_var record;
  v_qty numeric;
  v_unit_price numeric;
  v_line_total numeric;
  v_res_id uuid;
  v_auto_note text;
  v_status text := 'pending_review';
  v_res_lines jsonb := '[]'::jsonb;
  v_res jsonb;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  SELECT * INTO s FROM app.store_settings WHERE company_id = c AND is_enabled = true;
  IF NOT FOUND THEN RAISE EXCEPTION 'store not found' USING ERRCODE = 'P0002'; END IF;

  -- حماية Rate Limit (10 طلبات كل 10 دقائق لنفس IP/هاتف)
  IF NOT app_private.store_rate_hit(c, 'order:' || coalesce(nullif(p_ip_hash, ''), 'anon') || ':' || coalesce(v_phone, 'x'), 10, 600) THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'QDRAT', DETAIL = 'RATE_LIMIT';
  END IF;

  IF char_length(v_name) < 2 OR char_length(v_name) > 120 THEN PERFORM app_private.invalid('customer_name'); END IF;
  IF v_phone IS NULL THEN PERFORM app_private.invalid('customer_phone'); END IF;
  IF v_fulfill NOT IN ('courier', 'pickup') THEN PERFORM app_private.invalid('fulfillment'); END IF;
  IF v_fulfill = 'courier' AND v_city IS NULL THEN PERFORM app_private.invalid('city_id'); END IF;
  IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' OR jsonb_array_length(v_items) = 0 OR jsonb_array_length(v_items) > 50 THEN
    PERFORM app_private.invalid('items');
  END IF;

  -- سعر الشحن للمدينة
  IF v_fulfill = 'courier' THEN
    SELECT sr.fee INTO v_fee FROM app.store_shipping_rates sr WHERE sr.company_id = c AND sr.city_id = v_city AND sr.is_active = true;
    IF NOT FOUND THEN
      IF NOT EXISTS (SELECT 1 FROM app.cities ci WHERE ci.id = v_city) THEN PERFORM app_private.invalid('city_id'); END IF;
      v_fee := 0;
    END IF;
  END IF;

  v_order_no := 'ST-' || to_char(now(), 'YYMMDD') || '-' || upper(right(replace(v_order_id::text, '-', ''), 6));

  INSERT INTO app.store_orders (
    company_id, id, order_no, status, customer_name, customer_phone, customer_phone2,
    fulfillment, city_id, area, street, landmark, note, promo_code,
    subtotal, discount_amount, delivery_fee, total, source_ip_hash
  ) VALUES (
    c, v_order_id, v_order_no, 'pending_review', v_name, v_phone, v_phone2,
    v_fulfill, v_city,
    nullif(btrim(p_payload ->> 'area'), ''),
    nullif(btrim(p_payload ->> 'street'), ''),
    nullif(btrim(p_payload ->> 'landmark'), ''),
    nullif(btrim(p_payload ->> 'note'), ''),
    NULL, 0, 0, 0, 0, left(nullif(p_ip_hash, ''), 64)
  );

  -- التحقق من كل سطر وحساب السعر الحقيقي من قاعدة البيانات (تجاهل أي سعر مرسل من العميل)
  FOR v_item IN SELECT jsonb_array_elements(v_items) LOOP
    v_line_no := v_line_no + 1;
    v_qty := round(coalesce((v_item ->> 'qty')::numeric, 0), 3);
    IF v_qty <= 0 OR v_qty > 999 THEN PERFORM app_private.invalid('qty'); END IF;

    SELECT p.id AS product_id, p.name AS product_name, v.id AS variant_id,
           coalesce(v.label, p.base_unit) AS variant_label,
           coalesce(v.price, p.price, 0) AS unit_price
    INTO v_var
    FROM app.product_variants v
    JOIN app.products p ON p.company_id = v.company_id AND p.id = v.product_id
    JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
    WHERE v.company_id = c AND v.id = (v_item ->> 'variant_id')::uuid
      AND v.status = 'active' AND p.status = 'active' AND sp.show_in_storefront = true;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'product unavailable' USING ERRCODE = 'P0002', DETAIL = 'VARIANT_UNAVAILABLE';
    END IF;

    v_unit_price := v_var.unit_price;
    v_line_total := round(v_qty * v_unit_price, 3);
    v_subtotal := v_subtotal + v_line_total;

    INSERT INTO app.store_order_lines (
      company_id, order_id, line_no, product_id, variant_id, product_name, variant_label, qty, unit_price, line_total
    ) VALUES (
      c, v_order_id, v_line_no, v_var.product_id, v_var.variant_id, v_var.product_name, v_var.variant_label, v_qty, v_unit_price, v_line_total
    );

    v_res_lines := v_res_lines || jsonb_build_object('variant', v_var.variant_id, 'qty', v_qty);
  END LOOP;

  -- الشحن المجاني عند تجاوز الحد
  IF s.free_shipping_threshold IS NOT NULL AND v_subtotal >= s.free_shipping_threshold THEN
    v_free_ship := true;
  END IF;

  -- تطبيق كود الخصم (مع قفل الصف لمنع تجاوز max_uses بالتزامن)
  IF v_promo_code <> '' THEN
    SELECT * INTO v_promo FROM app.store_promo_codes x
    WHERE x.company_id = c AND x.code = v_promo_code AND x.is_active = true
    FOR UPDATE;
    IF FOUND AND (v_promo.expires_at IS NULL OR v_promo.expires_at > now())
       AND (v_promo.max_uses IS NULL OR v_promo.used_count < v_promo.max_uses)
       AND v_subtotal >= v_promo.min_order_amount THEN
      IF v_promo.discount_type = 'percent' THEN
        v_discount := round(v_subtotal * (v_promo.discount_value / 100.0), 3);
      ELSIF v_promo.discount_type = 'fixed' THEN
        v_discount := least(v_subtotal, v_promo.discount_value);
      ELSIF v_promo.discount_type = 'free_shipping' THEN
        v_free_ship := true;
      END IF;
      UPDATE app.store_promo_codes SET used_count = used_count + 1, updated_at = now()
      WHERE company_id = c AND id = v_promo.id;
    ELSE
      v_promo_code := '';
    END IF;
  END IF;

  IF v_free_ship THEN v_fee := 0; END IF;
  v_total := greatest(0::numeric, v_subtotal - v_discount + v_fee);

  UPDATE app.store_orders
  SET promo_code = nullif(v_promo_code, ''), subtotal = v_subtotal, discount_amount = v_discount, delivery_fee = v_fee, total = v_total
  WHERE company_id = c AND id = v_order_id;

  -- إغلاق السلة المتروكة إن وُجدت للجلسة نفسها
  IF nullif(btrim(coalesce(p_payload ->> 'session_key', '')), '') IS NOT NULL THEN
    UPDATE app.store_abandoned_carts SET status = 'recovered', updated_at = now()
    WHERE company_id = c AND session_key = btrim(p_payload ->> 'session_key') AND status IN ('open', 'contacted');
  END IF;

  -- وضع الحجز المباشر التلقائي (auto_reserve): يحجز المخزون مباشرة في قيد، وإذا تعذّر يبقي الطلب قيد المراجعة دون فقدانه
  IF s.order_mode = 'auto_reserve' AND s.default_branch_id IS NOT NULL AND s.default_warehouse_id IS NOT NULL AND s.auto_reserve_actor_id IS NOT NULL THEN
    BEGIN
      PERFORM app_private.sign_storefront_context(c, s.auto_reserve_actor_id);
      v_res := app_private.do_orders_create(app_private.new_id(), jsonb_strip_nulls(jsonb_build_object(
        'branch', s.default_branch_id,
        'warehouse', s.default_warehouse_id,
        'name', v_name,
        'phone', v_phone,
        'phone2', v_phone2,
        'source', 'storefront',
        'fulfillment', v_fulfill,
        'city', v_city,
        'area', nullif(btrim(p_payload ->> 'area'), ''),
        'street', nullif(btrim(p_payload ->> 'street'), ''),
        'landmark', nullif(btrim(p_payload ->> 'landmark'), ''),
        'discount', v_discount,
        'fee', v_fee,
        'fee_payer', 'customer',
        'note', concat_ws(' | ', 'طلب متجر مباشر #' || v_order_no, nullif(btrim(p_payload ->> 'note'), '')),
        'lines', v_res_lines,
        'waitlist', true
      )), NULL);
      v_res_id := (v_res ->> 'id')::uuid;
      v_status := 'converted';
      UPDATE app.store_orders SET status = v_status, reservation_id = v_res_id, updated_at = now()
      WHERE company_id = c AND id = v_order_id;
    EXCEPTION WHEN OTHERS THEN
      v_auto_note := left('تعذر الحجز التلقائي وتم حفظ الطلب للمراجعة: ' || SQLERRM, 240);
      UPDATE app.store_orders SET auto_reserve_note = v_auto_note, updated_at = now()
      WHERE company_id = c AND id = v_order_id;
    END;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_order_id,
    'order_no', v_order_no,
    'status', v_status,
    'subtotal', v_subtotal,
    'discount_amount', v_discount,
    'delivery_fee', v_fee,
    'total', v_total,
    'reserved_directly', (v_res_id IS NOT NULL)
  );
END $$;
GRANT EXECUTE ON FUNCTION app.create_public_store_order(text, jsonb, text) TO qayd_app;

-- 6.5 تتبع الطلب العام (برقم الطلب + الهاتف للخصوصية)
CREATE FUNCTION app.track_public_store_order(p_slug text, p_order_no text, p_phone text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  v_no text := upper(btrim(coalesce(p_order_no, '')));
  v_phone text := app_private.norm_phone(coalesce(p_phone, ''));
  o record;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  IF v_no = '' OR v_phone IS NULL THEN
    RETURN jsonb_build_object('found', false);
  END IF;
  SELECT o1.*, ci.name AS city_name, r.hold_status AS reservation_status, r.stage AS reservation_stage
  INTO o
  FROM app.store_orders o1
  LEFT JOIN app.cities ci ON ci.id = o1.city_id
  LEFT JOIN app.reservations r ON r.company_id = o1.company_id AND r.id = o1.reservation_id
  WHERE o1.company_id = c AND o1.order_no = v_no AND o1.customer_phone = v_phone;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  RETURN jsonb_build_object(
    'found', true,
    'order_no', o.order_no,
    'status', o.status,
    'reservation_status', o.reservation_status,
    'reservation_stage', o.reservation_stage,
    'customer_name', o.customer_name,
    'city_name', o.city_name,
    'fulfillment', o.fulfillment,
    'subtotal', o.subtotal,
    'discount_amount', o.discount_amount,
    'delivery_fee', o.delivery_fee,
    'total', o.total,
    'created_at', o.created_at,
    'lines', coalesce((
      SELECT jsonb_agg(jsonb_build_object('product_name', l.product_name, 'variant_label', l.variant_label, 'qty', l.qty, 'unit_price', l.unit_price, 'line_total', l.line_total) ORDER BY l.line_no)
      FROM app.store_order_lines l WHERE l.company_id = c AND l.order_id = o.id
    ), '[]'::jsonb)
  );
END $$;
GRANT EXECUTE ON FUNCTION app.track_public_store_order(text, text, text) TO qayd_app;

-- 6.6 التقاط السلة المتروكة وقائمة الانتظار من المتجر العام
CREATE FUNCTION app.capture_public_abandoned_cart(p_slug text, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  v_key text := btrim(coalesce(p_payload ->> 'session_key', ''));
  v_phone text := CASE WHEN nullif(btrim(coalesce(p_payload ->> 'customer_phone', '')), '') IS NOT NULL THEN app_private.norm_phone(p_payload ->> 'customer_phone') END;
  v_city smallint := CASE WHEN p_payload ? 'city_id' AND nullif(p_payload ->> 'city_id', '') IS NOT NULL THEN (p_payload ->> 'city_id')::smallint END;
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  IF char_length(v_key) < 4 OR char_length(v_key) > 80 THEN PERFORM app_private.invalid('session_key'); END IF;
  INSERT INTO app.store_abandoned_carts (company_id, id, session_key, customer_name, customer_phone, city_id, items, subtotal, status, updated_at)
  VALUES (
    c, app_private.new_id(), v_key,
    nullif(btrim(p_payload ->> 'customer_name'), ''),
    v_phone, v_city,
    coalesce(p_payload -> 'items', '[]'::jsonb),
    greatest(0::numeric, coalesce((p_payload ->> 'subtotal')::numeric, 0)),
    'open', now()
  )
  ON CONFLICT (company_id, session_key) DO UPDATE SET
    customer_name = coalesce(EXCLUDED.customer_name, app.store_abandoned_carts.customer_name),
    customer_phone = coalesce(EXCLUDED.customer_phone, app.store_abandoned_carts.customer_phone),
    city_id = coalesce(EXCLUDED.city_id, app.store_abandoned_carts.city_id),
    items = EXCLUDED.items,
    subtotal = EXCLUDED.subtotal,
    updated_at = now()
  WHERE app.store_abandoned_carts.status IN ('open', 'contacted');
  RETURN jsonb_build_object('ok', true);
END $$;
GRANT EXECUTE ON FUNCTION app.capture_public_abandoned_cart(text, jsonb) TO qayd_app;

CREATE FUNCTION app.join_public_waitlist(p_slug text, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
DECLARE
  c uuid;
  v_prod uuid := (p_payload ->> 'product_id')::uuid;
  v_var uuid := nullif(p_payload ->> 'variant_id', '')::uuid;
  v_phone text := app_private.norm_phone(coalesce(p_payload ->> 'customer_phone', ''));
BEGIN
  c := app_private.store_resolve_slug(p_slug);
  IF v_phone IS NULL THEN PERFORM app_private.invalid('customer_phone'); END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app.products p
    JOIN app.store_product_settings sp ON sp.company_id = p.company_id AND sp.product_id = p.id
    WHERE p.company_id = c AND p.id = v_prod AND p.status = 'active' AND sp.show_in_storefront = true
  ) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO app.store_waitlist (company_id, id, product_id, variant_id, customer_name, customer_phone, status)
  VALUES (c, app_private.new_id(), v_prod, v_var, nullif(btrim(p_payload ->> 'customer_name'), ''), v_phone, 'waiting');
  RETURN jsonb_build_object('ok', true);
END $$;
GRANT EXECUTE ON FUNCTION app.join_public_waitlist(text, jsonb) TO qayd_app;
