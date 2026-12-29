# دليل نشر قيد V2 مجاناً بدون بطاقة دفع (Cloudflare Pages + Supabase + GitHub Actions)

هذا الدليل يشغّل **قيد V2** بالكامل بتكلفة **0$ وبدون بطاقة ائتمان**، مع الحفاظ على عزل الشركات (RLS) وتشفير كلمات المرور (Argon2id المتوافق مع Node 24) وتوفير **النسخ الاحتياطي التلقائي اليومي المشفّر + النسخ اليدوي لصاحب الشركة**.

---

## الخطوة 1: تهيئة قاعدة البيانات في Supabase

1. أنشئ مشروعاً مجانياً جديداً على [Supabase](https://supabase.com).
2. افتح **SQL Editor** وشغّل محتوى الملف:
   `database/v2/bootstrap/supabase_bootstrap.sql`
3. اضبط كلمات مرور قوية (خارج Git) للأدوار الأربعة في **SQL Editor**:
   ```sql
   ALTER ROLE qayd_migrator PASSWORD 'ضع_كلمة_مرور_قوية_1';
   ALTER ROLE qayd_app      PASSWORD 'ضع_كلمة_مرور_قوية_2';
   ALTER ROLE qayd_worker   PASSWORD 'ضع_كلمة_مرور_قوية_3';
   ALTER ROLE qayd_backup   PASSWORD 'ضع_كلمة_مرور_قوية_4';
   ```
4. من **Connect → Session Pooler (Port 5432)** انسخ عنوان الـ Host (مثل `aws-0-eu-central-1.pooler.supabase.com`) ومعرّف مشروعك `<project_ref>`، ثم شغّل الترحيلات الـ 142 من جهازك أو Codespaces:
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
   ```bash
   npx supabase secrets set \
     QAYD_ORIGIN="https://your-qayd.pages.dev" \
     TRUSTED_PROXY_COUNT="1" \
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
4. انشر الدالة (مع `--no-verify-jwt` لأن قيد يدير جلساته الخاصة عبر `__Host-qayd` و`X-Qayd-Proxy-Secret`):
   ```bash
   npx supabase functions deploy qayd-api --no-verify-jwt
   ```

---

## الخطوة 3: نشر الواجهة + البروكسي على Cloudflare Pages (مجاني بدون بطاقة)

1. افتح لوحة Cloudflare → **Workers & Pages → Create → Pages → Connect to Git**.
2. اختر مستودع `qayd`:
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
* `SUPABASE_BACKUP_DB_URL` = رابط اتصال `postgres` (أو `qayd_backup`) من Session Pooler Port 5432
* `QAYD_BACKUP_PASSPHRASE` = كلمة مرور تشفير النسخة الاحتياطية (احتفظ بها في مكان آمن!)

### كيف تفك تشفير النسخة الاحتياطية اليومية عند الاستعادة؟
```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in qayd-backup-YYYY-MM-DD_HHMM.dump.enc \
  -out qayd-backup.dump \
  -pass pass:"كلمة_مرور_التشفير"

pg_restore --no-owner -d "رابط_القاعدة_الجديدة" qayd-backup.dump
```

### النسخة الاحتياطية اليدوية لصاحب الشركة على جهازه
من داخل قيد → **الإدارة ← الشركة (`#/admin/company`)** سيظهر لصاحب الشركة (أو من يملك صلاحية `company.export`) زر **«تنزيل نسخة احتياطية (JSON)»** ينزّل نسخة كاملة ومستقلة لبيانات شركته فقط على جهازه فوراً.
