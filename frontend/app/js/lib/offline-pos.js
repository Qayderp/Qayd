// محرك طابور نقطة البيع والكتالوج دون إنترنت (PWA Pro — IndexedDB v2) — الدفعتان 15 و15B.
// يحفظ فواتير البيع السريع محلياً بـ operationId بصيغة UUIDv7 (متوافق مع app_private.check_operation_time)،
// ويخزّن الكتالوج الكامل (آلاف الأصناف) في IndexedDB بدلاً من localStorage، ويبني إيصالاً مبدئياً OFF-xxxxxx.
import { newOperationId } from '../api.js';

const DB_NAME = 'qayd_offline_pos_v1';
const DB_VERSION = 2;
const STORE_NAME = 'queue';
const CATALOG_STORE = 'catalog';

const r3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;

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
      if (!db.objectStoreNames.contains(CATALOG_STORE)) {
        db.createObjectStore(CATALOG_STORE, { keyPath: 'registerId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

/** مخزن ذاكرة احتياطي للطابور (يُستخدم في اختبارات Node الآلية) */
export function createMemoryQueueStore() {
  const map = new Map();
  return {
    async put(item) { map.set(item.operationId, { ...item }); },
    async getAll() { return Array.from(map.values()).sort((a, b) => a.createdAt - b.createdAt); },
    async delete(id) { map.delete(id); },
    async clear() { map.clear(); },
  };
}

/** مخزن ذاكرة احتياطي للكتالوج (يُستخدم في اختبارات Node الآلية) */
export function createMemoryCatalogStore() {
  const map = new Map();
  return {
    async put(rec) { map.set(rec.registerId, { ...rec }); },
    async get(registerId) { return map.get(registerId) || null; },
    async delete(registerId) { map.delete(registerId); },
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

const idbCatalogStore = {
  async put(rec) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CATALOG_STORE, 'readwrite');
      tx.objectStore(CATALOG_STORE).put(rec);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  },
  async get(registerId) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CATALOG_STORE, 'readonly');
      const req = tx.objectStore(CATALOG_STORE).get(registerId);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(req.error); };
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
  receipt = null,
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
    receipt,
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

/** تحديث كائن الإيصال المبدئي على سجل محفوظ (لربط الرقم المحلي OFF-xxxxxx به). */
export async function updateOfflineSaleReceipt(operationId, receipt, store = null) {
  const s = resolveStore(store);
  const cur = (await s.getAll()).find((x) => x.operationId === operationId);
  if (!cur) return null;
  cur.receipt = receipt;
  await s.put(cur);
  return cur;
}

/**
 * يبني كائن إيصال مبدئي متوافق مع printSale() لطباعته فوراً للزبون برقم OFF-xxxxxx
 * مع علامة «إيصال مبدئي — قيد المزامنة» وتفاصيل الأصناف والمدفوع والباقي.
 */
export function buildProvisionalReceipt({
  localNo,
  occurredAt = new Date().toISOString(),
  cartLines = [],
  quote = null,
  legs = {},
  infoMap = null,
  store = {},
  registerName = '',
  cashier = '',
  customerName = null,
} = {}) {
  const qLines = quote?.lines || [];
  const lines = cartLines.map((l, i) => {
    const ql = qLines[i] || {};
    const info = infoMap?.get ? infoMap.get(l.variant) : null;
    const qty = r3(l.qty);
    const price = r3(ql.price ?? l.price ?? info?.price ?? 0);
    const net = r3(ql.total ?? Math.max(0, qty * price - Number(l.discount || 0)));
    return {
      name: info?.name || l.name || 'صنف',
      label: info?.label || l.label || '',
      unit: l.unit || info?.base || '',
      qty,
      price,
      net,
    };
  });

  const subtotal = r3(quote?.subtotal ?? lines.reduce((s, x) => s + x.net, 0));
  const total = r3(quote?.total ?? subtotal);
  const discount = r3(Math.max(0, subtotal - total));
  const card = r3(legs.card || 0);
  const tendered = r3(legs.cash || 0);
  const cashDue = r3(Math.max(0, total - card));
  const cashApplied = r3(Math.min(tendered, cashDue));
  const change = r3(Math.max(0, tendered - cashDue));

  const payments = [];
  if (cashApplied > 0) payments.push({ method: 'cash', amount: cashApplied });
  if (card > 0) payments.push({ method: 'card', amount: card });

  const baseFooter = store.footer ? `${store.footer} · ` : '';
  return {
    status: 'provisional',
    provisional: true,
    number: localNo || `OFF-${String(Date.now()).slice(-6)}`,
    date: occurredAt,
    occurredAt,
    registerName,
    cashier,
    customerName: customerName || null,
    lines,
    subtotal,
    discount,
    total,
    payments,
    tendered: tendered > 0 ? tendered : 0,
    change,
    store: {
      name: store.name || 'قيد',
      header: store.header || null,
      footer: `${baseFooter}إيصال مبدئي — قيد المزامنة عند عودة الإنترنت`,
      receiptWidth: store.receiptWidth || '80mm',
      paperSaving: Boolean(store.paperSaving),
      showBarcode: true,
      showQr: false,
    },
  };
}

/**
 * مزامنة الطابور بترتيب FIFO صارم مع تمرير نفس operationId (UUIDv7) وoccurredAt لمنع أي تكرار.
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

/**
 * حفظ الكتالوج الكامل (آلاف الأصناف دون حد 300) في IndexedDB لكل نقطة بيع.
 */
export async function saveCachedCatalog(registerId, rows, catalogStore = null) {
  if (!registerId || !Array.isArray(rows)) return;
  const cs = catalogStore || idbCatalogStore;
  try {
    await cs.put({ registerId, rows, count: rows.length, savedAt: Date.now() });
    // إزالة نسخة localStorage القديمة إن وُجدت لتحرير المساحة
    if (!catalogStore && typeof localStorage !== 'undefined') {
      try { localStorage.removeItem(`qayd.pos.catalog.v1:${registerId}`); } catch { /* ignore */ }
    }
  } catch {
    // احتياطي فقط عند تعذر IndexedDB
    if (!catalogStore && typeof localStorage !== 'undefined') {
      try { localStorage.setItem(`qayd.pos.catalog.v1:${registerId}`, JSON.stringify(rows.slice(0, 300))); } catch { /* ignore */ }
    }
  }
}

/**
 * استعادة الكتالوج الكامل من IndexedDB (مع قراءة النسخة القديمة من localStorage عند الترقية).
 */
export async function loadCachedCatalog(registerId, catalogStore = null) {
  if (!registerId) return [];
  const cs = catalogStore || idbCatalogStore;
  try {
    const rec = await cs.get(registerId);
    if (Array.isArray(rec?.rows) && rec.rows.length > 0) return rec.rows;
  } catch { /* fallback below */ }

  if (!catalogStore && typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(`qayd.pos.catalog.v1:${registerId}`);
      const parsed = JSON.parse(raw || '[]');
      if (Array.isArray(parsed)) return parsed;
    } catch { /* ignore */ }
  }
  return [];
}


/**
 * دمج أصناف جديدة (من نتائج البحث أو الصفحات الخلفية) في كتالوج IndexedDB دون تكرار حسب variant_id.
 */
export async function mergeCachedCatalog(registerId, newRows, catalogStore = null) {
  if (!registerId || !Array.isArray(newRows) || newRows.length === 0) return [];
  const existing = await loadCachedCatalog(registerId, catalogStore);
  const byId = new Map();
  for (const r of existing) {
    if (r?.variant_id) byId.set(r.variant_id, r);
  }
  for (const r of newRows) {
    if (r?.variant_id) byId.set(r.variant_id, r);
  }
  const merged = Array.from(byId.values());
  await saveCachedCatalog(registerId, merged, catalogStore);
  return merged;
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
