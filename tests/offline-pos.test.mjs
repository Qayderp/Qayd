// اختبارات آلية تفصيلية لـ PWA وطابور العمل دون إنترنت لنقطة البيع (الدفعة 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import {
  createMemoryQueueStore,
  createMemoryCatalogStore,
  enqueueOfflineSale,
  listOfflineSales,
  removeOfflineSale,
  syncOfflineQueue,
  saveCachedCatalog,
  loadCachedCatalog,
  buildProvisionalReceipt,
  mergeCachedCatalog,
} from '../frontend/app/js/lib/offline-pos.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Offline POS: enqueueOfflineSale prevents duplicate operationId and preserves FIFO order', async () => {
  const store = createMemoryQueueStore();

  const first = await enqueueOfflineSale({
    operationId: 'op-1111',
    path: '/api/v2/pos/commands/pos.checkout',
    payload: { shift: 's1', pay: { cash: 25.5 } },
    occurredAt: '2026-06-01T10:00:00.000Z',
    summary: { total: 25.5, lines: 2 },
  }, store);

  // محاولة إضافة نفس المعرّف مجدداً يجب ألا تخلق فاتورة مكررة
  const dup = await enqueueOfflineSale({
    operationId: 'op-1111',
    path: '/api/v2/pos/commands/pos.checkout',
    payload: { shift: 's1', pay: { cash: 999 } },
    summary: { total: 999, lines: 1 },
  }, store);

  assert.equal(dup.operationId, first.operationId);
  assert.equal(dup.payload.pay.cash, 25.5);

  await new Promise((r) => setTimeout(r, 5));
  await enqueueOfflineSale({
    operationId: 'op-2222',
    path: '/api/v2/pos/commands/pos.checkout',
    payload: { shift: 's1', pay: { card: 40.0 } },
    occurredAt: '2026-06-01T10:02:00.000Z',
    summary: { total: 40.0, lines: 3 },
  }, store);

  const list = await listOfflineSales(store);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((x) => x.operationId), ['op-1111', 'op-2222']);
  assert.equal(list[0].status, 'pending');
});

test('Offline POS: syncOfflineQueue replays FIFO with exact operationId and resumes after mid-sync network drop', async () => {
  const store = createMemoryQueueStore();
  for (const [id, total] of [['op-A', 10], ['op-B', 20], ['op-C', 30]]) {
    await enqueueOfflineSale({
      operationId: id,
      path: '/api/v2/pos/commands/pos.checkout',
      payload: { shift: 's1', pay: { cash: total } },
      occurredAt: `2026-06-01T11:0${total / 10}:00.000Z`,
      summary: { total, lines: 1 },
    }, store);
    await new Promise((r) => setTimeout(r, 4));
  }

  // المحاولة الأولى: تنجح op-A ثم ينقطع الإنترنت عند op-B
  const sentRound1 = [];
  const stats1 = await syncOfflineQueue({
    store,
    executor: async (item) => {
      sentRound1.push({ id: item.operationId, occurredAt: item.occurredAt });
      if (item.operationId === 'op-A') return { ok: true, result: { id: 'inv-A' } };
      return { ok: false, unknown: true };
    },
  });

  assert.equal(stats1.synced, 1);
  assert.equal(stats1.stoppedOffline, true);
  assert.deepEqual(sentRound1.map((x) => x.id), ['op-A', 'op-B']);

  const remaining1 = await listOfflineSales(store);
  assert.deepEqual(remaining1.map((x) => x.operationId), ['op-B', 'op-C']);
  assert.equal(remaining1[0].status, 'pending');
  assert.equal(remaining1[0].attempts, 1);

  // المحاولة الثانية بعد عودة الإنترنت: تُكمل op-B ثم op-C بدون إعادة op-A
  const sentRound2 = [];
  const stats2 = await syncOfflineQueue({
    store,
    executor: async (item) => {
      sentRound2.push(item.operationId);
      return { ok: true, result: { id: `inv-${item.operationId}` } };
    },
  });

  assert.equal(stats2.synced, 2);
  assert.equal(stats2.stoppedOffline, false);
  assert.deepEqual(sentRound2, ['op-B', 'op-C']);
  assert.equal((await listOfflineSales(store)).length, 0);
});

