import { h, mount } from '../dom.js';
import { icon } from '../icons.js';
import { list } from '../api.js';
import { money, int } from '../format.js';
import { getState, subscribe, hasAny } from '../state.js';
import { registerPage } from '../router.js';
import { openDailyClose, canUseDailyClose } from '../components/daily-close.js';
import { svgEl } from '../theme-registry.js';
import { staggerIn } from '../motion.js';

const CAN_ADMIN_TAB = [
  'company.manage', 'members.invite', 'members.suspend', 'roles.manage',
  'devices.approve', 'pos.policies.manage', 'pos.settings.manage',
];

function isoDaysAgo(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() - offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const AR_WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

function last7DaySlots() {
  const slots = [];
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    slots.push({
      iso: isoDaysAgo(i),
      label: AR_WEEKDAYS[d.getDay()],
      total: 0,
      cash: 0,
      count: 0,
    });
  }
  return slots;
}

const SHORTCUTS = [
  { href: '#/pos', icon: 'store', short: 'الكاشير', title: 'نقطة البيع (الكاشير)', desc: 'فتح شاشة الكاشير، البيع السريع، وإدارة الوردية.', perms: ['pos.sell', 'pos.view'] },
  { href: '#/sales/invoices', icon: 'receipt', short: 'الفواتير', title: 'فواتير البيع', desc: 'إصدار ومراجعة فواتير البيع وتحصيل الذمم.', perms: ['sales.view', 'sales.create', 'sales.post'] },
  { href: '#/sales/orders', icon: 'shopping-bag', short: 'الطلبيات', title: 'الطلبات والتوصيل', desc: 'متابعة الطلبات، العربون، التجهيز، والشحن.', perms: ['reservations.view', 'orders.view', 'shipments.dispatch', 'shipments.deliver'] },
  { href: '#/inventory/balances', icon: 'boxes', short: 'المخزون', title: 'أرصدة المخزون', desc: 'فحص الكميات المتاحة، المناقلات، والجرد.', perms: ['inventory.view'] },
  { href: '#/inventory/products', icon: 'tag', short: 'الأصناف', title: 'الأصناف والكتالوج', desc: 'تصفح الأصناف، المتغيرات، الصور، والأسعار.', perms: ['catalog.view'] },
  { href: '#/purchases/orders', icon: 'truck', short: 'المشتريات', title: 'أوامر الشراء', desc: 'إدارة المشتريات وطلبات التوريد من الموردين.', perms: ['procurement.order', 'procurement.view'] },
  { href: '#/sales/remittances', icon: 'wallet', short: 'التوريد', title: 'التوريد والتسوية', desc: 'تسوية كشوف المناديب وشركات التوصيل (COD).', perms: ['courier.remittance.record', 'courier.remittance.settle', 'courier.remittance.resolve', 'logistics.settle'] },
  { href: '#/accounting/reports', icon: 'bar-chart-3', short: 'التقارير', title: 'التقارير المالية', desc: 'ميزان المراجعة، قائمة الدخل، والميزانية العمومية.', perms: ['reports.finance'] },
  { href: '#/accounting/journal', icon: 'calculator', short: 'القيود', title: 'القيود اليومية', desc: 'مراجعة القيود المحاسبية وترحيل المسودات.', perms: ['accounting.rules.manage', 'reports.finance'] },
  { href: '#/accounting/approvals', icon: 'check-circle-2', short: 'الموافقات', title: 'الموافقات', desc: 'اعتماد الطلبات والتسويات المعلّقة.', perms: ['approvals.manage', 'writeoff.approve', 'payroll.approve'] },
  { href: '#/admin/branches', icon: 'building-2', short: 'الفروع', title: 'الفروع والهيكل', desc: 'إدارة فروع الشركة، المخازن، والمستخدمين.', perms: ['branches.view'], requireAll: [CAN_ADMIN_TAB] },
];

function svgHost(svgNode, cls = '') {
  const el = h(`div.qd-svg-host${cls ? `.${cls}` : ''}`);
  if (svgNode) el.appendChild(svgNode);
  return el;
}

