#!/usr/bin/env node
// سكربت قياس أداء محرك البحث (الدفعة 14):
// 1. قياس هياكل البيانات في الذاكرة (Linear Scan مقابل Hash Map O(1) و PrefixTrie O(k)) على 50,000 صنف.
// 2. قياس PostgreSQL EXPLAIN (ANALYZE, BUFFERS) على الفهارس الجديدة (0160/0161) عند تمرير --db أو DATABASE_URL
//    داخل معاملة تُلغى تلقائياً (ROLLBACK) دون تعديل أي بيانات حقيقية.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { CatalogIndex, normAr } from '../../frontend/app/js/lib/search-index.js';

const args = process.argv.slice(2);
const runDb = args.includes('--db');
const countArg = args.find((a) => a.startsWith('--rows='));
const CLIENT_ROWS = Math.max(1000, Number(countArg?.split('=')[1] || 20000));

function loadLocalDeployEnv() {
  const envFile = path.resolve(process.cwd(), '.env.deploy.local');
  if (!fs.existsSync(envFile)) return;
  for (const rawLine of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (k && !(k in process.env)) process.env[k] = v;
  }
}

function makeSyntheticCatalog(n) {
  const prefixes = ['شاي أحمر', 'قهوة عربية', 'زيت زيتون', 'حليب طازج', 'عطر فاخر', 'أرز بسمتي', 'معكرونة إيطالية', 'تمر مجدول', 'عسل طبيعي', 'شوكولاتة داكنة'];
  const labels = ['عبوة صغيرة', 'عبوة عائلية', 'أحمر', 'أزرق', '500 جم', '1 كيلو', 'ممتاز', 'درجة أولى'];
  const rows = [];
  for (let i = 1; i <= n; i += 1) {
    const p = prefixes[i % prefixes.length];
    const l = labels[i % labels.length];
    rows.push({
      variant_id: `v-${i}`,
      product_id: `p-${i}`,
      product_name: `${p} رقم ${i}`,
      variant_label: `${l} ${i % 100}`,
      sku: `SKU-${String(i).padStart(6, '0')}`,
      barcode: `6221${String(i).padStart(9, '0')}`,
      plu: null,
      category: `فئة ${i % 25}`,
    });
  }
  return rows;
}

function benchClient(n) {
  console.log(`\n=== 1) Client-Side Data Structures Benchmark (${n.toLocaleString()} items) ===`);
  const rows = makeSyntheticCatalog(n);
  const targetIdx = Math.floor(n * 0.87);
  const targetBarcode = rows[targetIdx].barcode;
  const targetQuery = 'شاي احمر رقم ' + Math.floor(n * 0.5);

  const tBuild0 = performance.now();
  const index = new CatalogIndex();
  index.build(rows);
  const tBuild = performance.now() - tBuild0;

  // A. Exact Barcode Lookup: Linear Scan vs Hash Map O(1) (1,000 iterations)
  const ITER_CODE = 1000;
  const tLinCode0 = performance.now();
  let linCodeHit = null;
  for (let i = 0; i < ITER_CODE; i += 1) {
    linCodeHit = rows.find((r) => r.barcode === targetBarcode);
  }
  const tLinCode = (performance.now() - tLinCode0) / ITER_CODE;

  const tMapCode0 = performance.now();
  let mapCodeHit = null;
  for (let i = 0; i < ITER_CODE; i += 1) {
    mapCodeHit = index.lookupExactCode(targetBarcode);
  }
  const tMapCode = (performance.now() - tMapCode0) / ITER_CODE;

  // B. Arabic Text Search: Linear normAr().includes() vs PrefixTrie (50 iterations)
  const ITER_TXT = 50;
  const nq = normAr(targetQuery);
  const tLinTxt0 = performance.now();
  let linTxtHits = [];
  for (let i = 0; i < ITER_TXT; i += 1) {
    linTxtHits = rows.filter((r) => normAr(`${r.product_name} ${r.variant_label} ${r.sku}`).includes(nq));
  }
  const tLinTxt = (performance.now() - tLinTxt0) / ITER_TXT;

  const tTrieTxt0 = performance.now();
  let trieTxtHits = [];
  for (let i = 0; i < ITER_TXT; i += 1) {
    trieTxtHits = index.search(targetQuery, 60);
  }
  const tTrieTxt = (performance.now() - tTrieTxt0) / ITER_TXT;

  console.table([
    {
      Scenario: 'Build CatalogIndex (Map + Trie)',
      'Linear (ms)': '—',
      'Indexed (ms)': tBuild.toFixed(2),
      Speedup: 'one-time',
      Matches: rows.length,
    },
    {
      Scenario: 'Barcode Lookup (Exact)',
      'Linear (ms)': tLinCode.toFixed(4),
      'Indexed (ms)': tMapCode.toFixed(4),
      Speedup: `${(tLinCode / Math.max(tMapCode, 0.0001)).toFixed(1)}x`,
      Matches: linCodeHit && mapCodeHit && linCodeHit.variant_id === mapCodeHit.variant_id ? 'OK (1)' : 'MISMATCH',
    },
    {
      Scenario: 'Arabic Normalized Text Search',
      'Linear (ms)': tLinTxt.toFixed(3),
      'Indexed (ms)': tTrieTxt.toFixed(3),
      Speedup: `${(tLinTxt / Math.max(tTrieTxt, 0.0001)).toFixed(1)}x`,
      Matches: `lin=${linTxtHits.length}, trie=${trieTxtHits.length}`,
    },
  ]);
}