test('Offline POS: business rejection marks needs_review without blocking later sales or deleting item', async () => {
  const store = createMemoryQueueStore();
  await enqueueOfflineSale({ operationId: 'op-bad', path: '/p', payload: { x: 1 }, summary: { total: 15 } }, store);
  await new Promise((r) => setTimeout(r, 4));
  await enqueueOfflineSale({ operationId: 'op-good', path: '/p', payload: { x: 2 }, summary: { total: 25 } }, store);

  const stats = await syncOfflineQueue({
    store,
    executor: async (item) => {
      if (item.operationId === 'op-bad') {
        return { ok: false, unknown: false, error: { code: 'OUT_OF_STOCK', message: 'الرصيد غير كافٍ للصنف' } };
      }
      return { ok: true, result: { id: 'inv-good' } };
    },
  });

  assert.equal(stats.synced, 1);
  assert.equal(stats.needsReview, 1);

  const left = await listOfflineSales(store);
  assert.equal(left.length, 1);
  assert.equal(left[0].operationId, 'op-bad');
  assert.equal(left[0].status, 'needs_review');
  assert.equal(left[0].lastError, 'الرصيد غير كافٍ للصنف');

  // المزامنة التلقائية (includeReview=false) تتخطى needs_review
  let autoCalls = 0;
  const autoStats = await syncOfflineQueue({
    store,
    includeReview: false,
    executor: async () => { autoCalls += 1; return { ok: true }; },
  });
  assert.equal(autoCalls, 0);
  assert.equal(autoStats.total, 0);

  // المزامنة اليدوية (includeReview=true) تعيد المحاولة، والحذف اليدوي يزيلها
  let manualCalls = 0;
  await syncOfflineQueue({
    store,
    includeReview: true,
    executor: async () => { manualCalls += 1; return { ok: false, unknown: false, error: { message: 'still invalid' } }; },
  });
  assert.equal(manualCalls, 1);

  await removeOfflineSale('op-bad', store);
  assert.equal((await listOfflineSales(store)).length, 0);
});

test('PWA contract: manifest.json, SVG icon, Network-First sw.js, _headers, index.html, and api.js operationId', () => {
  const manifestPath = path.join(ROOT, 'frontend/app/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.lang, 'ar');
  assert.equal(manifest.dir, 'rtl');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);
  assert.equal(manifest.icons[0].src, '/icons/qayd-icon.svg');

  const iconPath = path.join(ROOT, 'frontend/app/icons/qayd-icon.svg');
  assert.ok(fs.existsSync(iconPath), 'qayd-icon.svg must exist');
  assert.ok(fs.readFileSync(iconPath, 'utf8').includes('<svg'));

  const swSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/sw.js'), 'utf8');
  assert.ok(swSrc.includes("url.pathname.startsWith('/api/')"), 'sw.js must never cache /api/');
  assert.ok(swSrc.includes("url.pathname === '/sw.js'"), 'sw.js must bypass /sw.js');

  const headersSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/_headers'), 'utf8');
  assert.ok(headersSrc.includes('/sw.js') && headersSrc.includes('no-cache, no-store, must-revalidate'));

  const htmlSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/index.html'), 'utf8');
  assert.ok(htmlSrc.includes('href="/manifest.json"'));
  assert.ok(htmlSrc.includes('href="/icons/qayd-icon.svg"'));

  const apiSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/api.js'), 'utf8');
  assert.ok(apiSrc.includes('operationId } = {}'), 'api.js command() must accept explicit operationId');
});

test('Offline POS: generated operationId is strict UUIDv7 (matches PostgreSQL app_private.check_operation_time)', async () => {
  const store = createMemoryQueueStore();
  const entry = await enqueueOfflineSale({
    registerId: 'reg-1',
    shiftId: 'shift-1',
    path: '/api/v2/pos/commands/pos.checkout',
    payload: { shift: 'shift-1', pay: { cash: 10 } },
    summary: { total: 10, lines: 1 },
  }, store);

  assert.match(
    entry.operationId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    `operationId must be valid UUIDv7, got: ${entry.operationId}`,
  );
  // التحقق المطابق تماماً لشرط PostgreSQL: substr(id, 15, 1) = '7' (1-indexed -> index 14)
  assert.equal(entry.operationId[14], '7');
});

