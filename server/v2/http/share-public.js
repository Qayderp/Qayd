// مسار القراءة العامة الآمنة للمستندات المشاركة عبر الرمز (/api/v2/public/share/:token)
// بدون جلسة مستخدم، معزول بالكامل لكل شركة عبر DB + FORCE RLS، وبصمة IP مشفّرة فقط للحد من الإغراق.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { clientIp } from './security.js';

const PUBLIC_SHARE_RE = /^\/api\/v2\/public\/share\/([A-Za-z0-9_-]{32,128})$/;

function baseHeaders(requestId, config, extra = {}) {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Request-Id': requestId,
    ...(config?.origin?.startsWith('https://') ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
    ...extra,
  };
}

function sendJson(req, res, status, body, requestId, config) {
  const headers = baseHeaders(requestId, config);
  const text = JSON.stringify(body);
  let payload = text;
  const rawBytes = Buffer.byteLength(text);
  if (rawBytes >= 1024 && req.method !== 'HEAD') {
    const ae = String(req.headers?.['accept-encoding'] || '').toLowerCase();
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

export function mapPublicShareError(err) {
  if (err?.code === 'P0002') {
    return { status: 404, code: 'NOT_FOUND', message: 'رابط المستند غير موجود أو غير صالح.' };
  }
  if (err?.code === 'QDSTA' && err?.detail === 'SHARE_REVOKED') {
    return { status: 410, code: 'SHARE_REVOKED', message: 'تم إلغاء رابط المشاركة هذا من قِبل المتجر.' };
  }
  if (err?.code === 'QDSTA' && err?.detail === 'SHARE_EXPIRED') {
    return { status: 410, code: 'SHARE_EXPIRED', message: 'انتهت صلاحية رابط المشاركة هذا.' };
  }
  if (err?.code === 'QDRAT') {
    return { status: 429, code: 'RATE_LIMITED', message: 'تم إرسال طلبات كثيرة مؤخراً. يرجى الانتظار قليلاً ثم المحاولة.' };
  }
  return { status: 500, code: 'INTERNAL', message: 'حدث خطأ مؤقت. يرجى المحاولة مجدداً.' };
}

export async function handlePublicShare(req, res, url, requestId, { pool, config }) {
  if (req.method !== 'GET') {
    sendJson(req, res, 405, { error: 'METHOD_NOT_ALLOWED', message: 'الطريقة غير مسموحة.', requestId }, requestId, config);
    return;
  }

  const m = PUBLIC_SHARE_RE.exec(url.pathname);
  if (!m) {
    sendJson(req, res, 404, { error: 'NOT_FOUND', message: 'رابط المستند غير موجود أو غير صالح.', requestId }, requestId, config);
    return;
  }

  const token = m[1];
  const ipHash = crypto.createHash('sha256').update(clientIp(req, config)).digest('hex');

  try {
    const { rows } = await pool.query('SELECT app.read_public_share($1, $2) AS doc', [token, ipHash]);
    if (!rows.length || !rows[0]?.doc) {
      sendJson(req, res, 404, { error: 'NOT_FOUND', message: 'رابط المستند غير موجود أو غير صالح.', requestId }, requestId, config);
      return;
    }
    sendJson(req, res, 200, rows[0].doc, requestId, config);
  } catch (err) {
    const mapped = mapPublicShareError(err);
    sendJson(req, res, mapped.status, {
      error: mapped.code,
      message: mapped.message,
      requestId,
    }, requestId, config);
  }
}
