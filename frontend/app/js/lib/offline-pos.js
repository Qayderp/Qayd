// محرك طابور نقطة البيع دون إنترنت (Offline POS Queue — IndexedDB) — الدفعة 15.
// يحفظ فواتير البيع السريع محلياً عند انقطاع الإنترنت مع operationId بصيغة UUIDv7 (متوافق مع app_private.check_operation_time)،
// ويعزل الطابور لكل نقطة بيع (registerId)، ويزامنه تلقائياً بترتيب FIFO فور عودة الاتصال عبر app.run_command (Idempotent).
import { newOperationId } from '../api.js';

const DB_NAME = 'qayd_offline_pos_v1';
const DB_VERSION = 1;
const STORE_NAME = 'queue';

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const st = db.createObjectStore(STORE_NAME, { keyPath: 'operationId' });
        st.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

/** مخزن ذاكرة احتياطي يُستخدم في اختبارات Node الآلية أو عند تعذر IndexedDB */
export function createMemoryQueueStore() {
  const map = new Map();
  return {
    async put(item) { map.set(item.operationId, { ...item }); },
    async getAll() { return Array.from(map.values()).sort((a, b) => a.createdAt - b.createdAt); },
    async delete(id) { map.delete(id); },
    async clear() { map.clear(); },
  };
}

const idbStore = {
  async put(item) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(item);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  },
  async getAll() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        db.close();
        const rows = Array.isArray(req.result) ? req.result : [];
        rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        resolve(rows);
      };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  },
  async delete(operationId) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(operationId);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  },
  async clear() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  },
};

function resolveStore(store) {
  return store || idbStore;
}

/** يولّد معرّف عملية UUIDv7 صالحاً لـ PostgreSQL (app_private.check_operation_time). */
export function generateOfflineOpId(at = Date.now()) {
  return newOperationId(at);
}

/**
 * إضافة فاتورة بيع معلّقة إلى الطابور المحلي (تمنع التكرار بنفس operationId وتعزلها حسب registerId).
 */
export async function enqueueOfflineSale({
  operationId,
  registerId = null,
  shiftId = null,
  path,
  payload,
  occurredAt = new Date().toISOString(),
  summary = {},
}, store = null) {
  const s = resolveStore(store);
  const opId = operationId || generateOfflineOpId();
  const existing = (await s.getAll()).find((x) => x.operationId === opId);
  if (existing) return existing;

  const entry = {
    operationId: opId,
    registerId,
    shiftId,
    localNo: `OFF-${String(Date.now()).slice(-6)}`,
    path,
    payload,
    occurredAt,
    summary,
    status: 'pending', // 'pending' | 'needs_review'
    attempts: 0,
    lastError: null,
    createdAt: Date.now(),
  };
  await s.put(entry);
  return entry;
}

export async function listOfflineSales(store = null, { registerId = null } = {}) {
  try {
    const rows = await resolveStore(store).getAll();
    if (!registerId) return rows;
    return rows.filter((x) => !x.registerId || x.registerId === registerId);
  } catch {
    return [];
  }
}

export async function removeOfflineSale(operationId, store = null) {
  await resolveStore(store).delete(operationId);
}

/**
 * مزامنة الطابور بترتيب FIFO صارم مع تمرير نفس operationId (UUIDv7) وoccurredAt لمنع أي تكرار.
 * - عند نجاح الطلب: يُحذف من الطابور.
 * - عند انقطاع الشبكة مجدداً (unknown: true): تتوقف المزامنة فوراً مع إبقاء العنصر pending.
 * - عند رفض منطقي من الخادم (مثلاً تغيّر السعر أو نقص الرصيد): يُوسم بـ needs_review دون حذفه.
 */
export async function syncOfflineQueue({ executor, includeReview = false, registerId = null, onProgress = null, store = null } = {}) {
  const s = resolveStore(store);
  const all = await listOfflineSales(s, { registerId });
  const targets = all.filter((x) => x.status === 'pending' || (includeReview && x.status === 'needs_review'));
  const stats = { total: targets.length, synced: 0, stoppedOffline: false, needsReview: 0 };

  for (const item of targets) {
    let res;
    try {
      res = await executor(item);
    } catch {
      res = { ok: false, unknown: true };
    }

    if (res?.ok) {
      await s.delete(item.operationId);
      stats.synced += 1;
      onProgress?.({ item, outcome: 'synced', stats });
      continue;
    }

    if (res?.unknown) {
      item.attempts = (item.attempts || 0) + 1;
      item.status = 'pending';
      await s.put(item);
      stats.stoppedOffline = true;
      onProgress?.({ item, outcome: 'offline', stats });
      break;
    }

    item.attempts = (item.attempts || 0) + 1;
    item.status = 'needs_review';
    item.lastError = res?.error?.message || res?.message || 'رفض الخادم الفاتورة؛ راجعها قبل إعادة المحاولة';
    await s.put(item);
    stats.needsReview += 1;
    onProgress?.({ item, outcome: 'needs_review', stats });
  }

  return stats;
}

/** حفظ واستعادة الكتالوج محلياً لتفادي فراغ شاشة الكاشير عند التحديث دون إنترنت */
export function saveCachedCatalog(registerId, rows) {
  if (!registerId || !Array.isArray(rows)) return;
  try {
    localStorage.setItem(`qayd.pos.catalog.v1:${registerId}`, JSON.stringify(rows.slice(0, 300)));
  } catch { /* ignore quota */ }
}

export function loadCachedCatalog(registerId) {
  if (!registerId) return [];
  try {
    const raw = localStorage.getItem(`qayd.pos.catalog.v1:${registerId}`);
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** حفظ واستعادة لقطة إعدادات ووردية نقطة البيع لدعم التحديث دون إنترنت بعد دخول المشغّل */
export function saveCachedPosSession(registerId, snapshot) {
  if (!registerId || !snapshot) return;
  try {
    localStorage.setItem(`qayd.pos.session.v1:${registerId}`, JSON.stringify({ ...snapshot, savedAt: Date.now() }));
  } catch { /* ignore quota */ }
}

export function loadCachedPosSession(registerId) {
  if (!registerId) return null;
  try {
    const raw = localStorage.getItem(`qayd.pos.session.v1:${registerId}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