test('Offline POS: registerId isolates queues across different registers on the same browser', async () => {
  const store = createMemoryQueueStore();
  await enqueueOfflineSale({ registerId: 'reg-A', path: '/p', payload: { a: 1 }, summary: { total: 10 } }, store);
  await enqueueOfflineSale({ registerId: 'reg-B', path: '/p', payload: { b: 2 }, summary: { total: 20 } }, store);

  const listA = await listOfflineSales(store, { registerId: 'reg-A' });
  const listB = await listOfflineSales(store, { registerId: 'reg-B' });
  assert.equal(listA.length, 1);
  assert.equal(listB.length, 1);
  assert.equal(listA[0].registerId, 'reg-A');
  assert.equal(listB[0].registerId, 'reg-B');

  const syncedA = [];
  await syncOfflineQueue({
    store,
    registerId: 'reg-A',
    executor: async (item) => { syncedA.push(item.registerId); return { ok: true }; },
  });
  assert.deepEqual(syncedA, ['reg-A']);
  assert.equal((await listOfflineSales(store, { registerId: 'reg-A' })).length, 0);
  assert.equal((await listOfflineSales(store, { registerId: 'reg-B' })).length, 1);
});

test('Offline POS contract: store_credit guard, manual l.price, closeShift guard, and 502/503/504 outage handling', () => {
  const posSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/pages/pos.js'), 'utf8');
  const apiSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/api.js'), 'utf8');
  assert.ok(posSrc.includes('!(legs.credit > 0) && !(legs.store_credit > 0)'), 'store_credit must be blocked offline');
  assert.ok(posSrc.includes('l.price !== undefined ? r3(Number(l.price))'), 'buildOfflineQuote must respect manual l.price');
  assert.ok(posSrc.includes('فاتورة غير متزامنة في الطابور المحلي'), 'closeShift must block while queue non-empty');
  assert.ok(posSrc.includes('saveCachedPosSession') && posSrc.includes('loadCachedPosSession'), 'enter() must support cold offline reload');
  assert.ok(apiSrc.includes('res.status === 502 || res.status === 503 || res.status === 504'), 'api.js must treat 502/503/504 as unknown');
  const devSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/pos-device.js'), 'utf8');
  assert.ok(devSrc.includes('loadCachedDeviceMe') && devSrc.includes('saveCachedDeviceMe'), 'pos-device.js must support cold offline reload for enrolled device');
  assert.ok(posSrc.includes("res?.error?.code === 'PIN_REQUIRED'"), 'syncOffline must pause cleanly on PIN_REQUIRED');
});

test('PWA Pro: IndexedDB catalog cache stores and loads 5,000+ items without 300-row truncation', async () => {
  const catStore = createMemoryCatalogStore();
  const bigCatalog = Array.from({ length: 5000 }, (_, i) => ({
    product_id: `p-${i}`,
    variant_id: `v-${i}`,
    product_name: `صنف تجريبي ${i}`,
    base_unit: 'قطعة',
    price: 12.5,
    barcode: `620000${String(i).padStart(6, '0')}`,
  }));

  await saveCachedCatalog('reg-big', bigCatalog, catStore);
  const loaded = await loadCachedCatalog('reg-big', catStore);
  assert.equal(loaded.length, 5000);
  assert.equal(loaded[4999].barcode, '620000004999');
});

test('PWA Pro: buildProvisionalReceipt produces accurate OFF-xxxxxx 3-decimal receipt with change and notice', () => {
  const infoMap = new Map([
    ['v-1', { name: 'زيت زيتون ليبي', label: '1 لتر', base: 'قطعة', price: 25.5 }],
  ]);
  const rc = buildProvisionalReceipt({
    localNo: 'OFF-123456',
    occurredAt: '2026-06-01T12:00:00.000Z',
    cartLines: [{ variant: 'v-1', unit: 'قطعة', qty: 2, discount: 1.0 }],
    quote: { subtotal: 50.0, discount: 0, total: 50.0, lines: [{ price: 25.5, total: 50.0 }] },
    legs: { cash: 40.0, card: 20.0 },
    infoMap,
    store: { name: 'سوبرماركت قيد', receiptWidth: '80mm' },
    registerName: 'نقطة 1',
    cashier: 'أحمد',
  });

  assert.equal(rc.provisional, true);
  assert.equal(rc.status, 'provisional');
  assert.equal(rc.number, 'OFF-123456');
  assert.equal(rc.total, 50.0);
  assert.equal(rc.tendered, 40.0);
  assert.equal(rc.change, 10.0);
  assert.deepEqual(rc.payments, [{ method: 'cash', amount: 30.0 }, { method: 'card', amount: 20.0 }]);
  assert.ok(rc.store.footer.includes('إيصال مبدئي — قيد المزامنة'));

  const sdSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/sales-doc.js'), 'utf8');
  assert.ok(sdSrc.includes('إيصال مبدئي — قيد المزامنة'));
});

