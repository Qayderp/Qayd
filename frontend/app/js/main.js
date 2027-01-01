// نقطة الدخول: الدخول، اختيار الشركة والفرع، الهيكل (شريط علوي + شريط جانبي/سفلي)، والموجّه (R6-0 T4).
import { get, post, setSignInHandler, clearEtagCache } from './api.js';
import { h, mount } from './dom.js';
import { icon } from './icons.js';
import { qaydLogoSvg } from './theme-registry.js';
import { TABS, sectionForPath } from './nav.js';
import {
  getState, subscribe, setMe, setCompany, setBranches, setBranch, setPermissions,
  setTheme, setUiTheme, setPrivacyMasked, hasAny,
} from './state.js';
import { mountRouter, navigate, currentPath, render as rerenderRoute } from './router.js';
import { renderAuthFlow, setOnSignedIn } from './pages/auth.js';
import { renderOnboarding } from './pages/onboarding.js';
import { openDialog } from './components/dialog.js';
import { openQuickJump, bindQuickJumpShortcut, recordRecentRoute, clearQuickJumpCache } from './components/quick-jump.js';
import { bindShortcutsHelp } from './components/shortcuts-help.js';
import { createNotificationsBell } from './components/notifications.js';
import './pages/index.js';
import { mountDocDock, exitDocFocus } from './components/doc-workspace.js';

const app = document.getElementById('app');

setUiTheme(getState().uiTheme);
setTheme(getState().theme);
setPrivacyMasked(getState().privacyMasked);

// مسارات روابط البريد (verify/reset/mfa-reset/mfa-cancel/invitation) تُقدَّم من static.js كـindex.html
// نفسه على مسار خادم حقيقي (لا هاش SPA)؛ تُميَّز هنا بـlocation.pathname، والرمز نفسه في location.hash.
const LINK_PATHS = { '/verify': 'verify', '/reset': 'reset', '/mfa-reset': 'mfa-reset', '/mfa-cancel': 'mfa-cancel', '/invitation': 'invitation' };

const isFullscreenHash = (h) => h === '#/pos-display' || h === '#/pos-display/' || h === '#/price-kiosk' || h === '#/price-kiosk/';
let inFullscreenMode = false;
let fullscreenCleanup = null;
let companySwitchSeq = 0;

window.addEventListener('hashchange', () => {
  const nextFs = isFullscreenHash(location.hash);
  if (nextFs || inFullscreenMode) {
    boot();
  }
});

setOnSignedIn(() => { boot(); });

// تُستدعى عند أي SIGN_IN_REQUIRED (ليس فقط فحص الدخول الأول)؛ تعرض شاشة الدخول ولا تُعيد boot()
// مباشرة (لو أعادت boot() لعاد /auth/me فيُعيد السبب نفسه: حلقة 401 لا تنتهي — وُجدت واختُبرت).
setSignInHandler(() => {
  const wasSignedIn = Boolean(getState().me);
  setMe(null);
  clearQuickJumpCache();
  renderAuthFlow(app, 'login', wasSignedIn
    ? { notice: 'انتهت جلستك. سجّل الدخول مجدداً للمتابعة من حيث توقفت.' }
    : undefined);
});

