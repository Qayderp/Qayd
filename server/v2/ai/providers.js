// محوّل مزوّدي الذكاء الاصطناعي الموحّد (AI-1 + AI-3):
// يقبل Gemini وChatGPT (OpenAI) وClaude (Anthropic) سواء مجاني أو مدفوع،
// إضافةً إلى أي خادم متوافق مع واجهة OpenAI (مثل Ollama أو OpenRouter أو Groq)،
// مع دعم تمرير صور الفواتير والإيصالات للنماذج الداعمة للرؤية — اتصال HTTP مباشر بصفر تبعيات.
import dns from 'node:dns/promises';
import net from 'node:net';

export const DEFAULT_MODELS = {
  gemini: 'gemini-3.5-flash-lite',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  openai_compat: 'llama-3.3-70b-versatile',
};

const TIMEOUT_MS = 25000;
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB

export function providerSupportsImages(provider) {
  return provider === 'gemini' || provider === 'openai' || provider === 'anthropic';
}

export function validateImageAttachment(image) {
  if (image === undefined || image === null) return null;
  if (typeof image !== 'object' || Array.isArray(image)) {
    const err = new Error('AI_IMAGE_INVALID');
    err.code = 'AI_IMAGE_INVALID';
    throw err;
  }
  const mimeType = String(image.mimeType || '').trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
    const err = new Error('AI_IMAGE_MIME_UNSUPPORTED');
    err.code = 'AI_IMAGE_MIME_UNSUPPORTED';
    throw err;
  }
  const raw = String(image.data || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (!raw || !/^[A-Za-z0-9+/]+=*$/.test(raw)) {
    const err = new Error('AI_IMAGE_INVALID');
    err.code = 'AI_IMAGE_INVALID';
    throw err;
  }
  const approxBytes = Math.floor((raw.length * 3) / 4) - (raw.endsWith('==') ? 2 : raw.endsWith('=') ? 1 : 0);
  if (approxBytes <= 0 || approxBytes > MAX_IMAGE_BYTES) {
    const err = new Error('AI_IMAGE_TOO_LARGE');
    err.code = 'AI_IMAGE_TOO_LARGE';
    throw err;
  }
  // فحص البصمة الثنائية الفعلية (Magic Bytes) لمنع تمرير ملفات غير صورية بامتداد مزيف
  const head = Buffer.from(raw.slice(0, 24), 'base64');
  const isJpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const isPng = head.length >= 8
    && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
    && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
  const isWebp = head.length >= 12
    && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46
    && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50;
  const validMagic = (mimeType === 'image/jpeg' && isJpeg)
    || (mimeType === 'image/png' && isPng)
    || (mimeType === 'image/webp' && isWebp);
  if (!validMagic) {
    const err = new Error('AI_IMAGE_INVALID');
    err.code = 'AI_IMAGE_INVALID';
    throw err;
  }
  return { mimeType, data: raw, bytes: approxBytes };
}

