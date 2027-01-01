#!/usr/bin/env node
// أمر النشر الموحّد لقيد V2 (scripts/deploy-v2.mjs)
// يوحّد: قراءة .env.deploy.local (إن وُجد) + فحص أمان الواجهة + اختبارات الواجهة +
// مزامنة Edge Function + فحص Deno + ترحيل Supabase + نشر Edge Function (--use-api) +
// نسخ tokens.css مؤقتاً ونشر Cloudflare Pages مع تنظيف تلقائي مضمون.
//
// الاستخدام:
//   node scripts/deploy-v2.mjs --dry-run                   # فحص كامل بدون نشر فعلي
//   node scripts/deploy-v2.mjs                             # نشر كامل (يقرأ .env.deploy.local تلقائياً)
//   node scripts/deploy-v2.mjs --skip-migrate              # نشر Edge + Pages فقط
//   node scripts/deploy-v2.mjs --skip-migrate --skip-edge  # نشر Cloudflare Pages فقط
//   node scripts/deploy-v2.mjs --no-use-api                # تعطيل --use-api (لاستخدام Docker محلياً)
//   node scripts/deploy-v2.mjs --env-file=.env.custom      # تحديد ملف متغيرات نشر بديل
//   node scripts/deploy-v2.mjs --project-name=qayderp      # تحديد اسم مشروع Cloudflare Pages
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const IS_WIN = process.platform === 'win32';
const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  console.log(`
QAYD V2 Unified Deploy Script (scripts/deploy-v2.mjs)

Options:
  --dry-run                Run checks & temporary sync/copy without deploying
  --skip-migrate           Skip database/v2/migrate-supabase.mjs up
  --skip-edge              Skip Supabase Edge Function sync/check/deploy
  --skip-pages             Skip Cloudflare Pages deploy
  --no-bundle              Deploy raw frontend/app without esbuild bundling
  --skip-deno              Skip deno check step
  --strict-deno            Fail if deno CLI is not installed locally
  --no-use-api             Omit --use-api from supabase functions deploy (use local Docker)
  --env-file=<path>        Env file to load (default: .env.deploy.local if present)
  --project-name=<name>    Cloudflare Pages project name (default: qayderp)
  --function-name=<name>   Supabase Edge Function name (default: qayd-api)
`);
  process.exit(0);
}

const hasFlag = (f) => args.includes(f);
const getOpt = (prefix, fallback) => {
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() || fallback : fallback;
};

const DRY_RUN = hasFlag('--dry-run');
const SKIP_MIGRATE = hasFlag('--skip-migrate');
const SKIP_EDGE = hasFlag('--skip-edge');
const SKIP_PAGES = hasFlag('--skip-pages');
const NO_BUNDLE = hasFlag('--no-bundle');
const SKIP_DENO = hasFlag('--skip-deno');
const STRICT_DENO = hasFlag('--strict-deno');
const USE_API = !hasFlag('--no-use-api');
const ENV_FILE = getOpt('--env-file=', '.env.deploy.local');

async function loadEnvFile(relPath) {
  const fullPath = path.isAbsolute(relPath) ? relPath : path.join(ROOT, relPath);
  let raw;
  try {
    raw = await fs.readFile(fullPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return 0;
    throw err;
  }
  let loaded = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).replace(/^export\s+/, '').trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
      loaded += 1;
    }
  }
  if (!process.env.SUPABASE_MIGRATOR_URL && process.env.SUPABASE_PROJECT_REF && process.env.DB_PASS_MIGRATOR && process.env.POOLER_HOST) {
    process.env.SUPABASE_MIGRATOR_URL = `postgresql://qayd_migrator.${process.env.SUPABASE_PROJECT_REF}:${encodeURIComponent(process.env.DB_PASS_MIGRATOR)}@${process.env.POOLER_HOST}:5432/postgres`;
  }
  console.log(`Loaded ${loaded} env var(s) from ${relPath}`);
  return loaded;
}

function step(title) {
  console.log(`\n==> ${title}`);
}

function run(cmd, cmdArgs, { shell = false, allowFail = false } = {}) {
  const printable = [cmd, ...cmdArgs].join(' ');
  console.log(`$ ${printable}`);
  const res = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    shell,
    env: process.env,
  });
  if (res.error) {
    if (allowFail) return { ok: false, error: res.error };
    throw res.error;
  }
  if (res.status !== 0) {
    if (allowFail) return { ok: false, status: res.status };
    throw new Error(`Command failed (${res.status}): ${printable}`);
  }
  return { ok: true, status: 0 };
}

function hasBinary(bin) {
  const probe = spawnSync(bin, ['--version'], {
    cwd: ROOT,
    stdio: 'ignore',
    shell: IS_WIN,
  });
  return !probe.error && probe.status === 0;
}

