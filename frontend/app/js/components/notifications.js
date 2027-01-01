// مركز التنبيهات الذكي بالجرس (عاجل / مهم / للمتابعة) مع إجراءات: فتح · تم ✓ · ذكّرني (غداً / أسبوع / شهر).
// يعتمد على نقطة قراءة SQL موحّدة واحدة (/alerts-summary) بدلاً من 8-12 طلباً متوازياً (صديق لـ Slow 4G والطبقة المجانية)،
// مع مزامنة حالة التأجيل والإنجاز على الخادم عبر notifications.set_state والاحتفاظ بذاكرة محلية سريعة كنسخة احتياطية.
import { h, mount } from '../dom.js';
import { icon } from '../icons.js';
import { get, command } from '../api.js';
import { int, money } from '../format.js';
import { getState } from '../state.js';
import { navigate } from '../router.js';
import { openDialog } from './dialog.js';

const TIER = {
  urgent: { label: 'عاجل', order: 0 },
  important: { label: 'مهم', order: 1 },
  followup: { label: 'للمتابعة', order: 2 },
};

const SNOOZE_OPTIONS = [
  { key: 'day', label: 'غداً', ms: 24 * 60 * 60 * 1000 },
  { key: 'week', label: 'أسبوع', ms: 7 * 24 * 60 * 60 * 1000 },
  { key: 'month', label: 'شهر', ms: 30 * 24 * 60 * 60 * 1000 },
];

function storeKey() {
  const { me, companyId } = getState();
  return `qayd.notif.v1.${me?.id || 'anon'}.${companyId || 'none'}`;
}

function readPrefs() {
  try {
    const raw = localStorage.getItem(storeKey());
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === 'object' ? obj : {};
  } catch { return {}; }
}

function writePrefs(prefs) {
  try { localStorage.setItem(storeKey(), JSON.stringify(prefs)); } catch { /* ignore quota */ }
}

function isSuppressed(alert, prefs, now = Date.now()) {
  const rec = prefs[alert.id];
  if (!rec) return false;
  // إذا تغيّرت البصمة (مثلاً زاد عدد الأصناف أو الموافقات أو الطلبات)، يظهر التنبيه من جديد فوراً
  if (rec.sig && rec.sig !== alert.sig) return false;
  if (rec.until && now < rec.until) return true;
  return false;
}