function sanitizeProviderDetail(raw) {
  return String(raw || '')
    .replace(/\b(AIza[0-9A-Za-z_-]{10,}|sk-[0-9A-Za-z_-]{10,}|gsk_[0-9A-Za-z_-]{10,})\b/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function extractProviderError(json) {
  const raw = json?.error?.message
    || (typeof json?.error === 'string' ? json.error : '')
    || json?.message
    || (typeof json?.raw === 'string' ? json.raw : '');
  return sanitizeProviderDetail(raw);
}

function classifyHttpError(status, json, detail) {
  if (status === 401 || status === 403) return 'AI_AUTH_FAILED';
  if (status === 400) {
    const detailsText = Array.isArray(json?.error?.details) ? JSON.stringify(json.error.details) : '';
    if (/API[_ ]?KEY/i.test(detail) || detailsText.includes('API_KEY_INVALID')) return 'AI_AUTH_FAILED';
  }
  if (status === 402) return 'AI_BILLING_REQUIRED';
  if (status === 404) return 'AI_MODEL_NOT_FOUND';
  if (status === 429) return 'AI_RATE_LIMIT';
  return 'AI_PROVIDER_ERROR';
}

async function fetchJson(url, init, fetchImpl = globalThis.fetch, externalSignal = null) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, redirect: 'manual', signal: ctrl.signal });
    if (res.status >= 300 && res.status < 400) {
      const err = new Error('AI_REDIRECT_BLOCKED');
      err.code = 'AI_BASE_URL_BLOCKED';
      throw err;
    }
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 200) }; }
    if (!res.ok) {
      const detail = extractProviderError(json);
      const err = new Error(`PROVIDER_HTTP_${res.status}`);
      err.code = classifyHttpError(res.status, json, detail);
      err.status = res.status;
      if (detail) err.detail = detail;
      throw err;
    }
    return json;
  } catch (e) {
    if (e.name === 'AbortError') {
      const err = new Error('AI_TIMEOUT');
      err.code = 'AI_TIMEOUT';
      throw err;
    }
    if (!e?.code) {
      const err = new Error('AI_NETWORK_ERROR');
      err.code = 'AI_NETWORK_ERROR';
      const detail = sanitizeProviderDetail(e?.cause?.message || e?.message || '');
      if (detail) err.detail = detail;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

function decodeMappedIpv4(h) {
  if (!h.startsWith('::ffff:')) return null;
  const rest = h.slice(7);
  if (net.isIPv4(rest)) return rest;
  // تطبيع الصيغة الست عشرية التي ينتجها new URL مثل ::ffff:7f00:1
  const m = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!m) return null;
  const hi = parseInt(m[1], 16);
  const lo = parseInt(m[2], 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function isLocalOllamaAllowed(port) {
  if (String(port) !== '11434') return false;
  if (process.env.QAYD_AI_ALLOW_LOCAL_OLLAMA === '1') return true;
  if (process.env.QAYD_AI_ALLOW_LOCAL_OLLAMA === '0') return false;
  // في الإنتاج يُحظر منفذ Ollama المحلي افتراضياً ما لم يُفعَّل صراحةً بـ QAYD_AI_ALLOW_LOCAL_OLLAMA=1
  return process.env.NODE_ENV !== 'production';
}

export function isBlockedIp(ip, port) {
  const h = String(ip || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!h) return true;
  const v4 = decodeMappedIpv4(h) || (net.isIPv4(h) ? h : null);
  if (v4) {
    if (/^127\./.test(v4)) return !isLocalOllamaAllowed(port);
    if (/^(10\.|169\.254\.|192\.168\.|0\.)/.test(v4)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(v4)) return true;
    if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(v4)) return true;
    return false;
  }
  if (h === '::1') return !isLocalOllamaAllowed(port);
  if (h === '::' || /^(fc|fd|fe[89ab])[0-9a-f]{0,2}:/.test(h)) return true;
  return false;
}

function isBlockedHost(host, port) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!h) return true;
  if (
    h === 'metadata.google.internal'
    || h === 'metadata.goog'
    || h === '0.0.0.0'
    || h === '::'
    || h === '100.100.100.200'
    || h.endsWith('.internal')
    || h.endsWith('.local')
  ) return true;
  if (h === 'localhost') return !isLocalOllamaAllowed(port);
  if (net.isIP(h) || h.startsWith('::ffff:')) return isBlockedIp(h, port);
  return false;
}

export function validateBaseUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch {
    const err = new Error('AI_BASE_URL_INVALID'); err.code = 'AI_BASE_URL_INVALID'; throw err;
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) {
    const err = new Error('AI_BASE_URL_BLOCKED'); err.code = 'AI_BASE_URL_BLOCKED'; throw err;
  }
  if (isBlockedHost(u.hostname, u.port)) {
    const err = new Error('AI_BASE_URL_BLOCKED'); err.code = 'AI_BASE_URL_BLOCKED'; throw err;
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

async function resolveViaDenoDns(host) {
  const resolveDns = globalThis.Deno?.resolveDns;
  if (typeof resolveDns !== 'function') return { unsupported: true, records: [] };
  const [aRes, aaaaRes] = await Promise.allSettled([
    resolveDns(host, 'A'),
    resolveDns(host, 'AAAA'),
  ]);
  const records = [];
  if (aRes.status === 'fulfilled' && Array.isArray(aRes.value)) {
    for (const ip of aRes.value) records.push({ address: String(ip), family: 4 });
  }
  if (aaaaRes.status === 'fulfilled' && Array.isArray(aaaaRes.value)) {
    for (const ip of aaaaRes.value) records.push({ address: String(ip), family: 6 });
  }
  if (records.length) return { unsupported: false, records };
  const errName = (aRes.status === 'rejected' && aRes.reason?.name) || (aaaaRes.status === 'rejected' && aaaaRes.reason?.name) || '';
  if (errName === 'NotCapable' || errName === 'PermissionDenied' || errName === 'NotSupported') {
    return { unsupported: true, records: [] };
  }
  return { unsupported: false, records: [] };
}

export async function resolveSafeBaseUrl(raw, lookupImpl = dns.lookup) {
  const clean = validateBaseUrl(raw);
  const u = new URL(clean);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) || host.toLowerCase().startsWith('::ffff:')) {
    if (isBlockedIp(host, u.port)) {
      const err = new Error('AI_BASE_URL_BLOCKED'); err.code = 'AI_BASE_URL_BLOCKED'; throw err;
    }
    return { url: clean, pinnedAddress: host };
  }
  let records;
  try {
    records = await lookupImpl(host, { all: true, verbatim: true });
  } catch {
    // في بيئة Supabase Edge (Deno) قد يتعذّر node:dns/promises.lookup؛ نلجأ إلى Deno.resolveDns مع الحفاظ الكامل على حظر SSRF
    if (lookupImpl === dns.lookup && typeof globalThis.Deno !== 'undefined') {
      const denoRes = await resolveViaDenoDns(host);
      if (denoRes.records.length) {
        records = denoRes.records;
      } else if (denoRes.unsupported && u.protocol === 'https:') {
        // تم مسبقاً فحص validateBaseUrl (حظر جميع IP الخاصة وlocalhost و.internal و.local وmetadata) وredirect:manual
        return { url: clean, pinnedAddress: null };
      } else {
        const err = new Error('AI_BASE_URL_DNS_FAILED'); err.code = 'AI_BASE_URL_DNS_FAILED'; throw err;
      }
    } else {
      const err = new Error('AI_BASE_URL_DNS_FAILED'); err.code = 'AI_BASE_URL_DNS_FAILED'; throw err;
    }
  }
  if (!Array.isArray(records) || !records.length) {
    const err = new Error('AI_BASE_URL_DNS_FAILED'); err.code = 'AI_BASE_URL_DNS_FAILED'; throw err;
  }
  for (const rec of records) {
    if (isBlockedIp(rec.address, u.port)) {
      const err = new Error('AI_BASE_URL_BLOCKED'); err.code = 'AI_BASE_URL_BLOCKED'; throw err;
    }
  }
  return { url: clean, pinnedAddress: records[0].address, pinnedFamily: records[0].family };
}