test('PWA Pro 15C: mergeCachedCatalog deduplicates by variant_id, updates prices, and keeps prior items', async () => {
  const catStore = createMemoryCatalogStore();
  await saveCachedCatalog('reg-m', [
    { variant_id: 'v-1', product_name: 'صنف 1', price: 10, on_hand: 5 },
    { variant_id: 'v-2', product_name: 'صنف 2', price: 20, on_hand: 8 },
  ], catStore);

  const merged = await mergeCachedCatalog('reg-m', [
    { variant_id: 'v-2', product_name: 'صنف 2', price: 22.5, on_hand: 7 },
    { variant_id: 'v-3', product_name: 'صنف 3 (من البحث)', price: 35, on_hand: 12 },
  ], catStore);

  assert.equal(merged.length, 3);
  const byId = new Map(merged.map((x) => [x.variant_id, x]));
  assert.equal(byId.get('v-1').price, 10);
  assert.equal(byId.get('v-2').price, 22.5);
  assert.equal(byId.get('v-3').product_name, 'صنف 3 (من البحث)');
});

test('PWA Pro 15C contract: 0162_pos_catalog_paging.sql, router.js limit/offset+next, and pos.js background sync', () => {
  const sql = fs.readFileSync(path.join(ROOT, 'database/v2/migrations/0162_pos_catalog_paging.sql'), 'utf8');
  assert.ok(sql.includes('p_offset integer DEFAULT 0'));
  assert.ok(sql.includes('LIMIT p_limit OFFSET p_offset'));
  assert.ok(sql.includes('GRANT EXECUTE ON FUNCTION app.pos_catalog(text, uuid, integer, integer) TO qayd_app'));

  const routerSrc = fs.readFileSync(path.join(ROOT, 'server/v2/http/router.js'), 'utf8');
  assert.ok(routerSrc.includes('app.pos_catalog($1, NULL, $2, $3)'));
  assert.ok(routerSrc.includes('next: rows.length === limit ? offset + rows.length : null'));

  const posSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/pages/pos.js'), 'utf8');
  assert.ok(posSrc.includes('syncFullCatalogInBackground'));
  assert.ok(sql.includes('SET LOCAL ROLE qayd_owner;'), '0162 must start with SET LOCAL ROLE qayd_owner;');
  assert.ok(posSrc.includes('mergeCachedCatalog(this.me?.registerId, rows)'));
  assert.ok(posSrc.includes('this.st.online = true;'), 'pos.js must set st.online = true on successful reads');
  assert.ok(posSrc.includes('this.st.rows = this.catalogIndex.search(q, 200);'), 'pos.js must preserve local search results when offline');
});

test('PWA Pro 15C resilience: preserves prior cached pages (>500) during partial sync and flips st.online=false on catalog network outage', () => {
  const posSrc = fs.readFileSync(path.join(ROOT, 'frontend/app/js/pages/pos.js'), 'utf8');
  assert.ok(posSrc.includes('if (res.next != null)'), 'loadCatalog must branch on res.next != null before writing cache');
  assert.ok(posSrc.includes('const prevCached = await loadCachedCatalog(this.me?.registerId)'), 'loadCatalog must preserve previously cached pages when res.next != null');
  assert.ok(posSrc.includes('this.syncFullCatalogInBackground(res.next, rows)'), 'syncFullCatalogInBackground must receive initialRows to build atomic final snapshot');
  assert.ok(posSrc.includes('if (isOutage && this.st.online)'), 'loadCatalog catch must flip st.online = false on network outage');
  assert.ok(posSrc.includes('this.st.online = false;\n        if (this.topEl) this.paintTop();'), 'loadCatalog catch must repaint top bar when going offline');
});