function formatAlert(raw, baseCurrency) {
  const n = Number(raw.count || 0);
  const plus = raw.more ? '+' : '';
  const sample = raw.sample || '';
  const amt = Number(raw.amount || 0);
  const base = {
    id: raw.id,
    tier: TIER[raw.tier] ? raw.tier : 'followup',
    icon: raw.icon || 'bell',
    href: raw.href || '#/home',
    sig: raw.sig || `${raw.id}:${n}`,
  };

  switch (raw.id) {
    case 'expired_lots':
      return {
        ...base,
        title: `${int(n)} دفعة منتهية الصلاحية ما زالت في المخزن`,
        desc: sample ? `أزلها من الرفوف أو أعدمها: ${sample}` : 'راجع الدفعات المنتهية في شاشة التتبع والصلاحية.',
      };
    case 'expiring_lots':
      return {
        ...base,
        title: `${int(n)} دفعة تنتهي صلاحيتها خلال 30 يوماً`,
        desc: sample ? `تحتاج أولوية صرف (FEFO): ${sample}` : 'راجع الدفعات القريبة من الانتهاء.',
      };
    case 'pending_shifts':
      return {
        ...base,
        title: `${int(n)} وردية كاشير بفرق صندوق بانتظار الاعتماد`,
        desc: sample ? `الورديات المعلّقة: ${sample}` : 'راجع فروقات الدرج واعتمدها لفتح البيع.',
      };
    case 'store_pending_orders':
      return {
        ...base,
        title: `${int(n)} طلب متجر إلكتروني بانتظار المراجعة`,
        desc: sample ? `الطلبات الجديدة: ${sample}` : 'راجع طلبات المتجر وأكّدها أو حوّلها إلى فواتير.',
      };
    case 'cheques_overdue':
      return {
        ...base,
        title: `${int(n)} شيك متأخر عن تاريخ الاستحقاق`,
        desc: `إجمالي المبلغ: ${money(amt, baseCurrency)}${sample ? ` (${sample})` : ''}. راجع حافظة الشيكات للتحصيل أو المتابعة.`,
      };
    case 'cheques_due_soon':
      return {
        ...base,
        title: `${int(n)} شيك يستحق خلال 7 أيام`,
        desc: `إجمالي المبلغ: ${money(amt, baseCurrency)}${sample ? ` (${sample})` : ''}. جهّز التحصيل أو الصرف قبل الموعد.`,
      };
    case 'stock_reorder':
      return {
        ...base,
        title: `${int(n)} صنف وصل أو نزل تحت نقطة إعادة الطلب`,
        desc: sample ? `يحتاج توريداً عاجلاً: ${sample}` : 'راجع تقرير إعادة الطلب لإنشاء أوامر شراء جديدة.',
      };
    case 'pending_approvals':
      return {
        ...base,
        title: `${int(n)}${plus} طلب موافقة بانتظار الاعتماد`,
        desc: 'توجد مستندات أو تسويات مالية معلّقة تحتاج قرارك في مركز الموافقات.',
      };
    case 'overdue_receivables':
      return {
        ...base,
        title: `${int(n)} عميل بديون متأخرة (أكثر من 30 يوماً)`,
        desc: `إجمالي المتأخرات: ${money(amt, baseCurrency)}. راجع تقرير أعمار الذمم للمتابعة والتحصيل.`,
      };
    case 'cod_exceptions':
      return {
        ...base,
        title: `${int(n)}${plus} استثناء/فرق في توريد شركات التوصيل (الدفع عند الاستلام)`,
        desc: 'توجد شحنات بفروقات تحصيل تحتاج تسوية أو معالجة في شاشة التوريد.',
      };
    case 'store_waitlist_restocked':
      return {
        ...base,
        title: `${int(n)} زبون في قائمة الانتظار توفّر طلبه في المخزون`,
        desc: sample ? `أشعرهم عبر واتساب قبل نفاد الكمية: ${sample}` : 'توجد أصناف توفّرت مجدداً لزبائن قائمة الانتظار.',
      };
    case 'store_abandoned_carts':
      return {
        ...base,
        title: `${int(n)} سلة متروكة مفتوحة في المتجر الإلكتروني`,
        desc: 'تواصل مع الزبائن لاستعادة الطلبات غير المكتملة عبر شاشة السلات والانتظار.',
      };
    case 'store_pending_reviews':
      return {
        ...base,
        title: `${int(n)} تقييم زبون بانتظار الاعتماد`,
        desc: sample ? `تقييمات جديدة على: ${sample}` : 'راجع تقييمات المتجر واعتمدها لتظهر للزبائن.',
      };
    case 'quarantine_returns':
      return {
        ...base,
        title: `${int(n)} صنف مرتجع في مخزن الفحص`,
        desc: 'مرتجعات بانتظار الفحص للبتّ بإعادتها للمخزون الصالح أو إعدامها.',
      };
    case 'unallocated_parties':
      return {
        ...base,
        title: `${int(n)}${plus} طرف لديه دفعات غير مخصصة على فواتير`,
        desc: 'خصّص الدفعات المقدمة لتظهر أعمار الذمم وكشوف الحساب بدقة.',
      };
    case 'replacement_alerts':
      return {
        ...base,
        title: `${int(n)} صنف تغيّرت تكلفة استبداله`,
        desc: sample ? `راجع هوامش الربح وأسعار البيع لـ: ${sample}` : 'راجع تكلفة الاستبدال مقارنة بأسعار البيع الحالية.',
      };
    default:
      return {
        ...base,
        title: `${int(n)} تنبيه نشط`,
        desc: sample || 'راجع التفاصيل في الشاشة المعنية.',
      };
  }
}

async function fetchSmartAlerts(cid, baseCurrency) {
  const res = await get(`/api/v2/companies/${cid}/alerts-summary`);
  const data = res?.item || res || {};
  const rawAlerts = Array.isArray(data.alerts) ? data.alerts : [];
  const serverPrefs = data.prefs && typeof data.prefs === 'object' ? data.prefs : null;

  // مزامنة حالات التأجيل من الخادم (مصدر الحقيقة عبر الأجهزة) مع حفظ نسخة محلية سريعة
  if (serverPrefs) {
    writePrefs(serverPrefs);
  }

  return rawAlerts
    .map((raw) => formatAlert(raw, baseCurrency))
    .sort((a, b) => TIER[a.tier].order - TIER[b.tier].order);
}

