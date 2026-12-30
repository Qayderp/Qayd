import { spawn } from 'node:child_process';
import { startStack, seedDemo, newOperationId } from '../../scripts/v2-stack.mjs';

const PORT = 4195;
const stack = await startStack({ port: PORT, dbPrefix: 'storee2e' });
try {
  const demo = await seedDemo(stack);
  const co = demo.companyId;
  const cookie = demo.owner.cookie;
  const br = (await stack.req('GET', `/api/v2/companies/${co}/branches`, { cookie })).body.items[0].id;
  const wh = (await stack.req('GET', `/api/v2/companies/${co}/warehouses`, { cookie })).body.items[0].id;
  const runCmd = (type, payload) => stack.req('POST', `/api/v2/companies/${co}/commands/${type}`, {
    cookie, body: { operationId: newOperationId(), version: 1, payload },
  });

  // 1. إنشاء صنفين: أحدهما متوفر بالمخزون والآخر نافد (لاختبار قائمة الانتظار)
  const p1 = await runCmd('catalog.create_product', { kind: 'goods', name: 'عباية كريب فاخرة', unit: 'قطعة', price: 165, options: [], variants: [{ values: [] }] });
  const v1 = (await stack.req('GET', `/api/v2/companies/${co}/items/${p1.body.result.id}`, { cookie })).body.variants[0].id;
  const p2 = await runCmd('catalog.create_product', { kind: 'goods', name: 'فستان سهرة محدود', unit: 'قطعة', price: 240, options: [], variants: [{ values: [] }] });

  // إضافة رصيد مخزني للصنف الأول فقط
  await runCmd('stock.open', { warehouse: wh, lines: [{ variant: v1, qty: 10, cost: 90 }], reason: 'رصيد افتتاحي' });

  // تهيئة المتجر العام بوضع المراجعة أولاً
  await runCmd('store.save_settings', {
    slug: 'orbit-demo', enabled: true, store_name: 'أوربيت قيد',
    tagline: 'أناقة وتوصيل سريع لكل مدن ليبيا', whatsapp_phone: '0911234567',
    branch: br, warehouse: wh, order_mode: 'review', free_shipping_threshold: 300,
    theme_config: { preset: 'runway', heroTitle: 'تشكيلة أوربيت الجديدة', heroSubtitle: 'اطلب مباشرة مع الدفع عند الاستلام' },
  });
  await runCmd('store.set_product', { product: p1.body.result.id, visible: true, featured: true, badge: 'جديد', compare_at_price: 200 });
  await runCmd('store.set_product', { product: p2.body.result.id, visible: true, featured: false, badge: 'محدود' });
  await runCmd('store.set_shipping_rate', { city: 1, fee: 15, eta: '24 ساعة', active: true });
  await runCmd('store.upsert_promo', { code: 'ORBIT10', discount_type: 'percent', discount_value: 10, min_order: 50, active: true });

  const pyCode = `
from playwright.sync_api import sync_playwright
import json, re, sys

PORT = ${PORT}
BASE = f"http://localhost:{PORT}"
EMAIL = "owner@demo.qayd.test"
PASS = "قطة بيضاء تنام بسلام 1"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    report = {'desktop': {}, 'mobile': {}, 'e2e_checks': {}}

    # 1. فحص الاستجابة على الهاتف (390x844) بدون تمرير أفقي أو أخطاء
    mctx = browser.new_context(viewport={'width': 390, 'height': 844}, locale='ar-LY')
    mpage = mctx.new_page()
    m_errs = []
    mpage.on('pageerror', lambda e: m_errs.append(str(e)))
    mpage.on('console', lambda m: m_errs.append(m.text) if m.type == 'error' else None)
    mpage.goto(f'{BASE}/s/orbit-demo', wait_until='networkidle')
    mpage.wait_for_timeout(500)
    m_ov = mpage.evaluate("() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth)")
    report['mobile'] = {'overflow_px': m_ov, 'errors': m_errs, 'cards': mpage.locator('.st-card').count()}
    mctx.close()

    # 2. رحلة الزبون الكاملة على سطح المكتب (1280x800)
    ctx = browser.new_context(viewport={'width': 1280, 'height': 800}, locale='ar-LY')
    page = ctx.new_page()
    d_errs, d_http = [], []
    page.on('pageerror', lambda e: d_errs.append(str(e)))
    page.on('console', lambda m: d_errs.append(m.text) if m.type == 'error' else None)
    page.on('response', lambda r: d_http.append(f"{r.status} {r.url}") if r.status >= 400 else None)

    page.goto(f'{BASE}/s/orbit-demo', wait_until='networkidle')
    page.wait_for_timeout(500)
    d_ov = page.evaluate("() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth)")

    # إضافة الصنف الأول للسلة
    page.get_by_role('button', name='أضف للسلة').first.click()
    page.wait_for_timeout(200)
    badge = page.locator('[data-cart-badge]').first.inner_text().strip()

    # فتح السلة وتطبيق الكوبون وإرسال الطلب
    page.locator('header button:has([data-cart-badge])').click()
    page.wait_for_timeout(250)
    page.fill('input[placeholder="أدخل كود الخصم"]', 'ORBIT10')
    page.get_by_role('button', name='تطبيق').click()
    page.wait_for_timeout(400)
    page.fill('input[placeholder="الاسم الكامل"]', 'مريم الليبية')
    page.fill('input[placeholder="091xxxxxxx"]', '0921234567')
    page.fill('input[placeholder="المنطقة / أقرب نقطة دالة"]', 'النوفليين')
    page.locator('.st-drawer-foot button.st-btn-primary').click()
    page.wait_for_timeout(600)

    drawer_txt = page.locator('.st-drawer-body').inner_text()
    m_no = re.search(r'ST-[A-Z0-9-]+', drawer_txt)
    order_no = m_no.group(0) if m_no else ''

    # إغلاق السلة وتجربة قائمة الانتظار للصنف النافد
    page.get_by_role('button', name='العودة للتسوق').click()
    page.wait_for_timeout(200)
    page.get_by_role('button', name='أخبرني عند التوفر').first.click()
    page.wait_for_timeout(200)
    page.locator('.st-modal button.st-btn-primary').click()
    page.wait_for_timeout(400)

    # 3. الموظف يدخل لوحة قيد ويحوّل الطلب إلى حجز قيد رسمي
    actx = browser.new_context(viewport={'width': 1280, 'height': 800}, locale='ar-LY')
    lr = actx.request.post(f'{BASE}/api/v2/auth/login', data={'email': EMAIL, 'password': PASS}, headers={'Origin': BASE, 'x-qayd-request': '1'})
    assert lr.status == 200
    apage = actx.new_page()
    apage.goto(f'{BASE}/#/store/orders', wait_until='networkidle')
    apage.wait_for_timeout(600)
    has_order_in_admin = order_no in apage.locator('body').inner_text()
    apage.get_by_role('button', name='تأكيد وتحويل لطلب قيد').first.click()
    apage.wait_for_timeout(800)
    converted_in_admin = 'محوّل لطلب قيد' in apage.locator('body').inner_text()
    actx.close()

    # 4. الزبون يتتبع طلبه من المتجر العام فيرى الحالة المحدثة من قيد
    page.get_by_role('button', name='تتبع طلبك').click()
    page.wait_for_timeout(200)
    page.fill('input[placeholder="مثال: ST-A1B2C3"]', order_no)
    page.locator('.st-modal button.st-btn-primary').click()
    page.wait_for_timeout(500)
    track_txt = page.locator('.st-modal-body').inner_text()
    tracked_converted = 'مؤكد ومحجوز في منظومة قيد' in track_txt

    report['desktop'] = {'overflow_px': d_ov, 'errors': d_errs, 'http_errors': d_http}
    report['e2e_checks'] = {
        'cart_badge_after_add': badge == '1',
        'order_created': bool(order_no),
        'order_no': order_no,
        'order_visible_in_qayd_admin': has_order_in_admin,
        'converted_to_qayd_reservation': converted_in_admin,
        'customer_tracks_converted_status': tracked_converted,
    }
    ctx.close()
    browser.close()
    print(json.dumps(report, ensure_ascii=False, indent=2))
    ok = (
        report['mobile']['overflow_px'] == 0 and not report['mobile']['errors'] and report['mobile']['cards'] == 2
        and report['desktop']['overflow_px'] == 0 and not report['desktop']['errors'] and not report['desktop']['http_errors']
        and all(v for k, v in report['e2e_checks'].items() if k != 'order_no')
    )
    sys.exit(0 if ok else 1)
`;
  const proc = spawn('python3', ['-c', pyCode], { stdio: 'inherit' });
  const code = await new Promise((res) => proc.on('exit', res));
  process.exitCode = code;
} finally {
  await stack.stop().catch(() => {});
}
