// محوّل Fetch API (Request/Response) لتشغيل router.js على Supabase Edge Functions (Deno) أو أي بيئة Fetch قياسية.
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createHandler } from './router.js';

const MAX_ADAPTER_BODY = 6 * 1024 * 1024;

function toChunkBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(String(chunk));
} // 6 MiB — مطابق لأعلى حد مسموح (/ai/ask) لمنع استنزاف ذاكرة Edge Function

function timingSafeMatch(actual, expected) {
  if (!actual || !expected) return false;
  const a = Buffer.from(String(actual), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readBoundedBody(request, maxBytes) {
  const cl = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(cl) && cl > maxBytes) return null;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const parts = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts, total);
}

/**
 * ينزع بادئة المسار الخاصة بـ Supabase Edge Functions (مثل /functions/v1/qayd-api أو /qayd-api)
 * ليعيد المسار القياسي /api/v2/...
 */
export function normalizeApiPathname(pathname) {
  const idx = pathname.indexOf('/api/v2/');
  if (idx >= 0) return pathname.slice(idx);
  if (pathname.endsWith('/api/v2')) return '/api/v2';
  return pathname;
}

/**
 * @param {{ pool: import('pg').Pool, config: object, worker?: { drain: Function } | null, log?: Function }} opts
 */
export function createFetchAdapter({ pool, config, worker = null, log = () => {} }) {
  const { listener, service } = createHandler({ pool, config, log });

  async function handleRequest(request) {
    const url = new URL(request.url);
    const pathname = normalizeApiPathname(url.pathname);

    // 1) نقطة فحص الصحة والتنشيط (تمنع سكون Supabase المجاني بعد 7 أيام)
    if (request.method === 'GET' && pathname === '/api/v2/health') {
      try {
        await pool.query('SELECT 1');
        return new Response(JSON.stringify({ ok: true, db: 'up', at: new Date().toISOString() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      } catch {
        return new Response(JSON.stringify({ ok: false, db: 'down' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
    }

    // 2) نقطة تشغيل العامل الخلفي عبر Cron (محمية بمفتاح سري مستقل X-Qayd-Cron-Secret)
    if (request.method === 'POST' && pathname === '/api/v2/internal/worker-tick') {
      if (!config.cronSecret || !timingSafeMatch(request.headers.get('x-qayd-cron-secret'), config.cronSecret)) {
        return new Response(JSON.stringify({ error: 'FORBIDDEN' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      if (!worker) {
        return new Response(JSON.stringify({ ok: true, skipped: 'no_worker' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      await worker.drain();
      return new Response(JSON.stringify({ ok: true, drained_at: new Date().toISOString() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    // 3) حماية البروكسي: منع الوصول المباشر للـ Edge Function وتزوير X-Forwarded-For
    if (config.proxySecret && !timingSafeMatch(request.headers.get('x-qayd-proxy-secret'), config.proxySecret)) {
      return new Response(JSON.stringify({ error: 'PROXY_REQUIRED' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    const headersObj = {};
    request.headers.forEach((v, k) => { headersObj[k.toLowerCase()] = v; });

    let bodyBuf = Buffer.alloc(0);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const bounded = await readBoundedBody(request, MAX_ADAPTER_BODY);
      if (bounded === null) {
        return new Response(JSON.stringify({ error: 'BODY_TOO_LARGE', message: 'حجم الطلب يتجاوز الحد المسموح.' }), {
          status: 413,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      bodyBuf = bounded;
    }

    const req = {
      method: request.method,
      url: pathname + url.search,
      headers: headersObj,
      socket: { remoteAddress: headersObj['cf-connecting-ip'] || headersObj['x-real-ip'] || '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (bodyBuf.length > 0) yield bodyBuf;
      },
    };

    return new Promise((resolve) => {
      const res = new EventEmitter();
      res.writableEnded = false;
      let statusCode = 200;
      const outHeaders = new Headers();
      const chunks = [];

      res.writeHead = (status, hdrs = {}) => {
        statusCode = status;
        for (const [k, v] of Object.entries(hdrs)) {
          if (v === undefined || v === null) continue;
          if (Array.isArray(v)) {
            for (const item of v) outHeaders.append(k, String(item));
          } else {
            outHeaders.set(k, String(v));
          }
        }
        return res;
      };

      res.write = (chunk) => {
        if (chunk !== undefined && chunk !== null) {
          chunks.push(toChunkBuffer(chunk));
        }
        return true;
      };

      res.end = (chunk) => {
        if (chunk !== undefined && chunk !== null) {
          chunks.push(toChunkBuffer(chunk));
        }
        res.writableEnded = true;
        const body = request.method === 'HEAD' || statusCode === 204 || statusCode === 304 ? null : Buffer.concat(chunks);
        const hasBg = service?.background?.size > 0;
        const shouldDeliverMail = Boolean(worker) && request.method === 'POST' && statusCode < 400;
        if ((hasBg || shouldDeliverMail) && typeof globalThis.EdgeRuntime?.waitUntil === 'function') {
          const bg = hasBg ? Promise.allSettled([...service.background]) : Promise.resolve();
          globalThis.EdgeRuntime.waitUntil(
            shouldDeliverMail
              ? bg.then(() => worker.deliverOnce()).catch(() => {})
              : bg,
          );
        }
        resolve(new Response(body, { status: statusCode, headers: outHeaders }));
      };

      listener(req, res).catch((err) => {
        log({ level: 'error', event: 'fetch_adapter_unhandled', code: String(err?.code || err?.name || 'ERR') });
        if (!res.writableEnded) {
          res.writableEnded = true;
          resolve(new Response(JSON.stringify({ error: 'INTERNAL_ERROR' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
          }));
        }
      });
    });
  }

  return { handleRequest, service };
}
