// مفتاح الجهاز (ECDSA P-256، WebCrypto) ورمز التسجيل (R2-06 §5، R3-05 §3–4). بلا تبعية.
import { Buffer } from 'node:buffer';
import { keyed, sha256 } from '../auth/tokens.js';

// بلا I وO و0 و1: يُكتب من الشاشة بلا لبس. 12 حرفاً = 60 بت.
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** حتمي من (المفتاح، الشركة، معرّف العملية): إعادة الأمر بالمعرّف نفسه تعيد الرمز نفسه، ولا يُخزَّن الرمز. */
export function enrollmentCode(hmacKey, companyId, operationId) {
  let n = keyed(hmacKey, 'device-enroll', `${companyId}:${operationId}`).readBigUInt64BE(0) >> 4n;
  let out = '';
  for (let i = 0; i < 12; i += 1) {
    out = CODE_ALPHABET[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

export const formatCode = (code) => code.match(/.{4}/g).join('-');

/** ما يكتبه الإنسان: مسافات وشرطات وحالة أحرف مقبولة. */
export function normalizeCode(text) {
  if (typeof text !== 'string' || text.length > 40) return null;
  const s = text.toUpperCase().replace(/[\s-]/g, '');
  return /^[A-HJ-NP-Z2-9]{12}$/.test(s) ? s : null;
}

export const codeHash = (code) => sha256(Buffer.from(`device-code\0${code}`, 'utf8'));

// ترويسة SPKI DER الثابتة لمفتاح ECDSA P-256 غير مضغوط (27 بايتاً + 64 بايتاً X||Y = 91 بايتاً).
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');

/** SPKI DER لـ P-256 غير مضغوط (91 بايتاً) أو null — متوافق مع Node 24 وDeno/Supabase Edge عبر WebCrypto. */
export async function publicKeyDer(text) {
  if (typeof text !== 'string' || text.length > 200) return null;
  const buf = Buffer.from(text, 'base64');
  if (buf.length !== 91 || buf.toString('base64') !== text) return null;
  if (!buf.subarray(0, P256_SPKI_PREFIX.length).equals(P256_SPKI_PREFIX)) return null;
  try {
    await globalThis.crypto.subtle.importKey('spki', buf, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return buf;
  } catch {
    return null;
  }
}

export const fingerprint = (der) => sha256(der).subarray(0, 8).toString('hex');

/** النص الموقّع: الشركة والجهاز والتحدي معاً، فلا يُنقل توقيع إلى جهاز أو شركة أخرى. */
export const signedMessage = (companyId, deviceId, nonce) => Buffer.from(`qayd-device-v1|${companyId}|${deviceId}|${nonce.toString('base64url')}`, 'utf8');

/** توقيع WebCrypto (IEEE P1363، 64 بايتاً) — يعمل بنفس التوافق على Node 24 وDeno/Supabase Edge. */
export async function verifyDevice(der, message, signature) {
  if (!der || der.length !== 91 || !signature || signature.length !== 64) return false;
  try {
    const key = await globalThis.crypto.subtle.importKey('spki', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await globalThis.crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, message);
  } catch {
    return false;
  }
}
