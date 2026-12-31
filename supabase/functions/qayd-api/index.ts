// نقطة دخول قيد V2 على Supabase Edge Functions (Deno — مجاني بدون Docker وبدون بطاقة).
// يُحافظ على توافق Argon2id بنسبة 100% مع خادم Node 24 عبر @noble/hashes/argon2 (RFC 9106).
import './polyfills.ts';
import pg from 'pg';
import { argon2id } from '@noble/hashes/argon2';
import { loadConfig } from '@qayd/v2/config.js';
import { createFetchAdapter } from '@qayd/v2/http/fetch-adapter.js';
import { Worker } from '@qayd/v2/worker/worker.js';

interface Argon2Params {
  message: Uint8Array | string;
  nonce: Uint8Array;
  memory: number;
  passes: number;
  parallelism: number;
  tagLength?: number;
  secret?: Uint8Array;
}

const env = Deno.env.toObject();

const nobleArgon2Impl = ({ message, nonce, memory, passes, parallelism, tagLength, secret }: Argon2Params): Uint8Array => {
  const msg = message instanceof Uint8Array ? message : new TextEncoder().encode(String(message));
  const salt = nonce instanceof Uint8Array ? nonce : new Uint8Array(nonce);
  const key = secret ? (secret instanceof Uint8Array ? secret : new Uint8Array(secret)) : undefined;
  return argon2id(msg, salt, { m: memory, t: passes, p: parallelism, dkLen: tagLength || 32, personalization: undefined, key });
};

const config = loadConfig(env, { argon2Impl: nobleArgon2Impl });
const log = (entry: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));

const dbAppUrl = env.QAYD_DB_APP_URL || env.SUPABASE_DB_APP_URL;
const dbWorkerUrl = env.QAYD_DB_WORKER_URL || env.SUPABASE_DB_WORKER_URL;

if (!dbAppUrl) throw new Error('CONFIG_MISSING: QAYD_DB_APP_URL');
if (!env.QAYD_PROXY_SECRET) throw new Error('CONFIG_MISSING: QAYD_PROXY_SECRET');

const sslConfig = env.SUPABASE_DB_CA_CERT
  ? { ca: env.SUPABASE_DB_CA_CERT, rejectUnauthorized: true }
  : { rejectUnauthorized: false };

const pool = new pg.Pool({
  connectionString: dbAppUrl,
  ssl: sslConfig,
  max: 6,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 20000,
});
pool.on('error', (err: Error & { code?: string }) => log({ level: 'error', event: 'pool', code: err?.code }));

const workerPool = dbWorkerUrl
  ? new pg.Pool({
    connectionString: dbWorkerUrl,
    ssl: sslConfig,
    max: 2,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 20000,
  })
  : null;
if (workerPool) {
  workerPool.on('error', (err: Error & { code?: string }) => log({ level: 'error', event: 'worker_pool', code: err?.code }));
}

// Supabase Edge Functions تحجب منافذ SMTP 25/587 — نستخدم Resend HTTP API عند ضبط RESEND_API_KEY
const mailer = {
  async send(msg: { to: string; subject: string; text?: string; html?: string }) {
    const apiKey = env.RESEND_API_KEY;
    const from = env.QAYD_MAIL_FROM || 'Qayd <no-reply@qayd.local>';
    if (!apiKey) {
      log({ level: 'info', event: 'mail_skipped_no_provider', to_domain: String(msg.to || '').split('@')[1] || '' });
      return;
    }
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [msg.to], subject: msg.subject, text: msg.text, html: msg.html }),
    });
    if (!res.ok) throw new Error(`MAIL_HTTP_${res.status}`);
  },
};

const worker = workerPool
  ? new Worker({
    pool: workerPool,
    origin: config.origin,
    mailer,
    log,
    fxFeed: { apiKey: env.DINARIX_API_KEY },
  })
  : null;

const { handleRequest } = createFetchAdapter({ pool, config, worker, log });

Deno.serve((request: Request) => handleRequest(request));