function findPlanNodes(node, out = []) {
  if (!node) return out;
  const label = node['Index Name'] ? `${node['Node Type']}(${node['Index Name']})` : node['Node Type'];
  out.push(label);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) findPlanNodes(child, out);
  }
  return out;
}

async function benchPostgres() {
  loadLocalDeployEnv();
  const connStr = process.env.DATABASE_URL
    || process.env.SUPABASE_MIGRATOR_URL
    || (process.env.SUPABASE_PROJECT_REF && process.env.DB_PASS_MIGRATOR && process.env.POOLER_HOST
      ? `postgresql://qayd_migrator.${process.env.SUPABASE_PROJECT_REF}:${encodeURIComponent(process.env.DB_PASS_MIGRATOR)}@${process.env.POOLER_HOST}:5432/postgres`
      : '');
  if (!connStr) {
    console.log('\n[DB Benchmark Skipped] Set DATABASE_URL or SUPABASE_MIGRATOR_URL (or .env.deploy.local) and pass --db to run PostgreSQL EXPLAIN ANALYZE.');
    return;
  }

  let pg;
  try {
    pg = await import('pg');
  } catch {
    console.log('\n[DB Benchmark Skipped] Package "pg" is not installed in this environment.');
    return;
  }

  const Client = pg.default?.Client || pg.Client;
  const useSsl = /supabase\.(com|co)/i.test(connStr) || /sslmode=require/i.test(connStr);
  const client = new Client({
    connectionString: connStr,
    ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
  await client.connect();
  console.log('\n=== 2) PostgreSQL EXPLAIN (ANALYZE, BUFFERS) Search Index Verification ===');

  const queries = [
    {
      name: 'Products Arabic norm_search (GIN trgm)',
      sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
            SELECT id, name FROM app.products
            WHERE app_private.norm_search(name) LIKE '%' || app_private.norm_search($1) || '%'
            LIMIT 25`,
      params: ['شاي احمر'],
    },
    {
      name: 'Variants SKU norm_search (GIN trgm)',
      sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
            SELECT id, sku FROM app.product_variants
            WHERE app_private.norm_search(coalesce(sku, '')) LIKE '%' || app_private.norm_search($1) || '%'
            LIMIT 25`,
      params: ['sku-001'],
    },
    {
      name: 'Parties Arabic norm_search (GIN trgm)',
      sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
            SELECT id, name FROM app.parties
            WHERE app_private.norm_search(name) LIKE '%' || app_private.norm_search($1) || '%'
            LIMIT 25`,
      params: ['شركه الامل'],
    },
    {
      name: 'Customers Phone (GIN trgm)',
      sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
            SELECT party_id, phone FROM app.customers
            WHERE phone LIKE '%' || $1 || '%'
            LIMIT 25`,
      params: ['91234'],
    },
    {
      name: 'Accounts Arabic norm_search (GIN trgm)',
      sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
            SELECT id, code, name FROM app.accounts
            WHERE app_private.norm_search(name) LIKE '%' || app_private.norm_search($1) || '%'
            LIMIT 25`,
      params: ['الصندوق'],
    },
  ];

  const report = [];
  try {
    await client.query('BEGIN');
    await client.query("DO $$ BEGIN IF pg_has_role('qayd_owner', 'MEMBER') THEN SET LOCAL ROLE qayd_owner; END IF; END $$;");
    // Force planner to evaluate index paths accurately even on small dev tables if --force-idx is passed
    if (args.includes('--force-idx')) {
      await client.query('SET LOCAL enable_seqscan = off');
    }
    for (const q of queries) {
      const res = await client.query(q.sql, q.params);
      const planJson = res.rows[0]['QUERY PLAN'][0];
      const nodes = findPlanNodes(planJson.Plan);
      const usesIndex = nodes.some((n) => /Index/i.test(n));
      report.push({
        Query: q.name,
        'Exec (ms)': Number(planJson['Execution Time'] || 0).toFixed(3),
        'Plan Path': nodes.slice(0, 3).join(' -> '),
        Status: usesIndex ? 'INDEX' : 'SEQ (small table)',
      });
    }
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
  console.table(report);
}

benchClient(CLIENT_ROWS);
if (runDb) {
  await benchPostgres();
} else {
  console.log('\nTip: Run "npm run perf:search -- --db" (or "-- --db --force-idx") to verify PostgreSQL EXPLAIN ANALYZE plans.');
}