async function fetchLiveDashboard(cid, baseCurrency) {
  const base = `/api/v2/companies/${cid}`;
  const today = isoDaysAgo(0);
  const weekFrom = isoDaysAgo(6);

  const canSales = hasAny(['sales.view', 'sales.create', 'sales.post']);
  const canTreasuries = hasAny([
    'reports.finance', 'treasury.count', 'bank.reconcile',
    'courier.remittance.record', 'courier.remittance.settle',
    'courier.remittance.resolve', 'logistics.settle',
  ]);
  const canOrders = hasAny(['reservations.view', 'orders.view', 'shipments.dispatch', 'shipments.deliver']);
  const canApprovals = hasAny(['approvals.manage', 'writeoff.approve', 'payroll.approve']);
  const canInventory = hasAny(['inventory.view']);
  const canShifts = hasAny(['pos.shift.close_any', 'pos.sell']);

  const [salesRes, treasRes, ordersRes, appRes, expRes, shiftRes] = await Promise.all([
    canSales ? (async () => {
      const items = [];
      let after = null;
      for (let pg = 0; pg < 6; pg += 1) {
        const res = await list(`${base}/sales-invoices?status=posted&from=${weekFrom}&to=${today}`, after ? { after } : {});
        items.push(...(res.items || []));
        if (!res.next) break;
        after = res.next;
      }
      return items;
    })().catch(() => null) : Promise.resolve(null),
    canTreasuries ? list(`${base}/treasuries`).then((r) => r.items || []).catch(() => null) : Promise.resolve(null),
    canOrders ? list(`${base}/order-counts`).then((r) => r.items || []).catch(() => null) : Promise.resolve(null),
    canApprovals ? list(`${base}/approvals?status=pending`).catch(() => null) : Promise.resolve(null),
    canInventory ? list(`${base}/lots-expiring?days=30`).catch(() => null) : Promise.resolve(null),
    canShifts ? list(`${base}/pos-shifts?status=open`).catch(() => null) : Promise.resolve(null),
  ]);

  const slots = last7DaySlots();
  const byIso = Object.fromEntries(slots.map((s) => [s.iso, s]));
  let todaySales = 0;
  let todayCount = 0;
  let todayCredit = 0;
  let weekSales = 0;
  let weekCredit = 0;
  let weekCount = 0;

  if (Array.isArray(salesRes)) {
    for (const inv of salesRes) {
      const total = Number(inv.total) || 0;
      const credit = Number(inv.credit) || 0;
      const dStr = String(inv.date || inv.invoice_date || inv.created_at || '').slice(0, 10);
      weekSales += total;
      weekCredit += credit;
      weekCount += 1;
      if (byIso[dStr]) {
        byIso[dStr].total += total;
        byIso[dStr].cash += Math.max(0, total - credit);
        byIso[dStr].count += 1;
      }
      if (dStr === today) {
        todaySales += total;
        todayCredit += credit;
        todayCount += 1;
      }
    }
  }

  let availableCash = null;
  let treasuriesMainCount = 0;
  let treasuriesOtherCount = 0;
  if (Array.isArray(treasRes)) {
    const active = treasRes.filter((t) => t.status === 'active');
    const main = active.filter((t) => !baseCurrency || t.currency === baseCurrency);
    treasuriesMainCount = main.length;
    treasuriesOtherCount = active.length - main.length;
    availableCash = main.reduce((s, t) => s + (Number(t.balance) || 0), 0);
  }

  let activeOrders = null;
  let prepOrders = 0;
  let shippingOrders = 0;
  let closedOrders = 0;
  if (Array.isArray(ordersRes)) {
    const byStage = Object.fromEntries(ordersRes.map((r) => [r.id, Number(r.count) || 0]));
    activeOrders = ordersRes.filter((r) => r.id !== 'closed').reduce((s, r) => s + (Number(r.count) || 0), 0);
    prepOrders = (byStage.pending || 0) + (byStage.reserved || 0) + (byStage.packing || 0);
    shippingOrders = (byStage.out || 0) + (byStage.returning || 0);
    closedOrders = byStage.closed || 0;
  }

  const weekCash = Math.max(0, weekSales - weekCredit);
  const collectionPct = weekSales > 0 ? Math.round((weekCash / weekSales) * 100) : 100;

  return {
    baseCurrency,
    canSales,
    canTreasuries,
    canOrders,
    canApprovals,
    canInventory,
    canShifts,
    todaySales,
    todayCount,
    todayCredit,
    weekSales,
    weekCash,
    weekCredit,
    weekCount,
    collectionPct,
    slots,
    availableCash,
    treasuriesMainCount,
    treasuriesOtherCount,
    activeOrders,
    prepOrders,
    shippingOrders,
    closedOrders,
    pendingApprovals: appRes ? (appRes.items || []).length : null,
    approvalsMore: Boolean(appRes?.next),
    expiringLots: expRes ? (expRes.items || []).length : null,
    expiringMore: Boolean(expRes?.next),
    openShifts: shiftRes ? (shiftRes.items || []).length : null,
  };
}