async function main() {
  await loadEnvFile(ENV_FILE);

  const PAGES_PROJECT = getOpt('--project-name=', process.env.QAYD_PAGES_PROJECT || 'qayderp');
  const EDGE_FUNCTION = getOpt('--function-name=', process.env.QAYD_EDGE_FUNCTION || 'qayd-api');

  console.log(`QAYD V2 Deploy${DRY_RUN ? ' [DRY-RUN]' : ''} — Pages: ${PAGES_PROJECT}, Edge: ${EDGE_FUNCTION}, use-api: ${USE_API}`);

  // 1. فحص أمان الواجهة والاختبارات
  step('1/5 فحص أمان الواجهة واختبارات UI Safety');
  run(process.execPath, ['scripts/check-ui-safety.mjs']);
  run(process.execPath, ['--test', 'tests/ui-safety.test.mjs']);

  // 2. فحص صياغة وحدات الخادم الأساسية
  step('2/5 فحص صياغة ملفات الخادم الأساسية');
  for (const rel of [
    'server/v2/commands/registry.js',
    'server/v2/authz/registry.js',
    'server/v2/http/router.js',
  ]) {
    run(process.execPath, ['--check', rel]);
  }

  // 3. ترحيلات قاعدة البيانات (عند ضبط SUPABASE_MIGRATOR_URL)
  if (!SKIP_MIGRATE) {
    step('3/5 ترحيلات قاعدة البيانات (Supabase)');
    if (DRY_RUN) {
      console.log('[dry-run] تخطي تشغيل database/v2/migrate-supabase.mjs up');
    } else if (!String(process.env.SUPABASE_MIGRATOR_URL || '').trim()) {
      console.log(`تنبيه: المتغير SUPABASE_MIGRATOR_URL غير مضبوط (لا في الطرفية ولا في ${ENV_FILE}) — تم تخطي الترحيل التلقائي.`);
    } else {
      run(process.execPath, ['database/v2/migrate-supabase.mjs', 'up']);
    }
  } else {
    step('3/5 ترحيلات قاعدة البيانات — تم التخطي (--skip-migrate)');
  }

  // 4. مزامنة وفحص ونشر Supabase Edge Function مع تنظيف تلقائي
  if (!SKIP_EDGE) {
    step(`4/5 مزامنة وفحص ونشر Edge Function (${EDGE_FUNCTION})`);
    try {
      run(process.execPath, ['scripts/sync-edge-function.mjs']);
      if (!SKIP_DENO) {
        if (hasBinary('deno')) {
          run('deno', [
            'check',
            '--config',
            `supabase/functions/${EDGE_FUNCTION}/deno.json`,
            `supabase/functions/${EDGE_FUNCTION}/index.ts`,
          ], { shell: IS_WIN });
        } else if (STRICT_DENO) {
          throw new Error('deno CLI غير مثبت محلياً (مطلوب مع --strict-deno)');
        } else {
          console.log('تنبيه: أداة deno غير مثبتة محلياً — تم تخطي deno check (يُفحص تلقائياً في GitHub Actions CI).');
        }
      }
      const deployArgs = ['--yes', 'supabase', 'functions', 'deploy', EDGE_FUNCTION, '--no-verify-jwt'];
      if (process.env.SUPABASE_PROJECT_REF) deployArgs.push(`--remote=${process.env.SUPABASE_PROJECT_REF}`);
      if (USE_API) deployArgs.push('--use-api');
      deployArgs.push('--yes');
      if (DRY_RUN) {
        console.log(`[dry-run] npx ${deployArgs.join(' ')}`);
      } else {
        run('npx', deployArgs, { shell: IS_WIN });
      }
    } finally {
      run(process.execPath, ['scripts/sync-edge-function.mjs', '--clean'], { allowFail: true });
    }
  } else {
    step('4/5 Edge Function — تم التخطي (--skip-edge)');
  }

  // 5. تجميع ونشر Cloudflare Pages (بـ esbuild افتراضياً مع خيار --no-bundle الاحتياطي)
  if (!SKIP_PAGES) {
    step(`5/5 تجميع ونشر الواجهة على Cloudflare Pages (${PAGES_PROJECT})`);
    if (NO_BUNDLE) {
      const tokensSrc = path.join(ROOT, 'frontend', 'design-system', 'tokens.css');
      const tokensDir = path.join(ROOT, 'frontend', 'app', 'design-system');
      const tokensDst = path.join(tokensDir, 'tokens.css');
      try {
        await fs.mkdir(tokensDir, { recursive: true });
        await fs.copyFile(tokensSrc, tokensDst);
        console.log('Copied frontend/design-system/tokens.css -> frontend/app/design-system/tokens.css');
        const pagesArgs = ['--yes', 'wrangler', 'pages', 'deploy', 'frontend/app', `--project-name=${PAGES_PROJECT}`];
        if (DRY_RUN) {
          console.log(`[dry-run] npx ${pagesArgs.join(' ')}`);
        } else {
          run('npx', pagesArgs, { shell: IS_WIN });
        }
      } finally {
        await fs.rm(tokensDir, { recursive: true, force: true });
        console.log('Cleaned temporary frontend/app/design-system');
      }
    } else {
      const distPages = path.join(ROOT, 'dist', 'pages');
      try {
        run(process.execPath, ['scripts/build-pages.mjs']);
        run(process.execPath, ['scripts/check-ui-safety.mjs', 'dist/pages']);
        const pagesArgs = ['--yes', 'wrangler', 'pages', 'deploy', 'dist/pages', `--project-name=${PAGES_PROJECT}`];
        if (DRY_RUN) {
          console.log(`[dry-run] npx ${pagesArgs.join(' ')}`);
        } else {
          run('npx', pagesArgs, { shell: IS_WIN });
        }
      } finally {
        await fs.rm(distPages, { recursive: true, force: true });
        console.log('Cleaned temporary dist/pages');
      }
    }
  } else {
    step('5/5 Cloudflare Pages — تم التخطي (--skip-pages)');
  }

  console.log(`\nاكتمل ${DRY_RUN ? 'الفحص التجريبي (dry-run)' : 'النشر'} بنجاح.`);
}

main().catch((err) => {
  console.error(`\nفشل النشر: ${err?.message || err}`);
  process.exit(1);
});
