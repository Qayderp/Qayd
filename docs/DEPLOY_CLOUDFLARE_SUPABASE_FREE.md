# دليل نشر قيد V2 مجاناً بدون بطاقة دفع (Cloudflare Pages + Supabase + GitHub Actions)

هذا الدليل يشغّل **قيد V2** بالكامل بتكلفة **0$ وبدون بطاقة ائتمان**، مع الحفاظ على عزل الشركات (RLS) وتشفير كلمات المرور (Argon2id المتوافق 100% مع Node 24) وتوفير **النسخ الاحتياطي التلقائي اليومي المشفّر + النسخ اليدوي لصاحب الشركة**.

---

## الخطوة 1: تهيئة قاعدة البيانات في Supabase

1. أنشئ مشروعاً مجانياً جديداً على [Supabase](https://supabase.com).
2. افتح **SQL Editor** وشغّل محتوى الملف:
   `database/v2/bootstrap/supabase_bootstrap.sql`
   *(متوافق بالكامل مع دور `postgres` المقيّد بدون `SUPERUSER`، ويمنح دور `postgres` عضوية `qayd_owner` ليتمكن من أخذ نسخ `pg_dump` كاملة).*
3. اضبط كلمات مرور قوية (خارج Git) للأدوار الأربعة في **SQL Editor**:
   ```sql
   ALTER ROLE qayd_migrator PASSWORD 'ضع_كلمة_مرور_قوية_1';
   ALTER ROLE qayd_app      PASSWORD 'ضع_كلمة_مرور_قوية_2';
   ALTER ROLE qayd_worker   PASSWORD 'ضع_كلمة_مرور_قوية_3';
   ALTER ROLE qayd_backup   PASSWORD 'ضع_كلمة_مرور_قوية_4';
   ```
4. من **Connect → Session Pooler (Port 5432)** انسخ عنوان الـ Host (مثل `aws-0-eu-central-1.pooler.supabase.com`) ومعرّف مشروعك `<project_ref>`، ثم شغّل الترحيلات الـ 143 من جهازك أو Codespaces:
   ```bash
   export SUPABASE_MIGRATOR_URL="postgresql://qayd_migrator.<project_ref>:كلمة_مرور_1@<pooler_host>:5432/postgres"
   node database/v2/migrate-supabase.mjs up
   node database/v2/migrate-supabase.mjs ensure-key
   ```
5. **إغلاق Data API (أمان إلزامي):**
   من لوحة Supabase → **Settings → Data API**: تأكد أن `Exposed schemas` يحتوي `public` فقط (لا تضف `app` أو `app_private` أبداً).
6. **تخزين الصور الخاص (1 GB مجاني بدون بطاقة):**
   من لوحة Supabase → **Storage → New Bucket**:
   * الاسم: `qayd-media`
   * اجعله **Private (غير عام)** — الخادم هو فقط من يتحقق من الجلسة ويعرض الصور.

---

## الخطوة 2: توليد الأسرار ونشر الخادم على Supabase Edge Functions

1. ولّد الأسرار العشوائية (في الطرفية):
   ```bash
   node -e "for (const k of ['QAYD_HMAC_KEY','QAYD_PEPPER_1','QAYD_MFA_KEY_1','QAYD_PROXY_SECRET','QAYD_CRON_SECRET','QAYD_BACKUP_PASSPHRASE']) console.log(k + '=' + require('crypto').randomBytes(32).toString('base64'))"
   ```
2. سجّل الدخول لـ Supabase CLI واربط مشروعك:
   ```bash
   npx supabase login
   npx supabase link --project-ref <project_ref>
   ```
3. ارفع الأسرار إلى Supabase (لا تضعها في Git أبداً):
   > **ملاحظة أمنية حول IP:** نضبط `TRUSTED_PROXY_COUNT="0"` لأن `fetch-adapter.js` يقرأ عنوان المستخدم الحقيقي مباشرةً من `CF-Connecting-IP` القادم من بروكسي Cloudflare Pages المحمي بـ `X-Qayd-Proxy-Secret`، وذلك يتفادى تلوّث `X-Forwarded-For` بـ IP بوابة Supabase.
   ```bash
   npx supabase secrets set \
     QAYD_ORIGIN="https://your-qayd.pages.dev" \
     TRUSTED_PROXY_COUNT="0" \
     QAYD_HMAC_KEY="..." \
     QAYD_PEPPER_1="..." \
     QAYD_MFA_KEY_1="..." \
     QAYD_PROXY_SECRET="..." \
     QAYD_CRON_SECRET="..." \
     QAYD_MEDIA_BUCKET="qayd-media" \
     SUPABASE_DB_APP_URL="postgresql://qayd_app.<project_ref>:كلمة_مرور_2@<pooler_host>:5432/postgres" \
     SUPABASE_DB_WORKER_URL="postgresql://qayd_worker.<project_ref>:كلمة_مرور_3@<pooler_host>:5432/postgres"
   ```
   *(ملاحظة: `SUPABASE_URL` و`SUPABASE_SERVICE_ROLE_KEY` متوفرتان تلقائياً داخل Supabase Edge Functions).*
4. زامِن ملفات `server/v2` داخل `supabase/functions/_shared/` ثم انشر الدالة (مع `--no-verify-jwt` لأن قيد يدير جلساته الخاصة عبر `__Host-qayd` و`X-Qayd-Proxy-Secret`):
   ```bash
   node scripts/sync-edge-function.mjs
   npx supabase functions deploy qayd-api --no-verify-jwt
   node scripts/sync-edge-function.mjs --clean
   ```

---

## الخطوة 3: نشر الواجهة + البروكسي على Cloudflare Pages (مجاني بدون بطاقة)

1. افتح لوحة Cloudflare → **Workers & Pages → Create → Pages → Connect to Git**.
2. اختر مستودع `qayd`:
   * **Root directory:** اتركه على الجذر `/` *(ليكتشف Cloudflare تلقائياً بروكسي `functions/api/[[path]].js` في جذر المستودع)*.
   * **Build command:** اتركه فارغاً.
   * **Build output directory:** `frontend/app`
3. من **Settings → Environment Variables (Production)** أضف:
   * `QAYD_API_ORIGIN` = `https://<project_ref>.supabase.co/functions/v1/qayd-api`
   * `QAYD_PROXY_SECRET` = نفس السر الذي وضعته في Supabase Secrets (احفظه كـ **Encrypt / Secret**).
4. أعد النشر (Retry Deployment) وافتح رابط `https://your-qayd.pages.dev`.
5. جرّب فتح `https://your-qayd.pages.dev/api/v2/health` — يجب أن يعيد `{"ok":true,"db":"up",...}`.

---

## الخطوة 4: تفعيل النسخ الاحتياطي التلقائي اليومي ومنع سكون Supabase

من مستودعك في GitHub → **Settings → Secrets and variables → Actions → New repository secret**، أضف:
* `QAYD_PUBLIC_URL` = `https://your-qayd.pages.dev`
* `QAYD_EDGE_URL` = `https://<project_ref>.supabase.co/functions/v1/qayd-api`
* `QAYD_CRON_SECRET` = نفس السر المضبوط في Supabase
* `SUPABASE_BACKUP_DB_URL` = رابط اتصال دور **`postgres`** من Session Pooler Port 5432 (`postgresql://postgres.<project_ref>:<postgres_pass>@<pooler_host>:5432/postgres`).
  > **مهم:** على Supabase Free لا تستخدم `qayd_backup` هنا لأن Supabase تمنع منح `BYPASSRLS` للأدوار المخصّصة، بينما يملك `postgres` صلاحية `BYPASSRLS` بالإضافة إلى عضوية `qayd_owner` التي منحها `supabase_bootstrap.sql`.
* `QAYD_BACKUP_PASSPHRASE` = كلمة مرور تشفير النسخة الاحتياطية (احتفظ بها في مكان آمن!)

---

## الخطوة 5: فك التشفير والنقل العكسي إلى سيرفر VPS عادي (PostgreSQL 16)

### 1) فك تشفير النسخة الاحتياطية اليومية:
```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in qayd-backup-YYYY-MM-DD_HHMM.dump.enc \
  -out qayd-backup.dump \
  -pass pass:"كلمة_مرور_التشفير"
```

### 2) الاستعادة الكاملة على قاعدة VPS نظيفة (الطريقة الموصى بها):
قبل تشغيل `pg_restore` على سيرفر VPS جديد، أنشئ الأدوار والامتدادات أولاً (بما فيها مخطط `extensions` لتوافق فهارس `pg_trgm` القادمة من Supabase)، ثم استعد النسخة **مع الحفاظ على ملكية `qayd_owner` لدوال `SECURITY DEFINER`**:
```bash
# 1. تهيئة الأدوار والقاعدة على VPS بصلاحية postgres الخارقة
psql -U postgres -f database/v2/bootstrap/01_roles.sql
createdb -U postgres qayd_v2
psql -U postgres -d qayd_v2 -c "CREATE SCHEMA IF NOT EXISTS extensions; GRANT USAGE ON SCHEMA extensions TO PUBLIC; CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA extensions; CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA extensions;"
psql -U postgres -d qayd_v2 -f database/v2/bootstrap/supabase_bootstrap.sql

# 2. استعادة المخططات والبيانات (بدون --no-owner للحفاظ على ملكية qayd_owner)
pg_restore -U postgres -d qayd_v2 qayd-backup.dump

# 3. تهيئة مفاتيح السياق (app_secret) وتنظيف الجلسات بعد الاستعادة
node database/v2/migrate.mjs post-restore
node database/v2/migrate.mjs ensure-key
```

### 3) إذا رغبت في النقل بطريقة `--data-only` إلى قاعدة VPS مُرحَّلة مسبقاً:
بسبب وجود قيود Foreign Keys دائرية وجداول مرجعية معبّأة في الترحيلات (`permissions`, `cities`, `posting_roles`, ...), يجب تفريغ جداول `app` أولاً وتعطيل التريغرات أثناء الاستيراد بصلاحية `postgres`:
```bash
# التصدير من Supabase
pg_dump "$SUPABASE_BACKUP_DB_URL" --schema=app --data-only --disable-triggers --file=qayd-data.sql

# الاستيراد على VPS بعد bootstrap + migrate
psql -U postgres -d qayd_v2 -v ON_ERROR_STOP=1 <<'SQL'
SET session_replication_role = 'replica';
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'app' LOOP
    EXECUTE format('TRUNCATE TABLE app.%I CASCADE', r.tablename);
  END LOOP;
END $$;
SQL
psql -U postgres -d qayd_v2 -v ON_ERROR_STOP=1 -c "SET session_replication_role = 'replica';" -f qayd-data.sql
```

### النسخة الاحتياطية اليدوية لصاحب الشركة على جهازه
من داخل قيد → **الإدارة ← الشركة (`#/admin/company`)** سيظهر لصاحب الشركة (أو من يملك صلاحية `company.export`) زر **«تنزيل نسخة احتياطية (JSON)»** ينزّل نسخة كاملة ومستقلة لبيانات شركته فقط على جهازه فوراً (مع استبعاد كامل لجداول الأسرار وجلسات ومفاتيح POS، وتضمين صلاحيات وسقوف الأدوار المخصصة).
