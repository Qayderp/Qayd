import { spawn } from 'node:child_process';
import { startStack, seedDemo, newOperationId } from '../../scripts/v2-stack.mjs';

const PORT = 4192;
const stack = await startStack({ port: PORT, dbPrefix: 'storeui' });
try {
  const demo = await seedDemo(stack);
  const co = demo.companyId;
  const cookie = demo.owner.cookie;
  const br = (await stack.req('GET', `/api/v2/companies/${co}/branches`, { cookie })).body.items[0].id;
  const wh = (await stack.req('GET', `/api/v2/companies/${co}/warehouses`, { cookie })).body.items[0].id;
  const runCmd = (type, payload) => stack.req('POST', `/api/v2/companies/${co}/commands/${type}`, {
    cookie, body: { operationId: newOperationId(), version: 1, payload },
  });

  const p1 = await runCmd('catalog.create_product', { kind: 'goods', name: 'عباية كريب فاخرة', unit: 'قطعة', price: 165, options: [], variants: [{ values: [] }] });
  const v1 = (await stack.req('GET', `/api/v2/companies/${co}/items/${p1.body.result.id}`, { cookie })).body.variants[0].id;
  await runCmd('store.save_settings', { slug: 'orbit-demo', enabled: true, store_name: 'أوربيت قيد', whatsapp_phone: '0911234567', branch: br, warehouse: wh, order_mode: 'review', theme_config: { preset: 'runway' } });
  await runCmd('store.set_product', { product: p1.body.result.id, visible: true, featured: true, badge: 'جديد', compare_at_price: 200 });
  await runCmd('store.set_shipping_rate', { city: 1, fee: 15, eta: '24 ساعة', active: true });
  await runCmd('store.upsert_promo', { code: 'ORBIT10', discount_type: 'percent', discount_value: 10, min_order: 50, active: true });
  await fetch(`http://localhost:${PORT}/api/v2/public/store/orbit-demo/orders`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ customer_name: 'مريم الليبية', customer_phone: '0921234567', fulfillment: 'courier', city_id: 1, area: 'النوفليين', promo_code: 'ORBIT10', items: [{ variant_id: v1, qty: 1 }] }),
  });

  const pyCode = `
from playwright.sync_api import sync_playwright
import json, sys

PORT = ${PORT}
BASE = f"http://localhost:{PORT}"
EMAIL = "owner@demo.qayd.test"
PASS = "قطة بيضاء تنام بسلام 1"
ROUTES = ['#/store/overview', '#/store/catalog', '#/store/theme', '#/store/orders', '#/store/promos', '#/store/recovery']

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    report = {}
    for vp_name, vp in [('desktop', {'width': 1280, 'height': 800}), ('mobile', {'width': 390, 'height': 844})]:
        ctx = browser.new_context(viewport=vp, locale='ar-LY')
        resp = ctx.request.post(
            f'{BASE}/api/v2/auth/login',
            data={'email': EMAIL, 'password': PASS},
            headers={'Origin': BASE, 'x-qayd-request': '1'},
        )
        assert resp.status == 200, f"Login failed: {resp.status} {resp.text()}"
        page = ctx.new_page()
        page_errs, console_errs, http_errs = [], [], []
        page.on('pageerror', lambda e: page_errs.append(str(e)))
        page.on('console', lambda m: console_errs.append(m.text) if m.type == 'error' else None)
        page.on('response', lambda r: http_errs.append(f"{r.status} {r.url}") if r.status >= 400 and '/auth/me' not in r.url else None)

        page.goto(f'{BASE}/#/store/overview', wait_until='networkidle')
        page.wait_for_timeout(600)

        routes_out = {}
        for rt in ROUTES:
            page.goto(f'{BASE}/{rt}', wait_until='networkidle')
            page.wait_for_timeout(500)
            ov = page.evaluate("() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth)")
            h1 = page.evaluate("() => (document.querySelector('h1, .page-head h1, .qd-page-title')?.textContent || '').trim()")
            body_len = page.evaluate("() => (document.body.innerText || '').trim().length")
            routes_out[rt] = {'overflow_px': ov, 'h1': h1, 'body_len': body_len}
        report[vp_name] = {'page_errors': page_errs, 'console_errors': console_errs, 'http_errors': http_errs, 'routes': routes_out}
        ctx.close()
    browser.close()
    print(json.dumps(report, ensure_ascii=False, indent=2))
    bad = sum(len(v['page_errors']) + len(v['console_errors']) + len(v['http_errors']) + sum(1 for r in v['routes'].values() if r['overflow_px'] > 0 or not r['h1']) for v in report.values())
    sys.exit(0 if bad == 0 else 1)
`;
  const proc = spawn('python3', ['-c', pyCode], { stdio: 'inherit' });
  const code = await new Promise((res) => proc.on('exit', res));
  process.exitCode = code;
} finally {
  await stack.stop().catch(() => {});
}
