// اختبارات الدفعة 16: روابط المشاركة العامة المحمية برمز (0163_public_share_links.sql + share-public.js + registries)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { COMMANDS } from '../server/v2/commands/registry.js';
import { COMPANY_READS, readArgs, readSql } from '../server/v2/authz/registry.js';
import { handlePublicShare, mapPublicShareError } from '../server/v2/http/share-public.js';
import { fmtMoney, fmtQty, normalizeLyPhone, buildWhatsappHref } from '../frontend/app/js/share-public.js';
import { buildShareWhatsappMessage } from '../frontend/app/js/lib/share-dialog.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALID_TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';

function createMockRes() {
  const state = { status: null, headers: {}, body: '' };
  return {
    state,
    writeHead(status, headers) {
      state.status = status;
      state.headers = headers;
    },
    end(chunk) {
      if (chunk !== undefined) state.body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
  };
}

function createMockReq(method = 'GET', pathname = `/api/v2/public/share/${VALID_TOKEN}`) {
  return {
    method,
    headers: { 'x-forwarded-for': '41.254.10.22' },
    socket: { remoteAddress: '127.0.0.1' },
    url: new URL(`https://qayd.example${pathname}`),
  };
}

test('SQL 0163 contract: SET LOCAL ROLE qayd_owner, FORCE RLS, hashed token only, and safe grants', () => {
  const sql = fs.readFileSync(path.join(ROOT, 'database/v2/migrations/0163_public_share_links.sql'), 'utf8');
  assert.ok(sql.includes('SET LOCAL ROLE qayd_owner;'), 'Migration must start with SET LOCAL ROLE qayd_owner;');
  assert.ok(sql.includes('CREATE TABLE app.public_share_tokens'), 'Must define app.public_share_tokens');
  assert.ok(sql.includes('ALTER TABLE app.public_share_tokens ENABLE ROW LEVEL SECURITY;'), 'Must enable RLS');
  assert.ok(sql.includes('ALTER TABLE app.public_share_tokens FORCE ROW LEVEL SECURITY;'), 'Must force RLS');
  assert.ok(sql.includes('ALTER TABLE app.public_share_token_index ENABLE ROW LEVEL SECURITY;'), 'Lookup index must enable RLS');
  assert.ok(sql.includes('ALTER TABLE app.public_share_token_index FORCE ROW LEVEL SECURITY;'), 'Lookup index must force RLS');
  assert.ok(sql.includes('CREATE POLICY public_token_resolve ON app.public_share_token_index'), 'Lookup index must have qayd_owner resolve policy');
  assert.ok(sql.includes('REVOKE ALL ON TABLE app.public_share_token_index FROM PUBLIC, qayd_app;'), 'Lookup index must be locked down');
  assert.ok(sql.includes('GRANT EXECUTE ON FUNCTION app.list_share_links(text, uuid, uuid) TO qayd_app;'), 'Must grant list_share_links to qayd_app');
  assert.ok(sql.includes('GRANT EXECUTE ON FUNCTION app.read_public_share(text, text) TO qayd_app;'), 'Must grant read_public_share to qayd_app');
  assert.ok(sql.includes('app_private.sign_storefront_context(v_co, NULL)'), 'Public read must sign tenant RLS context');
  assert.ok(sql.includes("app_private.store_rate_hit(v_co, 'share:ip:' || v_ip, 60, 600)"), 'Public read must enforce IP rate limit');

  // التأكد من عدم تسريب أي حقول تكلفة أو هامش أو قيود داخلية في دالة القراءة العامة
  const publicFnStart = sql.indexOf('CREATE OR REPLACE FUNCTION app.read_public_share');
  assert.ok(publicFnStart > 0);
  const publicFnSql = sql.slice(publicFnStart);
  for (const forbidden of ['cogs', 'avg_cost', 'purchase_price', 'margin', 'profit', 'entry_id', 'stock_document_id', 'token_hash']) {
    if (forbidden === 'entry_id' || forbidden === 'token_hash') {
      // مسموح استخدامها فقط في شروط WHERE/JOIN داخل SQL وليس كمفاتيح في jsonb_build_object
      assert.ok(!publicFnSql.includes(`'${forbidden}'`), `Public JSON must never expose key '${forbidden}'`);
    } else {
      assert.ok(!publicFnSql.toLowerCase().includes(forbidden), `Public read must never reference '${forbidden}'`);
    }
  }
});

test('Commands & Authz registries parity: share.create_link, share.revoke_link, and share-links read', () => {
  const createCmd = COMMANDS['share.create_link'];
  const revokeCmd = COMMANDS['share.revoke_link'];
  assert.ok(createCmd, 'share.create_link must be registered in COMMANDS');
  assert.ok(revokeCmd, 'share.revoke_link must be registered in COMMANDS');
  assert.deepEqual([...createCmd.payload.keys].sort(), ['date_from', 'date_to', 'doc_id', 'doc_type', 'expires_days']);
  assert.deepEqual([...revokeCmd.payload.keys].sort(), ['token_id']);

  // التحقق من قبول الحمولة السليمة ورفض غير الصالحة
  const validPayload = createCmd.payload({
    doc_type: 'sales_invoice',
    doc_id: '0195c1e0-1234-7000-8000-000000000001',
    expires_days: 14,
  }, 'payload');
  assert.equal(validPayload.doc_type, 'sales_invoice');
  assert.equal(validPayload.expires_days, 14);

  assert.throws(() => createCmd.payload({
    doc_type: 'purchase_invoice',
    doc_id: '0195c1e0-1234-7000-8000-000000000001',
  }, 'payload'));
  assert.throws(() => createCmd.payload({
    doc_type: 'sales_invoice',
    doc_id: '0195c1e0-1234-7000-8000-000000000001',
    expires_days: 500,
  }, 'payload'));

  // التحقق من تطابق مسار القراءة مع توقيع app.list_share_links(text, uuid, uuid)
  const readDef = COMPANY_READS['/api/v2/companies/{id}/share-links'];
  assert.ok(readDef, 'share-links read route must be in COMPANY_READS');
  assert.deepEqual(readArgs(readDef), ['text', 'uuid', 'uuid']);
  assert.equal(readSql(readDef), 'SELECT * FROM app.list_share_links($1, $2, $3)');

  const routerSrc = fs.readFileSync(path.join(ROOT, 'server/v2/http/router.js'), 'utf8');
  assert.ok(routerSrc.includes("url.pathname.startsWith('/api/v2/public/share/')"), 'router.js must wire /api/v2/public/share/');
});

test('HTTP handlePublicShare: returns 200 with strict security headers and sanitized document JSON', async () => {
  const sampleDoc = {
    docType: 'sales_invoice',
    expiresAt: '2027-02-01T00:00:00Z',
    viewsCount: 1,
    company: { name: 'متجر قيد', currency: 'LYD', footer: 'شكراً لتعاملكم' },
    document: {
      number: 'INV-2027-0001',
      status: 'posted',
      date: '2027-01-01',
      customerName: 'سالم الليبي',
      subtotal: 120.5,
      discount: 0,
      tax: 0,
      total: 120.5,
      lines: [{ line: 1, name: 'زيت زيتون', qty: 2, price: 60.25, discount: 0, net: 120.5 }],
      payments: [{ method: 'cash', amount: 120.5 }],
    },
  };

  let capturedParams = null;
  const pool = {
    async query(sql, params) {
      assert.equal(sql, 'SELECT app.read_public_share($1, $2) AS doc');
      capturedParams = params;
      return { rows: [{ doc: sampleDoc }] };
    },
  };

  const req = createMockReq('GET');
  const res = createMockRes();
  await handlePublicShare(req, res, req.url, 'req-1', { pool, config: { origin: 'https://qayd.ly', trustProxy: true } });

  assert.equal(res.state.status, 200);
  assert.equal(res.state.headers['Cache-Control'], 'no-store');
  assert.equal(res.state.headers['X-Robots-Tag'], 'noindex, nofollow');
  assert.equal(res.state.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(res.state.headers['X-Frame-Options'], 'DENY');
  assert.equal(capturedParams[0], VALID_TOKEN);
  assert.match(capturedParams[1], /^[0-9a-f]{64}$/, 'IP must be SHA-256 hashed before passing to DB');

  const parsed = JSON.parse(res.state.body);
  assert.equal(parsed.docType, 'sales_invoice');
  assert.equal(parsed.document.total, 120.5);
  assert.equal(parsed.document.cogs, undefined);
  assert.equal(parsed.document.margin, undefined);
});

test('HTTP handlePublicShare: enforces GET/HEAD only, rejects malformed tokens before DB, and maps 404/410/429', async () => {
  let dbHits = 0;
  const poolNoHit = { async query() { dbHits += 1; return { rows: [] }; } };

  // POST & HEAD -> 405 (HEAD must not increment views_count or consume rate limit)
  for (const method of ['POST', 'HEAD']) {
    const reqBadMethod = createMockReq(method);
    const resBadMethod = createMockRes();
    await handlePublicShare(reqBadMethod, resBadMethod, reqBadMethod.url, 'req-2', { pool: poolNoHit, config: { origin: 'https://qayd.ly' } });
    assert.equal(resBadMethod.state.status, 405);
  }
  assert.equal(dbHits, 0);

  // Short/invalid token -> 404 without hitting DB
  const reqBad = createMockReq('GET', '/api/v2/public/share/short-bad');
  const resBad = createMockRes();
  await handlePublicShare(reqBad, resBad, reqBad.url, 'req-3', { pool: poolNoHit, config: { origin: 'https://qayd.ly' } });
  assert.equal(resBad.state.status, 404);
  assert.equal(dbHits, 0);

  // Revoked -> 410, Expired -> 410, Rate-limited -> 429, Missing -> 404
  assert.equal(mapPublicShareError({ code: 'P0002' }).status, 404);
  assert.equal(mapPublicShareError({ code: 'QDSTA', detail: 'SHARE_REVOKED' }).status, 410);
  assert.equal(mapPublicShareError({ code: 'QDSTA', detail: 'SHARE_EXPIRED' }).status, 410);
  assert.equal(mapPublicShareError({ code: 'QDRAT', detail: 'RATE_LIMIT_SHARE' }).status, 429);

  // End-to-end 410 on revoked token from DB
  const poolRevoked = {
    async query() {
      const e = new Error('share link revoked');
      e.code = 'QDSTA';
      e.detail = 'SHARE_REVOKED';
      throw e;
    },
  };
  const reqRev = createMockReq('GET');
  const resRev = createMockRes();
  await handlePublicShare(reqRev, resRev, reqRev.url, 'req-4', { pool: poolRevoked, config: { origin: 'https://qayd.ly' } });
  assert.equal(resRev.state.status, 410);
  assert.equal(JSON.parse(resRev.state.body).error, 'SHARE_REVOKED');
});

test('Frontend Batch 17: Libyan phone normalization, WhatsApp URI safety, and money formatting', () => {
  assert.equal(normalizeLyPhone('0912345678'), '218912345678');
  assert.equal(normalizeLyPhone('+218 92-555-1234'), '218925551234');
  assert.equal(normalizeLyPhone('00218911112233'), '218911112233');
  assert.equal(normalizeLyPhone(''), '');

  const waWithPhone = buildWhatsappHref('0912345678', 'فاتورة رقم 1');
  assert.ok(waWithPhone.startsWith('whatsapp://send?phone=218912345678&text='));
  const waNoPhone = buildWhatsappHref('', 'فاتورة رقم 1');
  assert.ok(waNoPhone.startsWith('whatsapp://send?text='));

  assert.equal(fmtMoney(125.5, 'LYD'), '125.500 د.ل');
  assert.equal(fmtQty(2.5), '2.5');
  assert.equal(fmtQty(3), '3');

  const msgLyd = buildShareWhatsappMessage({ docLabel: 'فاتورة 1', customerName: 'أحمد', total: 100, currency: 'LYD', shareUrl: 'https://qayd.ly/share.html?t=abc' });
  assert.ok(msgLyd.includes('100.000 د.ل') && msgLyd.includes('أحمد'));
  const msgUsd = buildShareWhatsappMessage({ docLabel: 'عرض سعر 2', customerName: '', total: 50, currency: 'USD', shareUrl: 'https://qayd.ly/share.html?t=xyz' });
  assert.ok(msgUsd.includes('50.000 USD'));
});

test('Frontend Batch 17 contract: share.html, share-public.css @media print, sales.js & commercial-docs.js wiring', () => {
  const html = fs.readFileSync(path.join(ROOT, 'frontend/app/share.html'), 'utf8');
  assert.ok(html.includes('dir="rtl"') && html.includes('noindex, nofollow') && html.includes('/js/share-public.js'));

  const css = fs.readFileSync(path.join(ROOT, 'frontend/app/css/share-public.css'), 'utf8');
  assert.ok(css.includes('@media print') && css.includes('size: A4 portrait'));

  const salesSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/pages/sales.js'), 'utf8');
  assert.ok(salesSrc.includes("docType: 'sales_invoice'") && salesSrc.includes("docType: 'customer_statement'"));

  const cdSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/pages/commercial-docs.js'), 'utf8');
  assert.ok(cdSrc.includes("docType: 'quotation'") && cdSrc.includes('مشاركة / واتساب'));

  const headers = fs.readFileSync(path.join(ROOT, 'frontend/app/_headers'), 'utf8');
  assert.ok(headers.includes('/share.html') && headers.includes('X-Robots-Tag: noindex, nofollow'));
});