/** ينشئ زر الجرس للشريط العلوي ويدير لوحة مركز التنبيهات الذكي. */
export function createNotificationsBell() {
  let alerts = [];
  let loaded = false;
  let loading = false;

  const badge = h('span.qd-bell-badge', { hidden: true });
  const button = h('button.qd-icon-btn.qd-bell-btn', {
    type: 'button',
    title: 'مركز التنبيهات',
    'aria-label': 'مركز التنبيهات',
    on: { click: () => openPanel() },
  }, icon('bell'), badge);

  function updateBadge() {
    const prefs = readPrefs();
    const active = alerts.filter((a) => !isSuppressed(a, prefs));
    const urgentCount = active.filter((a) => a.tier === 'urgent').length;
    badge.hidden = active.length === 0;
    badge.textContent = active.length > 99 ? '99+' : String(active.length);
    badge.classList.toggle('is-urgent', urgentCount > 0);
    button.setAttribute('aria-label', active.length ? `مركز التنبيهات (${active.length} تنبيه نشط)` : 'مركز التنبيهات');
  }

  async function refresh() {
    const { companyId, me } = getState();
    if (!companyId || loading) return;
    loading = true;
    const company = me?.companies?.find((c) => c.company_id === companyId);
    try {
      alerts = await fetchSmartAlerts(companyId, company?.base_currency || 'LYD');
      loaded = true;
    } catch {
      /* لا نُعطّل الواجهة عند انقطاع الشبكة المؤقت */
    } finally {
      loading = false;
      updateBadge();
    }
  }

  async function syncStateToServer(alertId, mode, sig, untilMs) {
    const { companyId } = getState();
    if (!companyId) return;
    const payload = mode === 'clear'
      ? { alert_id: alertId, mode: 'clear' }
      : { alert_id: alertId, mode, sig: sig || '', until_at: new Date(untilMs).toISOString() };
    try {
      const res = await command(`/api/v2/companies/${companyId}/commands/notifications.set_state`, payload, {
        intent: `notif:${alertId}:${mode}:${untilMs || 0}`,
      });
      if (!res?.ok) {
        /* تبقى النسخة المحلية نشطة إلى حين إعادة المزامنة */
      }
    } catch {
      /* تبقى النسخة المحلية نشطة إلى حين عودة الاتصال */
    }
  }

  function openPanel() {
    openDialog((panel, close) => {
      let filter = 'all';
      let showSnoozed = false;

      const snoozeAlert = (a, ms, mode) => {
        const until = Date.now() + ms;
        const prefs = readPrefs();
        prefs[a.id] = { until, sig: a.sig, mode };
        writePrefs(prefs);
        updateBadge();
        paint();
        syncStateToServer(a.id, mode, a.sig, until);
      };

      const unsnoozeAlert = (a) => {
        const prefs = readPrefs();
        delete prefs[a.id];
        writePrefs(prefs);
        updateBadge();
        paint();
        syncStateToServer(a.id, 'clear', '', 0);
      };

      const renderCard = (a, suppressed) => h(`article.qd-nf-card.tier-${a.tier}`, {},
        h('div.qd-nf-top', {},
          h('div.qd-nf-ttl-wrap', {},
            h('span.qd-nf-ic', { 'aria-hidden': 'true' }, icon(a.icon, { size: 17 })),
            h('h3', {}, a.title)),
          h(`span.qd-nf-tier.tier-${a.tier}`, {}, TIER[a.tier].label)),
        h('p.qd-nf-desc', {}, a.desc),
        h('div.qd-nf-actions', {},
          h('button.qd-btn-primary.qd-nf-open', {
            type: 'button',
            on: { click: () => { close(); navigate(a.href); } },
          }, 'فتح'),
          suppressed
            ? h('button.qd-btn-secondary', { type: 'button', on: { click: () => unsnoozeAlert(a) } }, 'إلغاء التأجيل')
            : [
                h('button.qd-btn-secondary.qd-nf-done', {
                  type: 'button',
                  on: { click: () => snoozeAlert(a, 24 * 60 * 60 * 1000, 'done') },
                }, 'تم ✓'),
                h('span.qd-nf-snooze', {},
                  h('span.qd-nf-sn-lbl', {}, 'ذكّرني:'),
                  ...SNOOZE_OPTIONS.map((opt) => h('button.qd-nf-sn-btn', {
                    type: 'button',
                    on: { click: () => snoozeAlert(a, opt.ms, opt.key) },
                  }, opt.label))),
              ]));

      const paint = () => {
        const prefs = readPrefs();
        const active = alerts.filter((a) => !isSuppressed(a, prefs));
        const snoozed = alerts.filter((a) => isSuppressed(a, prefs));
        const pool = showSnoozed ? snoozed : active;
        const shown = filter === 'all' ? pool : pool.filter((a) => a.tier === filter);

        const countOf = (t) => pool.filter((a) => a.tier === t).length;
        const tabBtn = (key, label, cnt) => h(`button.qd-nf-tab${filter === key ? '.on' : ''}`, {
          type: 'button',
          on: { click: () => { filter = key; paint(); } },
        }, label, cnt > 0 ? h('b', {}, String(cnt)) : null);

        mount(panel, [
          h('div.qd-nf-head', {},
            h('div.qd-nf-htitle', {}, icon('bell', { size: 19 }), h('h2', {}, `مركز التنبيهات (${int(active.length)})`)),
            h('div.qd-nf-htools', {},
              snoozed.length ? h('button.qd-link-btn', {
                type: 'button',
                on: { click: () => { showSnoozed = !showSnoozed; filter = 'all'; paint(); } },
              }, showSnoozed ? `النشطة (${int(active.length)})` : `المؤجّلة (${int(snoozed.length)})`) : null,
              h('button.qd-btn-secondary', {
                type: 'button',
                disabled: loading,
                on: { click: async () => { await refresh(); paint(); } },
              }, loading ? 'جاري التحديث…' : 'تحديث'),
              h('button.qd-icon-btn', { type: 'button', 'aria-label': 'إغلاق', on: { click: () => close() } }, icon('x')))),
          h('div.qd-nf-tabs', { role: 'tablist', 'aria-label': 'تصفية التنبيهات' },
            tabBtn('all', 'الكل', pool.length),
            tabBtn('urgent', 'عاجل', countOf('urgent')),
            tabBtn('important', 'مهم', countOf('important')),
            tabBtn('followup', 'للمتابعة', countOf('followup'))),
          loading && !loaded
            ? h('p.qd-muted.qd-nf-empty', {}, 'جاري فحص التنبيهات…')
            : shown.length
              ? h('div.qd-nf-list', {}, ...shown.map((a) => renderCard(a, showSnoozed)))
              : h('div.qd-nf-empty', {},
                  icon('check-circle-2', { size: 36 }),
                  h('b', {}, showSnoozed ? 'لا توجد تنبيهات مؤجّلة' : 'كل شيء على ما يرام'),
                  h('p.qd-muted', {}, showSnoozed ? 'كل التنبيهات النشطة معروضة في القائمة الرئيسية.' : 'لا توجد تنبيهات تتطلب انتباهك حالياً في هذا التصنيف.')),
        ]);
      };

      paint();
      if (!loaded) refresh().then(paint);
    }, { wide: true });
  }

  // فحص أولي هادئ + تحديث دوري كل 90 ثانية وعند العودة للتبويب
  let lastAutoAt = 0;
  const autoRefresh = () => {
    if (!document.body.contains(button)) {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
      return;
    }
    if (document.hidden) return;
    const now = Date.now();
    if (now - lastAutoAt < 30000) return;
    lastAutoAt = now;
    refresh();
  };
  const onVis = () => { if (!document.hidden) autoRefresh(); };
  setTimeout(() => { if (document.body.contains(button)) { lastAutoAt = Date.now(); refresh(); } }, 350);
  const timer = setInterval(autoRefresh, 90000);
  document.addEventListener('visibilitychange', onVis);

  return { button, refresh, open: openPanel };
}