async function boot() {
  const linkKind = LINK_PATHS[location.pathname];
  if (linkKind) { renderAuthFlow(app, linkKind); return; }

  if (fullscreenCleanup) { try { fullscreenCleanup(); } catch {} fullscreenCleanup = null; }
  inFullscreenMode = false;
  mount(app, h('div.qd-loading', {}, 'تحميل...'));
  // شاشة الزبون (Customer Display) تعمل بملء الشاشة عبر BroadcastChannel بدون تبويبات أو جلسة مستخدم.
  if (location.hash === '#/pos-display' || location.hash === '#/pos-display/') {
    inFullscreenMode = true;
    const { renderCustomerDisplay } = await import('./pages/pos-display.js');
    fullscreenCleanup = renderCustomerDisplay(app) || null;
    return;
  }
  // كشك فحص السعر الذاتي للزبون (Price Checker Kiosk) بملء الشاشة بجلسة الجهاز المسجّل.
  if (location.hash === '#/price-kiosk' || location.hash === '#/price-kiosk/') {
    inFullscreenMode = true;
    const [{ readyDevice }, { renderPriceKiosk }] = await Promise.all([
      import('./pos-device.js'),
      import('./pages/price-kiosk.js'),
    ]);
    const ready = await readyDevice().catch(() => null);
    const me = getState().me;
    const curCo = me?.companies?.find((c) => c.company_id === getState().companyId) || me?.companies?.[0];
    const currency = ready?.me?.currency || ready?.me?.base_currency || curCo?.base_currency || 'د.ل';
    fullscreenCleanup = renderPriceKiosk(app, { store: ready?.me?.companyName || ready?.me?.label || curCo?.name || 'قيد', currency }) || null;
    return;
  }
  // R6-5 (P20): متصفح مسجَّل جهاز كاشير يفتح #/pos بملء الشاشة بجلسة الجهاز، بلا جلسة مستخدم ولا تبويبات.
  if (location.hash === '#/pos' || location.hash === '#/pos/') {
    const { readyDevice } = await import('./pos-device.js');
    const ready = await readyDevice().catch(() => null);
    if (ready?.me) {
      setSignInHandler(() => { location.reload(); }); // انتهت جلسة الجهاز: إعادة الفتح تجدّدها بالمفتاح
      const { renderTerminal } = await import('./pages/pos.js');
      renderTerminal(app, ready);
      return;
    }
  }
  let me;
  try {
    me = (await get('/api/v2/auth/me')).body;
  } catch (err) {
    if (err.code === 'SIGN_IN_REQUIRED') { renderAuthFlow(app, 'login'); return; }
    renderBootError(err);
    return;
  }
  setMe(me);
  const companies = me.companies || [];
  if (companies.length === 0) {
    // بعد الإنشاء: تُحفظ الشركة الجديدة كمختارة، وboot() يعيد قراءة me.companies فتظهر في المبدّل.
    renderOnboarding(app, { me, onCreated: (companyId) => { localStorage.setItem('qayd.company', companyId); boot(); } });
    return;
  }
  const saved = localStorage.getItem('qayd.company');
  const companyId = companies.some((c) => c.company_id === saved) ? saved : companies[0].company_id;
  try {
    await selectCompany(companyId);
  } catch (err) {
    renderBootError(err);
    return;
  }
  renderShell();
}

async function selectCompany(companyId) {
  const seq = ++companySwitchSeq;
  clearEtagCache();
  clearQuickJumpCache();
  setCompany(companyId);
  localStorage.setItem('qayd.company', companyId);
  const permsRes = await get(`/api/v2/companies/${companyId}/my-permissions`);
  if (seq !== companySwitchSeq) return false;
  setPermissions(permsRes.body.permissions || {});
  const branches = hasAny(['branches.view'])
    ? await get(`/api/v2/companies/${companyId}/branches`).then((r) => r.body.items || []).catch(() => [])
    : [];
  if (seq !== companySwitchSeq) return false;
  setBranches(branches);
  return true;
}

function renderBootError(err) {
  mount(app, h('div.qd-auth-stub', {},
    h('h1', {}, 'قيد'),
    h('p', {}, err?.message || 'تعذّر الاتصال بالخادم.'),
    h('div.qd-auth-links', {},
      h('button.qd-btn-primary', { type: 'button', on: { click: () => boot() } }, 'إعادة المحاولة'),
      h('button.qd-link-btn', {
        type: 'button',
        on: {
          click: async () => {
            await post('/api/v2/auth/logout', {}).catch(() => {});
            location.replace('/');
          },
        },
      }, 'تسجيل الخروج'),
    ),
  ));
}