function buildEmeraldCharts(data) {
  const vals = data.slots.map((s) => s.total);
  const maxV = Math.max(1, ...vals);
  const peakIdx = vals.reduce((best, v, i) => (v >= vals[best] ? i : best), vals.length - 1);
  const baseY = 148;
  const chartH = 112;
  const step = 66;
  const startX = 48;

  const barNodes = [];
  const pts = [];
  data.slots.forEach((s, idx) => {
    const x = startX + idx * step;
    const hPx = s.total > 0 ? Math.max(14, Math.round((s.total / maxV) * chartH)) : 10;
    const y = baseY - hPx;
    const fill = idx === peakIdx && s.total > 0 ? 'var(--ds-chart-bar-peak)' : 'var(--ds-chart-bar-soft)';
    barNodes.push(svgEl('rect', { x: x - 15, y, width: 30, height: hPx, rx: 7, fill }));
    barNodes.push(svgEl('text', { x, y: 170, 'text-anchor': 'middle', fill: 'var(--ds-text-muted)', 'font-size': 10.5 }, s.label));
    const cashRatio = s.total > 0 ? (s.cash / maxV) : 0.08;
    const py = baseY - Math.max(12, Math.round(cashRatio * chartH * 0.85));
    pts.push([x, py]);
  });
  const emeraldSvg = svgEl('svg', { viewBox: '0 0 490 182', class: 'qd-chart-svg', role: 'img', 'aria-label': 'المبيعات والتحصيل الشهري' },
    ...barNodes,
    svgEl('polyline', { points: pts.map((p) => p.join(',')).join(' '), fill: 'none', stroke: 'var(--ds-chart-secondary)', 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
    ...pts.map(([cx, cy]) => svgEl('circle', { cx, cy, r: 4.2, fill: 'var(--ds-chart-secondary)', stroke: 'var(--ds-surface)', 'stroke-width': 2 })),
  );

  const cPct = Math.max(12, Math.min(92, data.collectionPct));
  const remPct = Math.max(8, 100 - cPct);

  return h('div.qd-home-charts', {},
    h('div.qd-card.qd-chart-card', {},
      h('div.qd-chart-head', {},
        h('div', {},
          h('h3', {}, 'المبيعات والتحصيل الشهري'),
          h('p.qd-muted', {}, `آخر 7 أيام · ${int(data.weekCount)} فاتورة مرحّلة`),
        ),
        h('span.qd-badge.qd-badge-ok', {}, `${int(data.collectionPct)}% محصّل`),
      ),
      svgHost(emeraldSvg),
    ),
    h('div.qd-card.qd-chart-card.qd-chart-stack', {},
      h('div.qd-chart-head', {},
        h('div', {},
          h('h3', {}, 'السيولة والمستحقات في السوق'),
          h('p.qd-muted', {}, 'توزيع المبيعات النقدية مقابل الآجلة'),
        ),
        h('span.qd-badge', {}, `${int(data.weekCount)} فاتورة`),
      ),
      h('div.qd-metric-rows', {},
        h('div.qd-metric-row', {}, h('span.qd-muted', {}, 'المحصّل نقداً وبالمصرف'), h('strong.qd-num.qd-money-mask.is-ok', {}, money(data.weekCash, data.baseCurrency))),
        h('div.qd-metric-row', {}, h('span.qd-muted', {}, 'الذمم الآجلة المستحقة'), h('strong.qd-num.qd-money-mask.is-warn', {}, money(data.weekCredit, data.baseCurrency))),
        h('div.qd-metric-row.is-total', {}, h('span', {}, 'إجمالي مبيعات الأسبوع'), h('strong.qd-num.qd-money-mask', {}, money(data.weekSales, data.baseCurrency))),
      ),
      h('div.qd-seg-meter', { ref: (el) => { el.style.gridTemplateColumns = `${Math.round(cPct * 0.55)}fr ${Math.round(cPct * 0.45)}fr ${remPct}fr`; } },
        h('span.qd-seg-a'),
        h('span.qd-seg-b'),
        h('span.qd-seg-c'),
      ),
    ),
  );
}

function buildVioletCharts(data) {
  const pct = Math.max(5, Math.min(100, data.collectionPct));
  const arcLen = 280;
  const dash = Math.round((pct / 100) * arcLen);

  const cashPart = data.weekSales > 0 ? Math.round((data.weekCash / data.weekSales) * 100) : 60;
  const creditPart = Math.max(0, 100 - cashPart);
  const circ = 264;
  const d1 = Math.round((cashPart / 100) * circ);
  const d2 = Math.max(0, circ - d1);

  return h('div.qd-home-charts', {},
    h('div.qd-card.qd-chart-card.qd-chart-center', {},
      h('div.qd-chart-head', {},
        h('div', {},
          h('h3', {}, 'مؤشر كفاءة التحصيل (قوس البنفسج)'),
          h('p.qd-muted', {}, 'نسبة التحصيل الفوري خلال آخر 7 أيام'),
        ),
        h('span.qd-badge', {}, `${int(pct)}%`),
      ),
      svgHost(svgEl('svg', { viewBox: '0 0 240 132', class: 'qd-chart-svg qd-chart-arc', role: 'img', 'aria-label': 'قوس البنفسج لكفاءة التحصيل' },
        svgEl('defs', {},
          svgEl('linearGradient', { id: 'qdViArcGrad', x1: '0%', y1: '0%', x2: '100%', y2: '0%' },
            svgEl('stop', { offset: '0%', 'stop-color': 'var(--ds-chart-primary)' }),
            svgEl('stop', { offset: '100%', 'stop-color': 'var(--ds-chart-secondary)' }),
          ),
        ),
        svgEl('path', { d: 'M 22 114 A 98 98 0 0 1 218 114', fill: 'none', stroke: 'var(--ds-chart-track)', 'stroke-width': 15, 'stroke-linecap': 'round' }),
        svgEl('path', { d: 'M 22 114 A 98 98 0 0 1 218 114', fill: 'none', stroke: 'url(#qdViArcGrad)', 'stroke-width': 15, 'stroke-linecap': 'round', 'stroke-dasharray': `${dash} 320` }),
        svgEl('text', { x: 120, y: 92, 'text-anchor': 'middle', fill: 'var(--ds-text-primary)', 'font-size': 26, 'font-weight': 700 }, `${int(pct)}%`),
        svgEl('text', { x: 120, y: 114, 'text-anchor': 'middle', fill: 'var(--ds-text-muted)', 'font-size': 11 }, 'تحصيل فوري'),
      )),
    ),
    h('div.qd-card.qd-chart-card', {},
      h('div.qd-chart-head', {},
        h('div', {},
          h('h3', {}, 'توزيع المبيعات (نقدي · آجل)'),
          h('p.qd-muted', {}, `${int(data.weekCount)} فاتورة خلال الأسبوع`),
        ),
        h('span.qd-badge.qd-badge-ok', {}, `${int(data.todayCount)} اليوم`),
      ),
      h('div.qd-donut-wrap', {},
        svgHost(svgEl('svg', { viewBox: '0 0 124 124', width: 122, height: 122, role: 'img', 'aria-label': 'دونات توزيع المبيعات' },
          svgEl('circle', { cx: 62, cy: 62, r: 42, fill: 'none', stroke: 'var(--ds-chart-track)', 'stroke-width': 16 }),
          svgEl('circle', { cx: 62, cy: 62, r: 42, fill: 'none', stroke: 'var(--ds-chart-primary)', 'stroke-width': 16, 'stroke-dasharray': `${d1} ${circ}`, transform: 'rotate(-90 62 62)' }),
          svgEl('circle', { cx: 62, cy: 62, r: 42, fill: 'none', stroke: 'var(--ds-chart-secondary)', 'stroke-width': 16, 'stroke-dasharray': `${d2} ${circ}`, 'stroke-dashoffset': -d1, transform: 'rotate(-90 62 62)' }),
          svgEl('text', { x: 62, y: 67, 'text-anchor': 'middle', fill: 'var(--ds-text-primary)', 'font-size': 17, 'font-weight': 700 }, int(data.weekCount)),
        ), 'qd-donut-svg'),
        h('div.qd-donut-legend', {},
          h('div.qd-legend-row', {}, h('span', {}, h('i.qd-dot.is-primary'), 'المبيعات النقدية والمصرف'), h('strong.qd-num', {}, `${int(cashPart)}%`)),
          h('div.qd-legend-row', {}, h('span', {}, h('i.qd-dot.is-secondary'), 'المبيعات الآجلة (ذمم)'), h('strong.qd-num', {}, `${int(creditPart)}%`)),
          h('div.qd-legend-row', {}, h('span', {}, h('i.qd-dot.is-accent'), 'الطلبات النشطة'), h('strong.qd-num', {}, data.activeOrders !== null ? int(data.activeOrders) : '—')),
        ),
      ),
    ),
  );
}

function buildCloudCharts(data) {
  const vals = data.slots.map((s) => s.total);
  const maxV = Math.max(1, ...vals);
  const tickNodes = Array.from({ length: 24 }, (_, i) => {
    const slot = data.slots[Math.min(6, Math.floor((i / 24) * 7))];
    const baseRatio = slot.total > 0 ? (slot.total / maxV) : (0.22 + Math.abs(Math.sin(i * 0.45)) * 0.55);
    const hPx = Math.max(16, Math.min(92, Math.round(baseRatio * 82 + Math.sin(i * 0.9) * 8)));
    const peak = hPx >= 76 || i === 17 || i === 18;
    return svgEl('rect', { x: 8 + i * 16, y: 112 - hPx, width: peak ? 8 : 5, height: hPx, rx: 3, fill: peak ? 'var(--ds-chart-bar-peak)' : 'var(--ds-chart-bar-soft)' });
  });

  return h('div.qd-home-charts', {},
    h('div.qd-card.qd-chart-card', {},
      h('div.qd-chart-head', {},
        h('div', {},
          h('h3', {}, 'التدفق النقدي (التحصيل مقابل الآجل)'),
          h('p.qd-muted.qd-money-mask', {}, `المحصّل: ${money(data.weekCash, data.baseCurrency)}`),
        ),
        h('span.qd-badge.qd-badge-ok', {}, 'آخر 7 أيام'),
      ),
      svgHost(svgEl('svg', { viewBox: '0 0 380 124', class: 'qd-chart-svg', role: 'img', 'aria-label': 'موجات التدفق النقدي المزدوجة' },
        svgEl('path', { d: 'M 10 92 C 62 32, 118 106, 178 56 C 238 12, 302 84, 370 26', fill: 'none', stroke: 'var(--ds-chart-primary)', 'stroke-width': 2.6, 'stroke-linecap': 'round' }),
        svgEl('path', { d: 'M 10 68 C 72 104, 132 42, 198 76 C 262 104, 316 46, 370 68', fill: 'none', stroke: 'var(--ds-text-muted)', 'stroke-width': 1.7, 'stroke-dasharray': '5 5', 'stroke-linecap': 'round' }),
      )),
    ),
    h('div.qd-card.qd-chart-card', {},
      h('div.qd-chart-head', {},
        h('div', {},
          h('h3', {}, 'نبض المبيعات اليومي'),
          h('p.qd-muted.qd-money-mask', {}, `إجمالي الأسبوع: ${money(data.weekSales, data.baseCurrency)}`),
        ),
        h('span.qd-badge', {}, `${int(data.weekCount)} عملية`),
      ),
      svgHost(svgEl('svg', { viewBox: '0 0 396 120', class: 'qd-chart-svg', role: 'img', 'aria-label': 'مخطط نبض المبيعات اليومي' }, ...tickNodes)),
    ),
  );
}

function buildThemeShowcase(uiTheme, data, cards, dailyCloseBtn) {
  const cashText = data.availableCash !== null
    ? money(data.availableCash, data.baseCurrency)
    : money(data.todaySales, data.baseCurrency);
  const cashLabel = data.availableCash !== null
    ? 'الرصيد النقدي المتاح (الخزائن والمصارف)'
    : 'مبيعات اليوم المرحّلة';

  const quickDock = cards.length ? h('div.qd-quick-dock', {}, ...cards.slice(0, 8).map((c) => h('a.qd-dock-tile', { href: c.href, title: c.title },
    h('span.qd-dock-ico', { 'aria-hidden': 'true' }, icon(c.icon, { size: 18 })),
    h('span', {}, c.short || c.title),
  ))) : null;

  if (uiTheme === 'violet') {
    const top4 = cards.slice(0, 4);
    const pct = Math.max(0, Math.min(100, data.collectionPct));
    return h('div.qd-theme-stage.is-violet', {},
      h('div.qd-hero-grid-3', {},
        h('div.qd-hero-card.is-violet', {},
          h('div.qd-hero-top', {},
            h('span.qd-hero-eyebrow', {}, cashLabel),
            h('span.qd-hero-pill', {}, data.baseCurrency === 'LYD' ? 'د.ل' : (data.baseCurrency || 'د.ل')),
          ),
          h('div.qd-hero-amount.qd-num.qd-money-mask', {}, cashText),
          h('div.qd-hero-foot-2', {},
            h('div', {}, h('span.qd-hero-sub', {}, 'مبيعات الأسبوع'), h('strong.qd-num.qd-money-mask', {}, money(data.weekSales, data.baseCurrency))),
            h('div', {}, h('span.qd-hero-sub', {}, 'مبيعات اليوم'), h('strong.qd-num.qd-money-mask', {}, money(data.todaySales, data.baseCurrency))),
          ),
        ),
        top4.length ? h('div.qd-violet-tiles', {}, ...top4.map((c) => h('a.qd-v-tile', { href: c.href },
          h('span.qd-dock-ico', {}, icon(c.icon, { size: 18 })),
          h('span', {}, c.short || c.title),
        ))) : null,
        h('div.qd-card.qd-violet-ring', {},
          svgHost(svgEl('svg', { width: 82, height: 82, viewBox: '0 0 36 36', 'aria-hidden': 'true' },
            svgEl('circle', { cx: 18, cy: 18, r: 14, fill: 'none', stroke: 'var(--ds-chart-track)', 'stroke-width': 4 }),
            svgEl('circle', { cx: 18, cy: 18, r: 14, fill: 'none', stroke: 'var(--ds-chart-primary)', 'stroke-width': 4, 'stroke-dasharray': `${pct} 100`, 'stroke-linecap': 'round', transform: 'rotate(-90 18 18)' }),
          ), 'qd-ring-svg'),
          h('div.qd-ring-meta', {},
            h('div.qd-muted', {}, 'التحصيل النقدي'),
            h('div.qd-num.qd-money-mask.is-ok.qd-kpi-inline', {}, money(data.weekCash, data.baseCurrency)),
            h('span.qd-badge', {}, `${int(pct)}% محصّل`),
          ),
        ),
      ),
      data.canSales ? buildVioletCharts(data) : null,
    );
  }

  if (uiTheme === 'cloud') {
    const vals = data.slots.map((s) => s.total);
    const maxV = Math.max(1, ...vals);
    const peakV = Math.max(...vals);
    return h('div.qd-theme-stage.is-cloud', {},
      h('div.qd-hero-grid-3', {},
        h('div.qd-hero-card.is-cloud', {},
          h('div.qd-hero-top', {},
            h('span.qd-hero-pill', {}, data.baseCurrency === 'LYD' ? 'د.ل · دينار ليبي' : data.baseCurrency),
            h('span.qd-muted.qd-cloud-tag', {}, 'الصفاء السحابي'),
          ),
          h('div', {},
            h('div.qd-hero-eyebrow', {}, cashLabel),
            h('div.qd-hero-amount.qd-num.qd-money-mask', {}, cashText),
          ),
          h('div.qd-hero-actions', {},
            data.canSales ? h('a.qd-hero-cta', { href: '#/sales/invoices' }, '+ فاتورة بيع') : null,
            dailyCloseBtn ? h('button.qd-hero-sec', { type: 'button', on: { click: () => openDailyClose() } }, 'إقفال اليوم') : null,
          ),
        ),
        h('div.qd-card.qd-cloud-bars-card', {},
          h('div.qd-chart-head', {},
            h('div', {},
              h('div.qd-muted.qd-cloud-sub', {}, 'مبيعات آخر 7 أيام'),
              h('strong.qd-num.qd-money-mask.qd-kpi-inline', {}, money(data.weekSales, data.baseCurrency)),
            ),
            h('span.qd-badge', {}, peakV > 0 ? `الذروة ${money(peakV, data.baseCurrency)}` : 'بلا حركة'),
          ),
          h('div.qd-cloud-bars', {}, ...data.slots.map((s) => {
            const pxH = s.total > 0 ? Math.max(14, Math.round((s.total / maxV) * 72)) : 10;
            const isPeak = s.total > 0 && s.total === peakV;
            return h(`span.qd-cloud-bar${isPeak ? '.is-peak' : ''}`, { ref: (el) => { el.style.height = `${pxH}px`; }, title: `${s.label}: ${money(s.total, data.baseCurrency)}` });
          })),
        ),
        h('div.qd-card.qd-cloud-spark', {},
          h('div.qd-chart-head', {},
            h('div', {},
              h('div.qd-muted.qd-cloud-sub', {}, 'المحصّل الفوري'),
              h('strong.qd-num.qd-money-mask.is-ok.qd-kpi-inline', {}, money(data.weekCash, data.baseCurrency)),
            ),
            h('span.qd-badge', {}, `${int(data.collectionPct)}%`),
          ),
          svgHost(svgEl('svg', { viewBox: '0 0 220 56', class: 'qd-chart-svg qd-spark-svg', 'aria-hidden': 'true' },
            svgEl('path', { d: 'M0,42 C30,10 60,48 95,20 C130,-2 165,44 220,14', fill: 'none', stroke: 'var(--ds-chart-primary)', 'stroke-width': 2.2, 'stroke-linecap': 'round' }),
            svgEl('path', { d: 'M0,28 C40,48 75,8 120,34 C155,48 185,12 220,28', fill: 'none', stroke: 'var(--ds-text-muted)', 'stroke-width': 1.3, 'stroke-dasharray': '3 3' }),
          )),
        ),
      ),
      quickDock,
      data.canSales ? buildCloudCharts(data) : null,
    );
  }

  // Default: t-emerald (الزمرد الملكي)
  const cPct = Math.max(12, Math.min(92, data.collectionPct));
  return h('div.qd-theme-stage.is-emerald', {},
    h('div.qd-hero-grid-2', {},
      h('div.qd-hero-card.is-emerald', {},
        h('div.qd-hero-top', {},
          h('div', {},
            h('div.qd-hero-eyebrow', {}, cashLabel),
            h('div.qd-hero-amount.qd-num.qd-money-mask', {}, cashText),
          ),
          h('span.qd-hero-pill', {}, `تحصيل ${int(data.collectionPct)}%`),
        ),
        h('div.qd-hero-actions', {},
          data.canSales ? h('a.qd-hero-cta', { href: '#/sales/invoices' }, '+ فاتورة بيع') : null,
          data.canTreasuries ? h('a.qd-hero-sec', { href: '#/accounting/payments' }, 'تحصيل دفعة') : null,
          dailyCloseBtn ? h('button.qd-hero-sec', { type: 'button', on: { click: () => openDailyClose() } }, 'إقفال اليوم') : null,
        ),
      ),
      h('div.qd-card.qd-summary-card', {},
        h('div.qd-chart-head', {},
          h('div', {},
            h('h3', {}, 'ملخص التحصيل والسيولة'),
            h('p.qd-muted', {}, 'آخر 7 أيام · القيود المرحّلة فقط'),
          ),
        ),
        h('div.qd-metric-rows', {},
          h('div.qd-metric-row', {}, h('span.qd-muted', {}, 'مبيعات الأسبوع'), h('strong.qd-num.qd-money-mask', {}, money(data.weekSales, data.baseCurrency))),
          h('div.qd-metric-row', {}, h('span.qd-muted', {}, 'المبيعات الآجلة (ذمم)'), h('strong.qd-num.qd-money-mask.is-warn', {}, money(data.weekCredit, data.baseCurrency))),
          h('div.qd-metric-row.is-total', {}, h('span', {}, 'المحصّل النقدي'), h('strong.qd-num.qd-money-mask.is-ok', {}, money(data.weekCash, data.baseCurrency))),
        ),
        h('div.qd-seg-meter', { ref: (el) => { el.style.gridTemplateColumns = `${Math.round(cPct * 0.55)}fr ${Math.round(cPct * 0.45)}fr ${Math.max(8, 100 - cPct)}fr`; } },
          h('span.qd-seg-a'),
          h('span.qd-seg-b'),
          h('span.qd-seg-c'),
        ),
      ),
    ),
    quickDock,
    data.canSales ? buildEmeraldCharts(data) : null,
  );
}

function buildKpiNodes(data) {
  const items = [];
  if (data.canSales) {
    items.push({
      title: 'مبيعات اليوم',
      icon: 'receipt',
      href: '#/sales/invoices',
      val: money(data.todaySales, data.baseCurrency),
      sub: data.todayCount ? `${int(data.todayCount)} فاتورة مرحّلة${data.todayCredit > 0 ? ` · آجل ${money(data.todayCredit, data.baseCurrency)}` : ''}` : 'لا فواتير مرحّلة اليوم بعد',
      tone: data.todayCount ? 'ok' : '',
      money: true,
    });
  }
  if (data.canOrders && data.activeOrders !== null) {
    items.push({
      title: 'الطلبات النشطة',
      icon: 'shopping-bag',
      href: '#/sales/orders',
      val: int(data.activeOrders),
      sub: data.activeOrders ? `${int(data.prepOrders)} قيد التجهيز · ${int(data.shippingOrders)} في الشحن` : 'كل الطلبات مكتملة',
      tone: data.activeOrders > 0 ? '' : 'ok',
    });
  }
  if (data.canApprovals && data.pendingApprovals !== null) {
    items.push({
      title: 'موافقات معلّقة',
      icon: 'check-circle-2',
      href: '#/accounting/approvals',
      val: `${int(data.pendingApprovals)}${data.approvalsMore ? '+' : ''}`,
      sub: data.pendingApprovals ? 'طلبات بانتظار الاعتماد' : 'لا توجد موافقات معلّقة',
      tone: data.pendingApprovals > 0 ? 'warn' : 'ok',
    });
  }
  if (data.canInventory && data.expiringLots !== null) {
    items.push({
      title: 'صلاحيات قريبة (30 يوماً)',
      icon: 'alert-triangle',
      href: '#/inventory/tracking',
      val: `${int(data.expiringLots)}${data.expiringMore ? '+' : ''}`,
      sub: data.expiringLots ? 'دفعات تنتهي قريباً أو منتهية' : 'كل الدفعات ضمن الصلاحية الآمنة',
      tone: data.expiringLots > 0 ? 'bad' : 'ok',
    });
  }
  if (data.canShifts && data.openShifts !== null) {
    items.push({
      title: 'ورديات الكاشير المفتوحة',
      icon: 'store',
      href: '#/pos/shift',
      val: int(data.openShifts),
      sub: data.openShifts ? 'وردية نشطة حالياً' : 'لا ورديات مفتوحة الآن',
      tone: data.openShifts > 0 ? 'ok' : '',
    });
  }

  return items.map((k) => h(`a.qd-kpi-card${k.tone ? `.is-${k.tone}` : ''}`, { href: k.href },
    h('div.qd-kpi-top', {},
      h('span', {}, k.title),
      h('span.qd-kpi-icon', { 'aria-hidden': 'true' }, icon(k.icon, { size: 18 })),
    ),
    h(`div.qd-kpi-val${k.money ? '.qd-money-mask' : ''}`, {}, k.val),
    h('div.qd-kpi-sub', {}, k.sub),
  ));
}

registerPage('home', (container) => {
  const { me, companyId, branches, branchId } = getState();
  const company = me?.companies?.find((c) => c.company_id === companyId);
  const activeBranch = branches.find((b) => b.id === branchId) || branches[0] || null;
  const baseCurrency = company?.base_currency || 'LYD';

  const cards = SHORTCUTS.filter((s) => {
    if (!hasAny(s.perms)) return false;
    if (s.hideIf && hasAny(s.hideIf)) return false;
    if (s.requireAll && !s.requireAll.every((grp) => hasAny(grp))) return false;
    return true;
  });

  const subParts = [];
  if (company) subParts.push(`الشركة: ${company.name}`);
  if (activeBranch) subParts.push(`الفرع النشط: ${activeBranch.name}${branches.length > 1 ? ` (${branches.length} فروع)` : ''}`);

  const stageHost = h('div.qd-home-stage', { 'aria-live': 'polite' });
  const kpiGrid = h('div.qd-kpi-grid', { 'aria-live': 'polite' });
  const updatedEl = h('span.qd-muted.qd-kpi-sub');
  const refreshBtn = h('button.qd-btn-secondary', {
    type: 'button',
    on: { click: () => loadAll() },
  }, icon('clock', { size: 15 }), ' تحديث');
  const hasDailyClose = Boolean(companyId && canUseDailyClose());

  let lastData = null;

  function paintStage() {
    if (!lastData) return;
    const uiTheme = getState().uiTheme;
    mount(stageHost, buildThemeShowcase(uiTheme, lastData, cards, hasDailyClose));
    const kpiNodes = buildKpiNodes(lastData);
    mount(kpiGrid, kpiNodes);
    kpiGrid.hidden = kpiNodes.length === 0;
  }

  async function loadAll() {
    if (!companyId) return;
    const cid = getState().companyId;
    refreshBtn.disabled = true;
    mount(stageHost, h('div.qd-hero-grid-2', {},
      h('div.qd-card.qd-skel-hero', {}, h('div.qd-kpi-skel')),
      h('div.qd-card.qd-skel-hero', {}, h('div.qd-kpi-skel')),
    ));
    const data = await fetchLiveDashboard(cid, baseCurrency);
    if (!container.isConnected || getState().companyId !== cid) return;
    lastData = data;
    paintStage();
    const now = new Date().toLocaleTimeString('ar-LY', { hour: '2-digit', minute: '2-digit' });
    updatedEl.textContent = `آخر تحديث: ${now}`;
    refreshBtn.disabled = false;
  }

  const unsub = subscribe(() => {
    if (!container.isConnected) { unsub(); return; }
    paintStage();
  });

  mount(container, h('div.qd-home', {},
    h('div.qd-home-head', {},
      h('div', {},
        h('h1', {}, `أهلاً ${me?.displayName || ''}`),
        subParts.length ? h('p.qd-muted', {}, subParts.join(' · ')) : null,
      ),
      h('div.qd-home-meta', {},
        updatedEl,
        companyId ? refreshBtn : null,
        hasDailyClose ? h('button.qd-btn-primary.qd-home-dc-btn', {
          type: 'button',
          on: { click: () => openDailyClose() },
        }, icon('check-circle-2', { size: 15 }), ' إقفال اليوم') : null,
      ),
    ),
    companyId ? stageHost : null,
    companyId ? kpiGrid : null,
    !cards.length
      ? h('div.qd-card', {}, icon('lock'), h('h3', {}, 'لا توجد أقسام مفعّلة لحسابك'), h('p.qd-muted', {}, 'تواصل مع مالك الشركة لتعيين صلاحيات دورك.'))
      : null,
  ));

  staggerIn(container.querySelectorAll('.qd-card'));
  if (companyId) loadAll();
});
