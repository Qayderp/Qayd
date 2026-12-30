import fs from 'node:fs';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { startStack, seedDemo, newOperationId } from '../../scripts/v2-stack.mjs';

const PORT = 4188;
const stack = await startStack({ port: PORT, dbPrefix: 'senior_audit' });
const pool = new pg.Pool({ host: '127.0.0.1', port: stack.cluster.port, user: 'postgres', database: 'qayd_v2_dev' });

try {
  const demo = await seedDemo(stack);
  const runCmd = async (type, payload) => {
    const r = await stack.req('POST', `/api/v2/companies/${demo.companyId}/commands/${type}`, {
      cookie: demo.owner.cookie,
      body: { operationId: newOperationId(), version: 1, payload },
    });
    return r;
  };

  // Seed realistic + worst-case products (including XSS and long Arabic name + big price)
  for (let i = 1; i <= 35; i += 1) {
    await runCmd('catalog.create_product', {
      kind: 'goods',
      name: i === 1
        ? 'صنف اختبار طويل جداً جداً لاختبار التفاف النص والجدول في الشاشات الصغيرة والكبيرة مع أرقام 1234567890 ومواصفات متعددة'
        : i === 2
          ? '<img src=x onerror=window.__xss=1>'
          : `منتج قيد رقم ${String(i).padStart(3, '0')}`,
      unit: 'قطعة',
      price: i === 1 ? 1234567.89 : 15.5 + i * 3.25,
      options: [],
      variants: [i === 1 ? { values: [], barcodes: ['6210000000001'] } : { values: [] }],
    });
  }

  // Run EXPLAIN ANALYZE on key growing-table queries via psql/pg
  const explainResults = {};
  const cid = demo.companyId;
  const explainQueries = {
    products_list: `EXPLAIN (ANALYZE, FORMAT JSON) SELECT id, code, name, status FROM app.products WHERE company_id = '${cid}' AND status = 'active' ORDER BY id DESC LIMIT 20`,
    sales_invoices_list: `EXPLAIN (ANALYZE, FORMAT JSON) SELECT id, status FROM app.sales_invoices WHERE company_id = '${cid}' ORDER BY id DESC LIMIT 20`,
    journal_lines_account: `EXPLAIN (ANALYZE, FORMAT JSON) SELECT entry_id, line_no FROM app.journal_lines WHERE company_id = '${cid}' ORDER BY entry_date DESC, entry_id DESC LIMIT 50`,
    stock_movements_list: `EXPLAIN (ANALYZE, FORMAT JSON) SELECT document_id, line_no FROM app.stock_movements WHERE company_id = '${cid}' LIMIT 50`,
  };
  for (const [k, q] of Object.entries(explainQueries)) {
    const r = await pool.query(q);
    const plan = r.rows[0]['QUERY PLAN'][0];
    explainResults[k] = {
      execution_ms: plan['Execution Time'],
      planning_ms: plan['Planning Time'],
      node_type: plan.Plan['Node Type'],
      index_name: plan.Plan['Index Name'] || plan.Plan?.Plans?.[0]?.['Index Name'] || null,
    };
  }

  // Check API Cache-Control & security headers on live endpoints
  const headerChecks = {};
  for (const ep of [
    '/api/v2/health',
    '/api/v2/me',
    `/api/v2/companies/${cid}/products`,
    `/api/v2/companies/${cid}/accounts`,
    `/api/v2/companies/${cid}/sales/invoices`,
    '/css/app.css',
    '/js/main.js',
  ]) {
    const res = await fetch(`${stack.origin}${ep}`, {
      headers: { cookie: demo.owner.cookie },
    });
    headerChecks[ep] = {
      status: res.status,
      cacheControl: res.headers.get('cache-control'),
      etag: res.headers.get('etag'),
      csp: res.headers.get('content-security-policy') ? 'present' : 'missing',
      xFrame: res.headers.get('x-frame-options'),
      contentEncoding: res.headers.get('content-encoding'),
      bytes: (await res.arrayBuffer()).byteLength,
    };
  }

  // Adversarial API checks:
  // 1. Unauthenticated access to company endpoints
  const unauthRes = await fetch(`${stack.origin}/api/v2/companies/${cid}/products`);
  // 2. CSRF check: POST without x-qayd-request / bad origin
  const csrfRes = await fetch(`${stack.origin}/api/v2/companies/${cid}/commands/catalog.create_product`, {
    method: 'POST',
    headers: { cookie: demo.owner.cookie, 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ operationId: newOperationId(), version: 1, payload: { name: 'csrf' } }),
  });
  // 3. Oversized / invalid pagination cursor
  const badCursorRes = await fetch(`${stack.origin}/api/v2/companies/${cid}/products?after=not-a-uuid`, {
    headers: { cookie: demo.owner.cookie },
  });

  const envPayload = {
    origin: stack.origin,
    companyId: cid,
    owner: { email: demo.owner.email, password: demo.owner.password || 'قطة بيضاء تنام بسلام 1', cookie: demo.owner.cookie },
    explainResults,
    headerChecks,
    adversarialApi: {
      unauthProductsStatus: unauthRes.status,
      csrfEvilOriginStatus: csrfRes.status,
      badCursorStatus: badCursorRes.status,
    },
  };
  fs.writeFileSync('/tmp/qayd_live_env.json', JSON.stringify(envPayload, null, 2));
  console.log('LIVE ENV READY:', stack.origin, 'companyId:', cid);

  // Run real browser audit via Python Playwright + Chromium (async spawn so Node HTTP server stays responsive!)
  const code = await new Promise((resolve) => {
    const child = spawn('python3', ['tests/senior_audit/browser_ux_speed_audit.py'], {
      stdio: 'inherit',
      env: { ...process.env, QAYD_ENV_FILE: '/tmp/qayd_live_env.json' },
    });
    child.on('close', (c) => resolve(c ?? 1));
  });
  process.exitCode = code;
} finally {
  await pool.end().catch(() => {});
  await stack.stop().catch(() => {});
}