// أقسام التبويب التي يملك المستخدم صلاحيتها (صلاحية القسم إن وُجدت، وإلا صلاحية التبويب) — نفس قاعدة router.js.
function visibleSections(tab) {
  return tab.sections.filter((s) => hasAny(s.permissions || tab.permissions));
}

function tabButton(tab, activeTabKey) {
  return h(`button.qd-nav-item${tab.key === activeTabKey ? '.active' : ''}`, {
    title: tab.label,
    on: { click: () => navigate(visibleSections(tab)[0].path) },
    'aria-current': tab.key === activeTabKey ? 'page' : null,
  }, icon(tab.icon), h('span', {}, tab.label));
}

function renderShell() {
  const state = getState();
  const visibleTabs = TABS.filter((t) => hasAny(t.permissions) && visibleSections(t).length > 0);
  let activeTabKey = sectionForPath(currentPath())?.tab?.key;
  let activePath = currentPath();

  const sidebarEl = h('nav.qd-sidebar', { 'aria-label': 'التبويبات' });
  const bottomNavEl = h('nav.qd-bottom-nav', { 'aria-label': 'التبويبات' });
  // أقسام التبويب الحالي (وُجد في R6-0 T9: لم يكن في الواجهة طريق لغير القسم الأول من كل تبويب،
  // فـ«الفروع» و«المخازن» و«دليل الحسابات» لا تُفتح إلا بكتابة الرابط).
  const sectionNavEl = h('nav.qd-section-tabs', { 'aria-label': 'الأقسام' });
  const sectionPrevBtn = h('button.qd-section-arrow', {
    type: 'button', 'aria-label': 'تمرير لليمين',
    on: { click: () => sectionNavEl.scrollBy({ left: 200, behavior: 'smooth' }) },
  }, '›');
  const sectionNextBtn = h('button.qd-section-arrow', {
    type: 'button', 'aria-label': 'تمرير لليسار',
    on: { click: () => sectionNavEl.scrollBy({ left: -200, behavior: 'smooth' }) },
  }, '‹');
  const sectionWrapEl = h('div.qd-section-tabs-wrap', {}, sectionPrevBtn, sectionNavEl, sectionNextBtn);
  const pageEl = h('div.qd-page-host');
  const contentEl = h('main.qd-content', { id: 'qd-main' }, sectionWrapEl, pageEl);

  function syncSectionArrows() {
    const over = sectionNavEl.scrollWidth > sectionNavEl.clientWidth + 6;
    sectionPrevBtn.hidden = !over;
    sectionNextBtn.hidden = !over;
  }

  function paintSections() {
    const tab = TABS.find((t) => t.key === activeTabKey);
    const sections = tab ? visibleSections(tab) : [];
    const hide = sections.length < 2;
    sectionNavEl.hidden = hide;
    sectionWrapEl.hidden = hide;
    sectionNavEl.replaceChildren(...(hide ? [] : sections.map((s) => h(`a.qd-section-tab${s.path === activePath ? '.active' : ''}`, {
      href: s.path,
      'aria-current': s.path === activePath ? 'page' : null,
    }, s.label))), ...(tab?.quick && sections.length > 1 && hasAny(tab.quick.permissions) ? [h('a.qd-section-tab.qd-section-quick', { href: tab.quick.path }, tab.quick.label)] : []));
    sectionNavEl.querySelector('.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    requestAnimationFrame(syncSectionArrows);
  }

  // الشريط السفلي يتسع لخمسة: إن زادت التبويبات يُعرض أول أربعة و«المزيد» يفتح الباقي في نافذة.
  // (وُجد في R6-0 T9: المالك على الجوال لم يكن يصل للمحاسبة ولا للإدارة إطلاقاً.)
  function moreButton() {
    const rest = visibleTabs.slice(4);
    const active = rest.some((t) => t.key === activeTabKey);
    return h(`button.qd-nav-item${active ? '.active' : ''}`, {
      'aria-haspopup': 'dialog',
      on: {
        click: () => openDialog((panel, close) => {
          mount(panel, [
            h('h2', {}, 'المزيد'),
            h('div.qd-more-list', {}, ...rest.map((t) => h(`button.qd-nav-item${t.key === activeTabKey ? '.active' : ''}`, {
              'aria-current': t.key === activeTabKey ? 'page' : null,
              on: { click: () => { close(); navigate(visibleSections(t)[0].path); } },
            }, icon(t.icon), h('span', {}, t.label)))),
          ]);
        }),
      },
    }, icon('menu'), h('span', {}, 'المزيد'));
  }

  function sidebarTabNode(t) {
    const btn = tabButton(t, activeTabKey);
    const secs = t.key === activeTabKey ? visibleSections(t) : [];
    if (secs.length < 2) return btn;
    return h('div.qd-nav-group.open', {},
      btn,
      h('div.qd-sidebar-sub', { 'aria-label': `أقسام ${t.label}` },
        ...secs.map((sec) => h(`a.qd-sub-link${sec.path === activePath ? '.active' : ''}`, {
          href: sec.path,
          'aria-current': sec.path === activePath ? 'page' : null,
        }, sec.label))
      )
    );
  }

  function paintNav() {
    sidebarEl.replaceChildren(...visibleTabs.map((t) => sidebarTabNode(t)));
    bottomNavEl.replaceChildren(...(visibleTabs.length > 5
      ? [...visibleTabs.slice(0, 4).map((t) => tabButton(t, activeTabKey)), moreButton()]
      : visibleTabs.map((t) => tabButton(t, activeTabKey))));
  }
  paintNav();

  const companySelect = h('select.qd-company-select', {
    on: {
      change: (e) => {
        selectCompany(e.target.value).then((applied) => { if (applied) { navigate('#/home'); renderShell(); } });
      },
    },
  }, ...(state.me.companies || []).map((c) => h('option', { value: c.company_id, selected: c.company_id === state.companyId || null }, c.name)));

  const branchSelect = h('select.qd-branch-select', {
    on: { change: (e) => { setBranch(e.target.value); rerenderRoute(); } },
  }, ...state.branches.map((b) => h('option', { value: b.id, selected: b.id === state.branchId || null }, b.name)));

  const themeToggle = h('button.qd-icon-btn.qd-theme-btn', {
    title: 'الوضع الليلي',
    on: {
      click: () => {
        setTheme(getState().theme === 'dark' ? 'light' : 'dark');
        themeToggle.replaceChildren(icon(getState().theme === 'dark' ? 'sun' : 'moon'));
      },
    },
  }, icon(getState().theme === 'dark' ? 'sun' : 'moon'));

  const userMenu = h('div.qd-user-menu', {},
    h('button.qd-icon-btn', { title: 'حسابي وإعدادات المظهر', 'aria-label': 'حسابي وإعدادات المظهر', on: { click: () => navigate('#/account') } }, icon('user-circle')),
    h('span', {}, state.me.displayName),
    h('button.qd-icon-btn', {
      title: 'تسجيل الخروج',
      on: {
        click: async () => {
          try { await post('/api/v2/auth/logout', {}); } catch { /* يخرج محلياً مهما كان */ }
          location.replace('/'); // لا تبقى صفحة المستخدم السابق في العنوان
        },
      },
    }, icon('log-out')),
  );

  const quickJumpBtn = h('button.qd-icon-btn.qd-qj-trigger', {
    type: 'button',
    title: 'انتقال سريع (Ctrl+K)',
    'aria-label': 'انتقال سريع',
    on: { click: () => openQuickJump() },
  }, icon('search'));
  bindQuickJumpShortcut();
  bindShortcutsHelp();

  const notifBell = createNotificationsBell();

  const privacyToggle = h('button.qd-icon-btn.qd-privacy-btn', {
    type: 'button',
    title: 'وضع الخصوصية (إخفاء الأرقام)',
    'aria-label': 'وضع الخصوصية',
    'aria-pressed': String(getState().privacyMasked),
    on: {
      click: () => {
        setPrivacyMasked(!getState().privacyMasked);
      },
    },
  }, icon('eye'));

  let sidebarCollapsed = false;
  try { sidebarCollapsed = localStorage.getItem('qayd_sidebar_collapsed') === '1'; } catch { /* ignore */ }

  let shellEl = null;
  const sidebarToggleBtn = h('button.qd-icon-btn.qd-sidebar-toggle', {
    type: 'button',
    title: sidebarCollapsed ? 'فتح القائمة الجانبية' : 'طي القائمة الجانبية',
    'aria-label': sidebarCollapsed ? 'فتح القائمة الجانبية' : 'طي القائمة الجانبية',
    'aria-expanded': String(!sidebarCollapsed),
    on: {
      click: () => {
        sidebarCollapsed = !sidebarCollapsed;
        try { localStorage.setItem('qayd_sidebar_collapsed', sidebarCollapsed ? '1' : '0'); } catch { /* ignore */ }
        if (shellEl) shellEl.classList.toggle('is-sidebar-collapsed', sidebarCollapsed);
        const lbl = sidebarCollapsed ? 'فتح القائمة الجانبية' : 'طي القائمة الجانبية';
        sidebarToggleBtn.title = lbl;
        sidebarToggleBtn.setAttribute('aria-label', lbl);
        sidebarToggleBtn.setAttribute('aria-expanded', String(!sidebarCollapsed));
        requestAnimationFrame(syncSectionArrows);
      },
    },
  }, icon('panel-right'));

  subscribe((st) => {
    if (!shellEl || !shellEl.isConnected) return;
    themeToggle.replaceChildren(icon(st.theme === 'dark' ? 'sun' : 'moon'));
    privacyToggle.classList.toggle('is-active', st.privacyMasked);
    privacyToggle.setAttribute('aria-pressed', String(st.privacyMasked));
  });
  privacyToggle.classList.toggle('is-active', getState().privacyMasked);

  const topbar = h('header.qd-topbar', {},
    sidebarToggleBtn,
    h('div.qd-brand', {}, h('span.qd-brand-mark', {}, qaydLogoSvg(26)), h('span.qd-brand-text', {}, 'قيد', h('small.qd-brand-en', {}, 'QAYD'))),
    companySelect,
    state.branches.length ? branchSelect : null,
    h('div.qd-topbar-spacer'),
    quickJumpBtn,
    notifBell.button,
    privacyToggle,
    themeToggle,
    userMenu,
  );

  shellEl = h(`div.qd-shell${sidebarCollapsed ? '.is-sidebar-collapsed' : ''}`, {}, topbar, sidebarEl, contentEl, bottomNavEl);
  mount(app, shellEl);
  mountDocDock();

  paintSections();
  mountRouter(pageEl, {
    onRouteChange: (section) => {
      exitDocFocus();
      const tabKey = section.tab?.key ?? null;
      activePath = section.path;
      if (tabKey !== activeTabKey) {
        activeTabKey = tabKey;
        paintNav();
      } else {
        // تحديث الرابط النشط داخل القائمة الجانبية عند التنقل بين أقسام التبويب نفسه
        sidebarEl.querySelectorAll('a.qd-sub-link').forEach((link) => {
          const isCur = link.getAttribute('href') === activePath;
          link.classList.toggle('active', isCur);
          if (isCur) link.setAttribute('aria-current', 'page');
          else link.removeAttribute('aria-current');
        });
      }
      paintSections();
      recordRecentRoute(section);
    },
  });
}

boot();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  });
}