function normalizeHistory(history) {
  if (!Array.isArray(history) || !history.length) return [];
  const out = [];
  for (const item of history.slice(-10)) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : null;
    const text = String(item.text || '').trim().slice(0, 800);
    if (role && text) out.push({ role, text });
  }
  return out;
}

export async function callProvider({ provider, model, baseUrl, apiKey, system, userMessage, history = [], image = null, maxTokens = 600, fetchImpl = globalThis.fetch, lookupImpl = dns.lookup, signal = null }) {
  const m = String(model || DEFAULT_MODELS[provider] || DEFAULT_MODELS.gemini).trim();
  const key = String(apiKey || '').trim();
  const img = image ? validateImageAttachment(image) : null;
  const hist = normalizeHistory(history);

  if ((provider === 'gemini' || provider === 'openai' || provider === 'anthropic') && !key) {
    const err = new Error('AI_KEY_REQUIRED');
    err.code = 'AI_KEY_REQUIRED';
    throw err;
  }

  if (provider === 'gemini') {
    const geminiModel = m.replace(/^models\//i, '');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`;
    const parts = [{ text: userMessage }];
    if (img) parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
    const contents = [
      ...hist.map((h) => ({ role: h.role === 'assistant' ? 'model' : 'user', parts: [{ text: h.text }] })),
      { role: 'user', parts },
    ];
    const data = await fetchJson(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        generationConfig: { temperature: 0, maxOutputTokens: maxTokens },
      }),
    }, fetchImpl, signal);
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim() || '';
    const usage = data.usageMetadata || {};
    return {
      text,
      tokensIn: Number(usage.promptTokenCount || 0),
      tokensOut: Number(usage.candidatesTokenCount || 0),
    };
  }

  if (provider === 'openai' || provider === 'openai_compat') {
    const root = provider === 'openai'
      ? 'https://api.openai.com/v1'
      : (await resolveSafeBaseUrl(baseUrl, lookupImpl)).url;
    if (!root) {
      const err = new Error('AI_BASE_URL_REQUIRED');
      err.code = 'AI_BASE_URL_REQUIRED';
      throw err;
    }
    const endpointRoot = root.replace(/\/chat\/completions$/i, '');
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const userContent = img
      ? [
        { type: 'text', text: userMessage },
        { type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } },
      ]
      : userMessage;
    const data = await fetchJson(`${endpointRoot}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: m,
        temperature: 0,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: system },
          ...hist.map((h) => ({ role: h.role, content: h.text })),
          { role: 'user', content: userContent },
        ],
      }),
    }, fetchImpl, signal);
    const text = data.choices?.[0]?.message?.content?.trim() || '';
    const usage = data.usage || {};
    return {
      text,
      tokensIn: Number(usage.prompt_tokens || 0),
      tokensOut: Number(usage.completion_tokens || 0),
    };
  }

  if (provider === 'anthropic') {
    const userContent = img
      ? [
        { type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.data } },
        { type: 'text', text: userMessage },
      ]
      : userMessage;
    const data = await fetchJson('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: m,
        max_tokens: maxTokens,
        temperature: 0,
        system,
        messages: (() => {
          const merged = [];
          for (const h of hist) {
            if (!merged.length && h.role !== 'user') continue;
            const prev = merged[merged.length - 1];
            if (prev && prev.role === h.role) prev.content = `${prev.content}\n${h.text}`;
            else merged.push({ role: h.role, content: h.text });
          }
          const prev = merged[merged.length - 1];
          if (prev && prev.role === 'user' && typeof userContent === 'string') {
            prev.content = `${prev.content}\n${userContent}`;
          } else {
            merged.push({ role: 'user', content: userContent });
          }
          return merged;
        })(),
      }),
    }, fetchImpl, signal);
    const text = (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
    const usage = data.usage || {};
    return {
      text,
      tokensIn: Number(usage.input_tokens || 0),
      tokensOut: Number(usage.output_tokens || 0),
    };
  }

  const err = new Error('AI_PROVIDER_UNSUPPORTED');
  err.code = 'AI_PROVIDER_UNSUPPORTED';
  throw err;
}

export async function testProviderConnection({ provider, model, baseUrl, apiKey, fetchImpl = globalThis.fetch, lookupImpl = dns.lookup, signal = null }) {
  const res = await callProvider({
    provider,
    model,
    baseUrl,
    apiKey,
    system: 'أجب بكلمة واحدة فقط: متصل',
    userMessage: 'اختبار الاتصال',
    maxTokens: 64,
    fetchImpl,
    lookupImpl,
    signal,
  });
  return { ok: true, reply: res.text.slice(0, 40), tokensIn: res.tokensIn, tokensOut: res.tokensOut };
}

export async function listProviderModels({ provider, baseUrl, apiKey, fetchImpl = globalThis.fetch, lookupImpl = dns.lookup, signal = null }) {
  const key = String(apiKey || '').trim();
  if ((provider === 'gemini' || provider === 'openai' || provider === 'anthropic') && !key) {
    const err = new Error('AI_KEY_REQUIRED');
    err.code = 'AI_KEY_REQUIRED';
    throw err;
  }

  if (provider === 'gemini') {
    const data = await fetchJson('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      method: 'GET',
      headers: { 'x-goog-api-key': key },
    }, fetchImpl, signal);
    const models = (Array.isArray(data?.models) ? data.models : [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => {
        const id = String(m.name || '').replace(/^models\//i, '').trim();
        const display = String(m.displayName || '').trim();
        return { id, label: display && display !== id ? `${display} (${id})` : id };
      })
      .filter((m) => m.id && !/embedding|aqa|imagen|veo|tts/i.test(m.id));
    models.sort((a, b) => b.id.localeCompare(a.id));
    return models;
  }

  if (provider === 'openai' || provider === 'openai_compat') {
    const root = provider === 'openai'
      ? 'https://api.openai.com/v1'
      : (await resolveSafeBaseUrl(baseUrl, lookupImpl)).url;
    if (!root) {
      const err = new Error('AI_BASE_URL_REQUIRED');
      err.code = 'AI_BASE_URL_REQUIRED';
      throw err;
    }
    const endpointRoot = root.replace(/\/chat\/completions$/i, '');
    const headers = {};
    if (key) headers.Authorization = `Bearer ${key}`;
    const data = await fetchJson(`${endpointRoot}/models`, { method: 'GET', headers }, fetchImpl, signal);
    const rawList = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
    let models = rawList
      .map((m) => {
        const id = String(m?.id || m?.name || '').trim();
        const display = String(m?.name && m?.id && m.name !== m.id ? m.name : '').trim();
        return { id, label: display ? `${display} (${id})` : id };
      })
      .filter((m) => m.id);
    if (provider === 'openai') {
      models = models.filter((m) => /^(gpt-|o[1-9]|chatgpt-)/i.test(m.id) && !/realtime|audio|transcribe|tts|search-api/i.test(m.id));
    }
    models.sort((a, b) => a.id.localeCompare(b.id));
    return models.slice(0, 150);
  }

  if (provider === 'anthropic') {
    const data = await fetchJson('https://api.anthropic.com/v1/models?limit=100', {
      method: 'GET',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
    }, fetchImpl, signal);
    return (Array.isArray(data?.data) ? data.data : [])
      .map((m) => {
        const id = String(m?.id || '').trim();
        const display = String(m?.display_name || '').trim();
        return { id, label: display && display !== id ? `${display} (${id})` : id };
      })
      .filter((m) => m.id);
  }

  const err = new Error('AI_PROVIDER_UNSUPPORTED');
  err.code = 'AI_PROVIDER_UNSUPPORTED';
  throw err;
}
