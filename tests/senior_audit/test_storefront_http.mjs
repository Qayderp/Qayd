import assert from 'node:assert/strict';
import { startStack, seedDemo, newOperationId } from '../../scripts/v2-stack.mjs';

const stack = await startStack({ port: 0, dbPrefix: 'storehttp' });
const base = `http://127.0.0.1:${stack.port}`;

// Minimal valid 1x1 lossless WebP (RIFF....WEBP)
const TINY_WEBP_B64 = 'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';

try {
  const demo = await seedDemo(stack);
  const co = demo.companyId;
  const cookie = demo.owner.cookie;
  const br = (await stack.req('GET', `/api/v2/companies/${co}/branches`, { cookie })).body.items[0].id;
  const wh = (await stack.req('GET', `/api/v2/companies/${co}/warehouses`, { cookie })).body.items[0].id;

  const runCmd = (type, payload) => stack.req('POST', `/api/v2/companies/${co}/commands/${type}`, {
    cookie,
    body: { operationId: newOperationId(), version: 1, payload },
  });

  // 1. Create published + hidden products and upload WebP images for both
  const p1 = await runCmd('catalog.create_product', { kind: 'goods', name: 'عباية قيد كلاسيك', unit: 'قطعة', price: 180, options: [], variants: [{ values: [] }] });
  const p2 = await runCmd('catalog.create_product', { kind: 'goods', name: 'صنف مخفي للمخزن', unit: 'قطعة', price: 90, options: [], variants: [{ values: [] }] });
  const p1Id = p1.body.result.id;
  const p2Id = p2.body.result.id;
  const v1 = (await stack.req('GET', `/api/v2/companies/${co}/items/${p1Id}`, { cookie })).body.variants[0].id;

  const img1 = await stack.req('POST', `/api/v2/companies/${co}/items/${p1Id}/image`, { cookie, body: { image: { mimeType: 'image/webp', data: TINY_WEBP_B64 } } });
  const img2 = await stack.req('POST', `/api/v2/companies/${co}/items/${p2Id}/image`, { cookie, body: { image: { mimeType: 'image/webp', data: TINY_WEBP_B64 } } });
  assert.equal(img1.status, 200, 'img1 upload: ' + JSON.stringify(img1.body));
  assert.equal(img2.status, 200, 'img2 upload: ' + JSON.stringify(img2.body));
  const hiddenFile = img2.body.image_url.split('/').pop();

  // 2. Enable storefront + publish p1 only + shipping + promo
  assert.equal((await runCmd('store.save_settings', {
    slug: 'qayd-boutique', enabled: true, store_name: 'بوتيك قيد', whatsapp_phone: '0911112222',
    branch: br, warehouse: wh, order_mode: 'review', theme_config: { preset: 'arch', accent: '#1f2937' },
  })).status, 200);
  assert.equal((await runCmd('store.set_product', { product: p1Id, visible: true, featured: true, badge: 'مميز', compare_at_price: 220 })).status, 200);
  assert.equal((await runCmd('store.set_shipping_rate', { city: 1, fee: 20, eta: 'نفس اليوم', active: true })).status, 200);
  assert.equal((await runCmd('store.upsert_promo', { code: 'QAYD15', discount_type: 'fixed', discount_value: 15, min_order: 100, active: true })).status, 200);

  // 3. Public GET /bundle (unauthenticated!) + ETag 304
  const bRes = await fetch(`${base}/api/v2/public/store/qayd-boutique/bundle`);
  assert.equal(bRes.status, 200);
  const etag = bRes.headers.get('etag');
  assert.ok(etag, 'ETag header must be present');
  const bundle = await bRes.json();
  assert.equal(bundle.products.length, 1);
  assert.ok(bundle.products[0].image_url.startsWith('/api/v2/public/store/qayd-boutique/media/'));

  const b304 = await fetch(`${base}/api/v2/public/store/qayd-boutique/bundle`, { headers: { 'if-none-match': etag } });
  assert.equal(b304.status, 304);

  // 4. Public Media Security: published WebP -> 200, hidden product WebP -> 404!
  const mPub = await fetch(`${base}${bundle.products[0].image_url}`);
  assert.equal(mPub.status, 200);
  assert.equal(mPub.headers.get('content-type'), 'image/webp');
  const mHid = await fetch(`${base}/api/v2/public/store/qayd-boutique/media/${hiddenFile}`);
  assert.equal(mHid.status, 404, 'Hidden product image MUST return 404 on public media endpoint!');

  // 5. Public POST /promo/validate
  const pvRes = await fetch(`${base}/api/v2/public/store/qayd-boutique/promo/validate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'qayd15', subtotal: 180 }),
  });
  assert.equal(pvRes.status, 200);
  const pv = await pvRes.json();
  assert.equal(pv.valid, true);
  assert.equal(Number(pv.discount_amount), 15);

  // 6. Public POST /orders (review mode) -> 201
  const oRes = await fetch(`${base}/api/v2/public/store/qayd-boutique/orders`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      customer_name: 'عائشة طرابلس', customer_phone: '0925556677', fulfillment: 'courier',
      city_id: 1, area: 'بن عاشور', promo_code: 'QAYD15', items: [{ variant_id: v1, qty: 1 }],
    }),
  });
  assert.equal(oRes.status, 201);
  const oData = await oRes.json();
  assert.equal(oData.status, 'pending_review');
  assert.equal(Number(oData.total), 185); // 180 - 15 + 20

  // 7. Public POST /orders/track
  const tRes = await fetch(`${base}/api/v2/public/store/qayd-boutique/orders/track`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order_no: oData.order_no, phone: '0925556677' }),
  });
  assert.equal(tRes.status, 200);
  const tData = await tRes.json();
  assert.equal(tData.found, true);
  assert.equal(tData.order_no, oData.order_no);

  // 8. Public POST /cart + /waitlist
  const cRes = await fetch(`${base}/api/v2/public/store/qayd-boutique/cart`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_key: 's-http-1', customer_name: 'نور', customer_phone: '0913334455', city_id: 1, items: [{ name: 'عباية قيد كلاسيك', qty: 1 }], subtotal: 180 }),
  });
  assert.equal(cRes.status, 200);

  const wRes = await fetch(`${base}/api/v2/public/store/qayd-boutique/waitlist`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ product_id: p1Id, variant_id: v1, customer_name: 'سلمى', customer_phone: '0924445566' }),
  });
  assert.equal(wRes.status, 201);

  // 9. Unknown / disabled slug -> 404
  const nf = await fetch(`${base}/api/v2/public/store/no-such-store/bundle`);
  assert.equal(nf.status, 404);

  console.log('ALL 9 PUBLIC STOREFRONT HTTP & MEDIA SECURITY CHECKS PASSED!', {
    order_no: oData.order_no,
    total: oData.total,
    media_url: bundle.products[0].image_url,
  });
} finally {
  await stack.stop().catch(() => {});
}
