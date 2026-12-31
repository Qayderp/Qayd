// مسارات الواجهة العامة للمتجر الإلكتروني (/api/v2/public/store/:slug/*) — بدون جلسة مستخدم، معزولة بالكامل لكل شركة عبر DB + FORCE RLS.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { readProductMediaBuffer } from './media.js';
import { clientIp, HttpError, readJson } from './security.js';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
const PUBLIC_STORE_RE = /^\/api\/v2\/public\/store\/([a-z0-9][a-z0-9-]{1,48}[a-z0-9])\/(bundle|promo\/validate|orders|orders\/track|cart|waitlist|reviews|media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-([0-9a-f]{16})\.webp))$/;

function baseHeaders(requestId, config, extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Request-Id': requestId,
    ...(config.origin.startsWith('https://') ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
    ...extra,
  };
}

function sendJson(req, res, status, body, requestId, config, { etag = false, cacheControl = 'no-store' } = {}) {
  const headers = baseHeaders(requestId, config, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl,
  });
  const text = JSON.stringify(body);
  if (etag && status === 200) {
    headers.ETag = `"${crypto.createHash('sha256').update(text).digest('base64url')}"`;
    if (req.headers['if-none-match'] === headers.ETag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  let payload = text;
  const rawBytes = Buffer.byteLength(text);
  if (rawBytes >= 1024 && req.method !== 'HEAD') {
    const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
    if (ae.includes('br')) {
      payload = zlib.brotliCompressSync(text, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
      headers['Content-Encoding'] = 'br';
      headers.Vary = 'Accept-Encoding';
    } else if (ae.includes('gzip')) {
      payload = zlib.gzipSync(text, { level: 6 });
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
    }
  }
  headers['Content-Length'] = Buffer.isBuffer(payload) ? payload.length : rawBytes;
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : payload);
}

function mapPgError(err) {
  if (err instanceof HttpError) return { status: err.status, code: err.code, message: 'طلب غير صالح.' };
  if (err?.code === 'P0002') return { status: 404, code: 'NOT_FOUND', message: 'المتجر أو الصنف غير متاح.' };
  if (err?.code === 'QDRAT') return { status: 429, code: 'RATE_LIMITED', message: 'تم إرسال طلبات كثيرة مؤخراً. يرجى الانتظار قليلاً ثم المحاولة.' };
  if (err?.code === 'QDVAL' || err?.code === '22P02' || err?.code === '23514') {
    return { status: 422, code: 'VALIDATION', message: 'يرجى التحقق من البيانات المدخلة (الاسم، الهاتف الليبي، والمدينة).', field: err?.detail || undefined };
  }
  return { status: 500, code: 'INTERNAL', message: 'حدث خطأ مؤقت. يرجى المحاولة مجدداً.' };
}

export async function handlePublicStore(req, res, url, requestId, { pool, config }) {
  const m = PUBLIC_STORE_RE.exec(url.pathname);
  if (!m) {
    sendJson(req, res, 404, { error: 'NOT_FOUND', message: 'المسار غير موجود.' }, requestId, config);
    return;
  }
  const [, slug, action, mediaFile, mediaHash] = m;
  if (!SLUG_RE.test(slug)) {
    sendJson(req, res, 404, { error: 'NOT_FOUND', message: 'المتجر غير موجود.' }, requestId, config);
    return;
  }

  try {
    // 1. تقديم صورة WebP لصنف منشور فقط في المتجر العام
    if (action.startsWith('media/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'METHOD_NOT_ALLOWED', message: 'الطريقة غير مسموحة.' }, requestId, config);
        return;
      }
      const { rows } = await pool.query('SELECT company_id, file_name FROM app.resolve_public_store_media($1, $2)', [slug, mediaFile]);
      if (!rows.length) {
        res.writeHead(404, baseHeaders(requestId, config, { 'Cache-Control': 'no-store' }));
        res.end();
        return;
      }
      // F-05: التحقق من ETag بعد التأكد من أن الصنف لا يزال منشوراً في المتجر
      const etag = `"${mediaHash}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, baseHeaders(requestId, config, { ETag: etag, 'Cache-Control': 'public, max-age=31536000, immutable' }));
        res.end();
        return;
      }
      const buf = await readProductMediaBuffer(rows[0].company_id, rows[0].file_name, config);
      if (!buf) {
        res.writeHead(404, baseHeaders(requestId, config, { 'Cache-Control': 'no-store' }));
        res.end();
        return;
      }
      res.writeHead(200, baseHeaders(requestId, config, {
        'Content-Type': 'image/webp',
        'Content-Length': buf.length,
        ETag: etag,
        'Cache-Control': 'public, max-age=31536000, immutable',
      }));
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }

    // 2. حزمة المتجر العام (الإعدادات، الثيم، التصنيفات، العلامات، المدن، الأصناف المنشورة + المتاح)
    if (action === 'bundle') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'METHOD_NOT_ALLOWED', message: 'الطريقة غير مسموحة.' }, requestId, config);
        return;
      }
      const { rows } = await pool.query('SELECT app.get_public_storefront_bundle($1) AS bundle', [slug]);
      sendJson(req, res, 200, rows[0].bundle, requestId, config, {
        etag: true,
        cacheControl: 'public, max-age=15, stale-while-revalidate=60',
      });
      return;
    }

    // باقي المسارات تتطلب POST مع JSON
    if (req.method !== 'POST') {
      sendJson(req, res, 405, { error: 'METHOD_NOT_ALLOWED', message: 'الطريقة غير مسموحة.' }, requestId, config);
      return;
    }
    const body = await readJson(req, 65536);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(req, res, 422, { error: 'VALIDATION', message: 'جسم الطلب غير صالح.' }, requestId, config);
      return;
    }

    // بصمة IP معزولة لكل متجر لتمريرها لجميع مسارات POST العامة (Batch 1 P0: F-01 & F-02)
    const ip = clientIp(req, config.trustedProxies) || 'unknown';
    const ipHash = crypto.createHash('sha256').update(`${slug}:${ip}`).digest('hex').slice(0, 32);

    if (action === 'promo/validate') {
      const code = String(body.code || '').trim();
      const subtotal = Number(body.subtotal || 0);
      const { rows } = await pool.query('SELECT app.validate_public_promo($1, $2, $3, $4) AS result', [slug, code, Number.isFinite(subtotal) ? subtotal : 0, ipHash]);
      sendJson(req, res, 200, rows[0].result, requestId, config);
      return;
    }

    if (action === 'orders') {
      const { rows } = await pool.query('SELECT app.create_public_store_order($1, $2::jsonb, $3) AS result', [slug, JSON.stringify(body), ipHash]);
      sendJson(req, res, 201, rows[0].result, requestId, config);
      return;
    }

    if (action === 'orders/track') {
      const orderNo = String(body.order_no || '').trim();
      const phone = String(body.phone || '').trim();
      const { rows } = await pool.query('SELECT app.track_public_store_order($1, $2, $3, $4) AS result', [slug, orderNo, phone, ipHash]);
      sendJson(req, res, 200, rows[0].result, requestId, config);
      return;
    }

    if (action === 'cart') {
      const { rows } = await pool.query('SELECT app.capture_public_abandoned_cart($1, $2::jsonb, $3) AS result', [slug, JSON.stringify(body), ipHash]);
      sendJson(req, res, 200, rows[0].result, requestId, config);
      return;
    }

    if (action === 'waitlist') {
      const { rows } = await pool.query('SELECT app.join_public_waitlist($1, $2::jsonb, $3) AS result', [slug, JSON.stringify(body), ipHash]);
      sendJson(req, res, 201, rows[0].result, requestId, config);
      return;
    }

    if (action === 'reviews') {
      const { rows } = await pool.query('SELECT app.submit_public_store_review($1, $2::jsonb, $3) AS result', [slug, JSON.stringify(body), ipHash]);
      sendJson(req, res, 201, rows[0].result, requestId, config);
      return;
    }
  } catch (err) {
    const mapped = mapPgError(err);
    sendJson(req, res, mapped.status, { error: mapped.code, message: mapped.message, requestId, ...(mapped.field ? { field: mapped.field } : {}) }, requestId, config);
  }
}
