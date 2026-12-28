// بوابة إصدار قيد V2 (QAYD V2 Release Gate) — فحص حي على PostgreSQL 16 وNode 24 بدون محاكاة.
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { startStack } from './v2-stack.mjs';
import { assertRegistry } from '../server/v2/authz/registry.js';
import { assertCommands, COMMANDS } from '../server/v2/commands/registry.js';

const checks = [];
const pass = (name, detail) => checks.push({ name, status: 'PASS', detail });
const fail = (name, detail) => checks.push({ name, status: 'FAIL', detail });

// 1. فحص أمان الواجهة
const uiSafety = spawnSync(process.execPath, ['scripts/check-ui-safety.mjs'], { encoding: 'utf8' });
if (uiSafety.status === 0) pass('ui_safety', (uiSafety.stdout || '').trim());
else fail('ui_safety', (uiSafety.stderr || uiSafety.stdout || '').trim());

// 2. إقلاع عنقود PostgreSQL 16 نظيف وتطبيق كافة الترحيلات + عقود السجلات + RLS + SECURITY DEFINER
let stack;
let pool;
try {
  stack = await startStack({ port: 0, dbPrefix: 'gatev2' });
  pool = new pg.Pool({ host: '127.0.0.1', port: stack.cluster.port, user: 'postgres', database: 'qayd_v2_dev' });

  const mig = await pool.query('SELECT count(*)::int AS cnt, min(version) AS first_v, max(version) AS last_v FROM app_migrations.ledger');
  if (mig.rows[0].cnt === stack.applied.length && mig.rows[0].cnt >= 141) {
    pass('migrations_clean', `${mig.rows[0].cnt}/${stack.applied.length} (${mig.rows[0].first_v}..${mig.rows[0].last_v})`);
  } else {
    fail('migrations_clean', `ledger=${mig.rows[0].cnt}, applied=${stack.applied.length}`);
  }

  await assertRegistry(pool);
  pass('authz_registry', 'assertRegistry() PASS');

  await assertCommands(pool);
  pass('commands_registry', `assertCommands() PASS (${Object.keys(COMMANDS).length} commands)`);

  const rls = await pool.query(`
    SELECT n.nspname AS schema, c.relname AS table_name,
           c.relrowsecurity AS rls_enabled,
           c.relforcerowsecurity AS rls_forced,
           (SELECT count(*)::int FROM pg_policy pol WHERE pol.polrelid = c.oid) AS policy_count
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped
    WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog','information_schema','ext','app_migrations')
  `);
  const rlsBad = rls.rows.filter((r) => !r.rls_enabled || !r.rls_forced || r.policy_count === 0);
  if (rlsBad.length === 0) pass('rls_force_coverage', `${rls.rows.length}/${rls.rows.length} tables`);
  else fail('rls_force_coverage', `missing=${rlsBad.map((r) => `${r.schema}.${r.table_name}`).join(', ')}`);

  const secdef = await pool.query(`
    SELECT n.nspname AS schema, p.proname AS func_name, p.proconfig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prosecdef = true AND n.nspname NOT IN ('pg_catalog','information_schema','ext')
  `);
  const secdefBad = secdef.rows.filter((r) => !Array.isArray(r.proconfig) || !r.proconfig.some((c) => c.startsWith('search_path=')));
  if (secdefBad.length === 0) pass('security_definer_search_path', `${secdef.rows.length}/${secdef.rows.length} functions`);
  else fail('security_definer_search_path', `missing=${secdefBad.map((r) => `${r.schema}.${r.func_name}`).join(', ')}`);
} catch (err) {
  fail('v2_runtime', err.message);
} finally {
  if (pool) await pool.end().catch(() => {});
  if (stack) await stack.stop().catch(() => {});
}

const failed = checks.filter((c) => c.status === 'FAIL');
const verdict = failed.length === 0 ? 'GO' : 'NO-GO';
console.log(JSON.stringify({ verdict, passed: checks.length - failed.length, failed: failed.length, checks }, null, 2));
process.exit(failed.length === 0 ? 0 : 1);
