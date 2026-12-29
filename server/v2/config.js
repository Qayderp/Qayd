// إعداد v2 من البيئة فقط. سر ناقص أو قصير ⇒ لا إقلاع (R3-02 §12).
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import path from 'node:path';

const secret = (name, value, exact) => {
  const buf = Buffer.from(String(value || ''), 'base64');
  if (exact ? buf.length !== 32 : buf.length < 32) throw new Error(`CONFIG_SECRET: ${name}`);
  return buf;
};

function keyring(env, prefix, exact) {
  const keys = new Map();
  for (const [k, v] of Object.entries(env)) {
    const m = new RegExp(`^${prefix}_([1-9][0-9]{0,3})$`).exec(k);
    if (m) keys.set(Number(m[1]), secret(k, v, exact));
  }
  if (keys.size === 0) throw new Error(`CONFIG_SECRET: ${prefix}_<kid>`);
  return { keys, current: Math.max(...keys.keys()) };
}

const integer = (name, value, fallback, min, max) => {
  const n = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`CONFIG_VALUE: ${name}`);
  return n;
};

function loadSupabaseStorage(env) {
  const url = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) return null;
  if (!/^https:\/\//i.test(url)) throw new Error('CONFIG_VALUE: SUPABASE_URL');
  const bucket = String(env.QAYD_MEDIA_BUCKET || 'qayd-media').trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(bucket)) throw new Error('CONFIG_VALUE: QAYD_MEDIA_BUCKET');
  return { url, serviceKey, bucket };
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {{ argon2Impl?: ((params: { message: Uint8Array | string, nonce: Uint8Array, memory: number, passes: number, parallelism: number, tagLength?: number, secret?: Uint8Array }) => Uint8Array | Promise<Uint8Array>) | null }} [opts]
 */
export function loadConfig(env, { argon2Impl = null } = {}) {
  if (!argon2Impl && typeof crypto.argon2 !== 'function') {
    throw new Error('CONFIG_RUNTIME: Node with crypto.argon2 is required');
  }
  const origin = new URL(env.QAYD_ORIGIN || 'about:blank').origin;
  if (!/^https?:\/\//.test(origin) || origin !== env.QAYD_ORIGIN) throw new Error('CONFIG_VALUE: QAYD_ORIGIN');
  const hmacKey = secret('QAYD_HMAC_KEY', env.QAYD_HMAC_KEY);
  const peppers = keyring(env, 'QAYD_PEPPER');
  const mfaKeys = keyring(env, 'QAYD_MFA_KEY', true);
  const hasAiKeys = Object.keys(env).some((k) => /^QAYD_AI_KEY_([1-9][0-9]{0,3})$/.test(k));
  const aiKeys = hasAiKeys ? keyring(env, 'QAYD_AI_KEY', true) : mfaKeys;
  const proxySecret = String(env.QAYD_PROXY_SECRET || '').trim() || null;
  const cronSecret = String(env.QAYD_CRON_SECRET || '').trim() || null;
  return {
    origin,
    hmacKey,
    peppers,
    mfaKeys,
    aiKeys,
    trustedProxies: integer('TRUSTED_PROXY_COUNT', env.TRUSTED_PROXY_COUNT, 0, 0, 5),
    port: integer('QAYD_PORT', env.QAYD_PORT, 8090, 0, 65535),
    argon2: { memory: 19456, passes: 2, parallelism: 1 },
    argon2Impl,
    kdfConcurrency: integer('QAYD_KDF_CONCURRENCY', env.QAYD_KDF_CONCURRENCY, 1, 1, 16),
    kdfQueue: integer('QAYD_KDF_QUEUE', env.QAYD_KDF_QUEUE, 50, 1, 1000),
    mediaDir: path.resolve(env.QAYD_MEDIA_DIR || 'data/media'),
    supabaseStorage: loadSupabaseStorage(env),
    proxySecret,
    cronSecret,
  };
}
