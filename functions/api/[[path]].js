// Cloudflare Pages Function Proxy (مجاني 100% وبدون بطاقة دفع).
// يوضع في جذر المستودع (/functions/api/[[path]].js) ليكتشفه Cloudflare Pages تلقائياً
// مع Build output directory = frontend/app، ويمرّر كل طلبات /api/v2/* على نفس النطاق (Same-Origin)
// إلى Supabase Edge Function فتعمل كوكيز __Host-qayd (HttpOnly; Secure; SameSite=Lax) وحماية CSRF بالكامل.

export async function onRequest(context) {
  const { request, env } = context;
  const apiOrigin = String(env.QAYD_API_ORIGIN || '').trim().replace(/\/+$/, '');
  if (!apiOrigin) {
    return new Response(JSON.stringify({ error: 'PROXY_MISCONFIGURED', message: 'QAYD_API_ORIGIN is not set' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const incomingUrl = new URL(request.url);
  const targetUrl = `${apiOrigin}${incomingUrl.pathname}${incomingUrl.search}`;

  const headers = new Headers();
  const forwardList = [
    'accept',
    'content-length',
    'content-type',
    'cookie',
    'if-none-match',
    'origin',
    'user-agent',
    'x-qayd-request',
  ];
  for (const name of forwardList) {
    const val = request.headers.get(name);
    if (val !== null) headers.set(name, val);
  }

  const clientIp = request.headers.get('cf-connecting-ip');
  if (clientIp) {
    headers.set('cf-connecting-ip', clientIp);
    const prevXff = request.headers.get('x-forwarded-for');
    headers.set('x-forwarded-for', prevXff ? `${prevXff}, ${clientIp}` : clientIp);
  }

  // مفتاح سري يمنع تجاوز البروكسي والاتصال المباشر برابط Supabase Edge Function
  if (env.QAYD_PROXY_SECRET) {
    headers.set('x-qayd-proxy-secret', env.QAYD_PROXY_SECRET);
  }

  // مفتاح Supabase anon المطلوب فقط لبوابة Supabase Edge Functions (إذا كان verify_jwt مفعّلاً)
  if (env.SUPABASE_ANON_KEY) {
    headers.set('apikey', env.SUPABASE_ANON_KEY);
    headers.set('authorization', `Bearer ${env.SUPABASE_ANON_KEY}`);
  }

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
  }

  const upstream = await fetch(targetUrl, init);
  const outHeaders = new Headers(upstream.headers);
  outHeaders.delete('content-encoding');
  outHeaders.delete('transfer-encoding');

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: outHeaders,
  });
}
