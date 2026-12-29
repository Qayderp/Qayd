// مزامنة ملفات server/v2 داخل supabase/functions/_shared/server/v2 قبل النشر عبر Supabase CLI
// حتى لا تعتمد الحزمة على مسارات نسبية خارج مجلد supabase/functions/.
// الاستخدام:
//   node scripts/sync-edge-function.mjs          # يجهّز الحزمة للنشر
//   node scripts/sync-edge-function.mjs --clean  # يعيد deno.json للوضع التطويري ويحذف النسخة المؤقتة
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC = path.join(ROOT, 'server', 'v2');
const DEST = path.join(ROOT, 'supabase', 'functions', '_shared', 'server', 'v2');
const DENO_JSON = path.join(ROOT, 'supabase', 'functions', 'qayd-api', 'deno.json');

const isClean = process.argv.includes('--clean');
const denoCfg = JSON.parse(await fs.readFile(DENO_JSON, 'utf8'));

if (isClean) {
  await fs.rm(path.join(ROOT, 'supabase', 'functions', '_shared', 'server'), { recursive: true, force: true });
  denoCfg.imports['@qayd/v2/'] = '../../../server/v2/';
  await fs.writeFile(DENO_JSON, JSON.stringify(denoCfg, null, 2) + '\n', 'utf8');
  console.log('Restored deno.json to ../../../server/v2/ and cleaned _shared/server');
} else {
  await fs.rm(DEST, { recursive: true, force: true });
  await fs.mkdir(path.dirname(DEST), { recursive: true });
  await fs.cp(SRC, DEST, { recursive: true });
  denoCfg.imports['@qayd/v2/'] = '../_shared/server/v2/';
  await fs.writeFile(DENO_JSON, JSON.stringify(denoCfg, null, 2) + '\n', 'utf8');
  console.log('Synced server/v2 -> supabase/functions/_shared/server/v2 and updated deno.json for deploy');
}
