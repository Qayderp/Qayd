import assert from 'node:assert/strict';
import pg from 'pg';
import { startStack, seedDemo, newOperationId } from '../../scripts/v2-stack.mjs';

const stack = await startStack({ port: 0, dbPrefix: 'storeb1' });
const pool = new pg.Pool({ host: '127.0.0.1', port: stack.cluster.port, user: 'qayd_app', database: 'qayd_v2_dev' });

try {
  const demo = await seedDemo(stack);
  const co = demo.companyId;
  const cookie = demo.owner.cookie;
  const brs = await stack.req('GET', `/api/v2/companies/${co}/branches`, { cookie });
  const whs = await stack.req('GET', `/api/v2/companies/${co}/warehouses`, { cookie });
  const br = demo.branchId || brs.body.items[0].id;
  const wh = demo.warehouseId || whs.body.items[0].id;

  const runCmd = (type, payload) => stack.req('POST', `/api/v2/companies/${co}/commands/${type}`, {
    cookie,
    body: { operationId: newOperationId(), version: 1, payload },
  });

  // 1. Create two products: one to publish, one to stay hidden
  const p1 = await runCmd('catalog.create_product', {
    kind: 'goods', name: 'عباية أوربيت كريب فاخر', unit: 'قطعة', price: 120,
    options: [], variants: [{ values: [] }],
  });
  assert.equal(p1.status, 200, 'create p1: ' + JSON.stringify(p1.body));
  const p2 = await runCmd('catalog.create_product', {
    kind: 'goods', name: 'صنف داخلي مخفي', unit: 'قطعة', price: 50,
    options: [], variants: [{ values: [] }],
  });
  assert.equal(p2.status, 200);

  const item1 = await stack.req('GET', `/api/v2/companies/${co}/items/${(p1.body.result?.id || p1.body.id)}`, { cookie });
  assert.equal(item1.status, 200);
  const v1 = item1.body.variants[0].id;

  // 2. Configure Store settings (review mode)
  const sv = await runCmd('store.save_settings', {
    slug: 'orbit-test',
    enabled: true,
    store_name: 'أوربيت بوتيك — قيد',
    tagline: 'أزياء نسائية فاخرة',
    whatsapp_phone: '0911234567',
    currency_label: 'د.ل',
    branch: br,
    warehouse: wh,
    order_mode: 'review',
    theme_config: { preset: 'runway', accent: '#111827', heroTitle: 'تشكيلة الشتاء' },
  });
  assert.equal(sv.status, 200, 'save_settings: ' + JSON.stringify(sv.body));

  // 3. Publish p1 only
  const sp = await runCmd('store.set_product', {
    product: (p1.body.result?.id || p1.body.id), visible: true, featured: true, sort_order: 1, badge: 'جديد', compare_at_price: 150, description: 'قماش كريب كوري ممتاز',
  });
  assert.equal(sp.status, 200, 'set_product: ' + JSON.stringify(sp.body));

  // 4. Set Tripoli shipping rate = 15 LYD & Promo WELCOME10 = 10%
  const sr = await runCmd('store.set_shipping_rate', { city: 1, fee: 15, eta: '24 ساعة', active: true });
  assert.equal(sr.status, 200, 'shipping: ' + JSON.stringify(sr.body));

  const pr = await runCmd('store.upsert_promo', {
    code: 'WELCOME10', discount_type: 'percent', discount_value: 10, min_order: 50, max_uses: 5, active: true,
  });
  assert.equal(pr.status, 200, 'promo: ' + JSON.stringify(pr.body));

  // 5. Public Storefront Bundle (Zero Cost-Price Leak + only published product)
  const bundle = (await pool.query('SELECT app.get_public_storefront_bundle($1) AS b', ['orbit-test'])).rows[0].b;
  assert.equal(bundle.store.slug, 'orbit-test');
  assert.equal(bundle.products.length, 1, 'Only 1 published product should appear');
  assert.equal(bundle.products[0].id, (p1.body.result?.id || p1.body.id));
  const bStr = JSON.stringify(bundle);
  assert.ok(!bStr.includes('unit_cost') && !bStr.includes('moving_avg_cost') && !bStr.includes('"value"'), 'Zero cost-price leak!');

  // 6. Promo validation
  const pv = (await pool.query('SELECT app.validate_public_promo($1, $2, $3) AS r', ['orbit-test', 'welcome10', 240])).rows[0].r;
  assert.equal(pv.valid, true);
  assert.equal(Number(pv.discount_amount), 24);

  // 7. Public Order in REVIEW mode (tampered client price ignored)
  const ord1 = (await pool.query('SELECT app.create_public_store_order($1, $2::jsonb, $3) AS r', [
    'orbit-test',
    JSON.stringify({
      customer_name: 'فاطمة الليبية',
      customer_phone: '0921112233',
      fulfillment: 'courier',
      city_id: 1,
      area: 'حي الأندلس',
      promo_code: 'WELCOME10',
      items: [{ variant_id: v1, qty: 2, unit_price: 1 }],
    }),
    'iphash-test-1',
  ])).rows[0].r;
  assert.equal(ord1.ok, true);
  assert.equal(ord1.status, 'pending_review');
  assert.equal(ord1.reserved_directly, false);
  assert.equal(Number(ord1.subtotal), 240);
  assert.equal(Number(ord1.discount_amount), 24);
  assert.equal(Number(ord1.delivery_fee), 15);
  assert.equal(Number(ord1.total), 231);

  // 8. Convert review order into real Qayd Reservation (waitlisted if 0 stock, still creates reservation!)
  const conv = await runCmd('store.convert_order', { order: ord1.id });
  assert.equal(conv.status, 200, 'convert_order: ' + JSON.stringify(conv.body));
  assert.ok((conv.body.result?.reservation || conv.body.reservation), 'reservation id returned');

  // 9. Seed stock and switch to AUTO_RESERVE mode, then place 2nd public order
  const stOpen = await runCmd('stock.open', {
    warehouse: wh,
    lines: [{ variant: v1, qty: 5, cost: 60 }],
    reason: 'رصيد افتتاحي لاختبار الحجز المباشر',
  });
  assert.equal(stOpen.status, 200, 'stock.open: ' + JSON.stringify(stOpen.body));

  const sv2 = await runCmd('store.save_settings', {
    slug: 'orbit-test', enabled: true, branch: br, warehouse: wh, order_mode: 'auto_reserve',
  });
  assert.equal(sv2.status, 200);

  const ord2 = (await pool.query('SELECT app.create_public_store_order($1, $2::jsonb, $3) AS r', [
    'orbit-test',
    JSON.stringify({
      customer_name: 'سارة الطرابلسية',
      customer_phone: '0914445566',
      fulfillment: 'courier',
      city_id: 1,
      area: 'قرقارش',
      items: [{ variant_id: v1, qty: 1 }],
    }),
    'iphash-test-2',
  ])).rows[0].r;
  assert.equal(ord2.ok, true);
  assert.equal(ord2.status, 'converted', 'auto_reserve should convert directly when stock is available! got: ' + JSON.stringify(ord2));
  assert.equal(ord2.reserved_directly, true);

  // 10. Track order (right phone vs wrong phone)
  const trOk = (await pool.query('SELECT app.track_public_store_order($1, $2, $3) AS r', ['orbit-test', ord2.order_no, '0914445566'])).rows[0].r;
  assert.equal(trOk.found, true);
  assert.equal(trOk.status, 'converted');
  const trBad = (await pool.query('SELECT app.track_public_store_order($1, $2, $3) AS r', ['orbit-test', ord2.order_no, '0999999999'])).rows[0].r;
  assert.equal(trBad.found, false);

  // 11. Abandoned cart + waitlist + admin read endpoints
  await pool.query('SELECT app.capture_public_abandoned_cart($1, $2::jsonb)', [
    'orbit-test',
    JSON.stringify({ session_key: 'sess-abc-123', customer_name: 'منى', customer_phone: '0917778899', city_id: 1, items: [{ name: 'عباية', qty: 1 }], subtotal: 120 }),
  ]);
  await pool.query('SELECT app.join_public_waitlist($1, $2::jsonb)', [
    'orbit-test',
    JSON.stringify({ product_id: (p1.body.result?.id || p1.body.id), variant_id: v1, customer_name: 'هدى', customer_phone: '0928889900' }),
  ]);
  const rec = await stack.req('GET', `/api/v2/companies/${co}/store/recovery`, { cookie });
  assert.equal(rec.status, 200);
  const recData = rec.body;
  assert.equal(recData.carts.length, 1, 'rec.body=' + JSON.stringify(rec.body));
  assert.equal(recData.waitlist.length, 1, 'rec.body=' + JSON.stringify(rec.body));

  const ordList = await stack.req('GET', `/api/v2/companies/${co}/store/orders`, { cookie });
  assert.equal(ordList.status, 200);
  assert.equal(ordList.body.items.length, 2);

  console.log('ALL 11 STOREFRONT DB & API INTEGRATION CHECKS PASSED!', {
    ord1_no: ord1.order_no,
    ord1_converted_reservation: (conv.body.result?.reservation || conv.body.reservation),
    ord2_no: ord2.order_no,
    ord2_reserved_directly: ord2.reserved_directly,
  });
} finally {
  await pool.end().catch(() => {});
  await stack.stop().catch(() => {});
}
