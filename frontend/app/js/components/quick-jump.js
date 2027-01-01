// لوحة الأوامر والقفز السريع (Ctrl+K / Cmd+K) — الدفعة 11 (محرك البحث الشامل الموحّد).
// تضم: آخر الشاشات المفتوحة + آخر عمليات البحث + إجراءات سريعة + بحث فوري في الأقسام
// + بحث حي موحّد بطلب واحد (/search) عبر الأصناف والعملاء والموردين والفواتير والطلبات والمشتريات والقيود والحسابات والشيكات حسب الصلاحيات فقط.
import { list } from '../api.js';
import { h, mount } from '../dom.js';
import { icon } from '../icons.js';
import { flatSections } from '../nav.js';
import { getState, hasAny, setTheme } from '../state.js';
import { navigate } from '../router.js';
import { openDialog } from './dialog.js';
import { openDailyClose, canUseDailyClose } from './daily-close.js';
import { openShortcutsHelp } from './shortcuts-help.js';

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

function normAr(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(FA_DIGITS.indexOf(d)))
    .toLowerCase()
    .replace(/[\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

const KIND_META = {
  product: { label: 'صنف', groupTitle: 'الأصناف والمنتجات', icon: 'package' },
  customer: { label: 'عميل', groupTitle: 'العملاء والموردون', icon: 'users' },
  supplier: { label: 'مورد', groupTitle: 'العملاء والموردون', icon: 'truck' },
  sales_invoice: { label: 'فاتورة بيع', groupTitle: 'المبيعات والطلبات', icon: 'receipt' },
  order: { label: 'طلب', groupTitle: 'المبيعات والطلبات', icon: 'shopping-bag' },
  store_order: { label: 'طلب متجر', groupTitle: 'المبيعات والطلبات', icon: 'store' },
  purchase_invoice: { label: 'فاتورة شراء', groupTitle: 'المشتريات', icon: 'receipt' },
  purchase_order: { label: 'أمر شراء', groupTitle: 'المشتريات', icon: 'layers' },
  journal_entry: { label: 'قيد', groupTitle: 'المحاسبة والشيكات', icon: 'landmark' },
  account: { label: 'حساب', groupTitle: 'المحاسبة والشيكات', icon: 'landmark' },
  cheque: { label: 'شيك', groupTitle: 'المحاسبة والشيكات', icon: 'wallet' },
};

function recentKey() {
  const { me, companyId } = getState();
  return `qayd.recent.v1:${me?.id || 'u'}:${companyId || 'c'}`;
}

function recentSearchKey() {
  const { me, companyId } = getState();
  return `qayd.recent-search.v1:${me?.id || 'u'}:${companyId || 'c'}`;
}

function loadRecent() {
  try {
    const raw = localStorage.getItem(recentKey());
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.slice(0, 5) : [];
  } catch {
    return [];
  }
}

function loadRecentSearches() {
  try {
    const raw = localStorage.getItem(recentSearchKey());
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x.trim().length >= 2).slice(0, 5) : [];
  } catch {
    return [];
  }
}

function saveRecentSearch(q) {
  const clean = String(q || '').trim();
  if (clean.length < 2) return;
  try {
    const prev = loadRecentSearches().filter((x) => normAr(x) !== normAr(clean));
    prev.unshift(clean);
    localStorage.setItem(recentSearchKey(), JSON.stringify(prev.slice(0, 5)));
  } catch { /* ignore storage quota errors */ }
}

export function recordRecentRoute(section) {
  if (!section?.path || section.path === '#/home') return;
  try {
    const prev = loadRecent().filter((r) => r.path !== section.path);
    prev.unshift({
      path: section.path,
      label: section.label || section.path,
      group: section.tab?.label || 'آخر الزيارات',
      icon: section.tab?.icon || 'clock',
    });
    localStorage.setItem(recentKey(), JSON.stringify(prev.slice(0, 5)));
  } catch { /* ignore storage quota errors */ }
}

function authorizedSections() {
  const items = flatSections()
    .filter((s) => hasAny(s.tab.permissions) && hasAny(s.permissions || s.tab.permissions))
    .map((s) => ({
      kind: 'section',
      label: s.label,
      group: s.tab.label,
      icon: s.tab.icon,
      path: s.path,
      hay: normAr(`${s.label} ${s.tab.label} ${s.path}`),
    }));
  items.push({
    kind: 'section',
    label: 'حسابي والأمان',
    group: 'الحساب',
    icon: 'user-circle',
    path: '#/account',
    hay: normAr('حسابي الامان كلمة المرور account'),
  });
  return items;
}

function buildQuickActions() {
  const actions = [];
  if (canUseDailyClose()) {
    actions.push({
      kind: 'action',
      label: 'مساعد إقفال اليوم (نهاية اليوم + ملخص واتساب)',
      group: 'إجراء سريع',
      icon: 'check-circle-2',
      hay: normAr('اقفال اليوم نهاية اليوم اغلاق ملخص واتساب daily close'),
      run: () => openDailyClose(),
    });
  }
  if (hasAny(['pos.sell', 'pos.view'])) {
    actions.push({
      kind: 'action',
      label: 'فتح شاشة الزبون (Customer Display)',
      group: 'نقطة البيع',
      icon: 'store',
      hay: normAr('شاشة الزبون عرض السلة customer display pos'),
      run: () => window.open(`${location.origin}${location.pathname}#/pos-display`, '_blank', 'noopener'),
    });
  }
  if (hasAny(['pos.sell', 'pos.view', 'catalog.view'])) {
    actions.push({
      kind: 'action',
      label: 'فتح كشك فحص السعر الذاتي (Price Kiosk)',
      group: 'نقطة البيع',
      icon: 'tag',
      hay: normAr('كشك فحص السعر الذاتي باركود سعر القطعة الصندوق price kiosk'),
      run: () => window.open(`${location.origin}${location.pathname}#/price-kiosk`, '_blank', 'noopener'),
    });
  }
  const isDark = getState().theme === 'dark';
  actions.push({
    kind: 'action',
    label: isDark ? 'التبديل إلى المظهر الفاتح' : 'التبديل إلى الوضع الليلي (الداكن)',
    group: 'المظهر',
    icon: isDark ? 'sun' : 'moon',
    hay: normAr('تبديل المظهر الوضع الليلي الداكن الفاتح theme dark light'),
    run: () => {
      const next = getState().theme === 'dark' ? 'light' : 'dark';
      setTheme(next);
      const btn = document.querySelector('.qd-topbar .qd-theme-btn');
      if (btn) btn.replaceChildren(icon(next === 'dark' ? 'sun' : 'moon'));
    },
  });
  actions.push({
    kind: 'action',
    label: 'دليل اختصارات لوحة المفاتيح (?)',
    group: 'مساعدة',
    icon: 'help-circle',
    hay: normAr('اختصارات لوحة المفاتيح مساعدة shortcuts help keyboard'),
    run: () => openShortcutsHelp(),
  });
  return actions;
}

// ذاكرة مؤقتة قصيرة (15 ثانية، حد 25 استعلاماً) لنتائج البحث الشامل لتسريع التراجع والكتابة المتكررة.
const searchCache = new Map();

export function clearQuickJumpCache() {
  searchCache.clear();
}

async function fetchGlobalRecords(cid, rawQuery, signal) {
  const q = rawQuery.trim();
  const nq = normAr(q);
  if (nq.length < 2 || !cid) return [];
  const uid = getState().me?.id || 'u';
  const cacheKey = `${uid}:${cid}:${nq}`;
  const hit = searchCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < 15_000) return hit.items;

  try {
    const res = await list(`/api/v2/companies/${cid}/search?q=${encodeURIComponent(q)}`, { signal });
    const rows = (res.items || []).map((r) => {
      const meta = KIND_META[r.kind] || { label: 'سجل', groupTitle: 'نتائج البحث', icon: 'search' };
      return {
        kind: 'record',
        entityKind: r.kind,
        groupTitle: meta.groupTitle,
        label: r.title || 'سجل',
        sub: r.subtitle || '',
        group: meta.label,
        icon: meta.icon,
        path: r.route || '#/home',
      };
    });
    if (searchCache.size >= 25) {
      const oldest = searchCache.keys().next().value;
      searchCache.delete(oldest);
    }
    searchCache.set(cacheKey, { ts: Date.now(), items: rows });
    return rows;
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return [];
  }
}

let isOpen = false;

export function openQuickJump() {
  if (isOpen) return;
  isOpen = true;
  const allSections = authorizedSections();
  const validPaths = new Set(allSections.map((s) => s.path));
  const recent = loadRecent().filter((r) => validPaths.has(r.path)).map((r) => ({ ...r, kind: 'recent' }));
  const recentQueries = loadRecentSearches();
  const actions = buildQuickActions();
  const cid = getState().companyId;

  let query = '';
  let idx = 0;
  let liveRecords = [];
  let searching = false;
  let timer = null;
  let controller = null;
  let reqSeq = 0;

  openDialog((panel, close) => {
    const done = () => {
      if (timer) clearTimeout(timer);
      controller?.abort();
      isOpen = false;
      close();
    };
    const listEl = h('div.qd-qj-list', { role: 'listbox', 'aria-label': 'نتائج الأوامر والبحث السريع' });

    function visibleGroups() {
      const q = normAr(query);
      const groups = [];
      if (!q) {
        if (recentQueries.length) {
          groups.push({
            title: 'آخر عمليات البحث',
            items: recentQueries.map((rq) => ({
              kind: 'recent-search',
              label: rq,
              group: 'بحث سابق',
              icon: 'clock',
              runQuery: rq,
            })),
          });
        }
        if (recent.length) groups.push({ title: 'آخر الشاشات المفتوحة', items: recent });
        if (actions.length) groups.push({ title: 'إجراءات سريعة', items: actions });
        groups.push({ title: 'الشاشات والأقسام', items: allSections.slice(0, 8) });
        return groups;
      }
      if (liveRecords.length) {
        const byTitle = new Map();
        for (const rec of liveRecords) {
          const title = rec.groupTitle || 'نتائج البحث الحي';
          if (!byTitle.has(title)) byTitle.set(title, []);
          byTitle.get(title).push(rec);
        }
        for (const [title, items] of byTitle.entries()) {
          groups.push({ title, items });
        }
      }
      const matchedActions = actions.filter((a) => a.hay.includes(q));
      if (matchedActions.length) groups.push({ title: 'إجراءات سريعة', items: matchedActions });
      const matchedSections = allSections.filter((s) => s.hay.includes(q)).slice(0, 8);
      if (matchedSections.length) groups.push({ title: 'الشاشات والأقسام', items: matchedSections });
      return groups;
    }

    function flatRows() {
      return visibleGroups().flatMap((g) => g.items);
    }

    function paintList() {
      const groups = visibleGroups();
      const rows = groups.flatMap((g) => g.items);
      if (idx >= rows.length) idx = Math.max(0, rows.length - 1);
      if (!rows.length) {
        mount(listEl, h('div.qd-qj-empty.qd-muted', {}, searching ? 'جارٍ البحث في سجلات النظام…' : 'لا توجد نتائج مطابقة لصلاحياتك.'));
        return;
      }
      const children = [];
      let cursor = 0;
      for (const grp of groups) {
        children.push(h('div.qd-qj-section-title', {}, grp.title));
        for (const it of grp.items) {
          const myIdx = cursor++;
          children.push(h(`button.qd-qj-item${myIdx === idx ? '.active' : ''}`, {
            type: 'button',
            role: 'option',
            'aria-selected': myIdx === idx ? 'true' : 'false',
            on: {
              mouseenter: () => { idx = myIdx; paintList(); },
              click: () => go(it),
            },
          },
          icon(it.icon || 'search', { size: 16 }),
          h('span.qd-qj-label', {},
            it.label,
            it.sub ? h('small.qd-qj-sub.qd-muted', {}, ` · ${it.sub}`) : null,
          ),
          h(`span.qd-qj-group${it.kind === 'action' ? '.is-action' : '.qd-muted'}`, {}, it.group)));
        }
      }
      if (searching) children.push(h('div.qd-qj-searching.qd-muted', {}, 'جارٍ البحث الشامل في السجلات…'));
      mount(listEl, children);
    }

    function scheduleLiveSearch(val) {
      if (timer) clearTimeout(timer);
      controller?.abort();
      const trimmed = val.trim();
      if (normAr(trimmed).length < 2) {
        reqSeq += 1;
        liveRecords = [];
        searching = false;
        paintList();
        return;
      }
      searching = true;
      paintList();
      const seq = ++reqSeq;
      timer = setTimeout(async () => {
        controller = new AbortController();
        try {
          const res = await fetchGlobalRecords(cid, trimmed, controller.signal);
          if (seq !== reqSeq || !panel.isConnected) return;
          liveRecords = res;
          searching = false;
          paintList();
        } catch (err) {
          if (err?.name === 'AbortError') return;
          if (seq !== reqSeq || !panel.isConnected) return;
          liveRecords = [];
          searching = false;
          paintList();
        }
      }, 200);
    }

    const input = h('input.qd-qj-input', {
      type: 'search',
      placeholder: 'ابحث عن صنف، باركود، عميل، هاتف، فاتورة (SI-)، طلب، قيد (JE-)، حساب، أو شاشة…',
      'aria-label': 'لوحة الأوامر والبحث الشامل',
      on: {
        input: (e) => {
          query = e.target.value;
          idx = 0;
          paintList();
          scheduleLiveSearch(query);
        },
        keydown: (e) => {
          const rows = flatRows();
          if (e.key === 'ArrowDown') { e.preventDefault(); if (rows.length) { idx = (idx + 1) % rows.length; paintList(); } }
          else if (e.key === 'ArrowUp') { e.preventDefault(); if (rows.length) { idx = (idx - 1 + rows.length) % rows.length; paintList(); } }
          else if (e.key === 'Enter') { e.preventDefault(); go(rows[idx]); }
          else if (e.key === 'Escape') { e.preventDefault(); done(); }
        },
      },
    });

    function go(item) {
      if (!item) return;
      if (item.kind === 'recent-search' && item.runQuery) {
        query = item.runQuery;
        input.value = query;
        idx = 0;
        paintList();
        scheduleLiveSearch(query);
        input.focus();
        return;
      }
      if (item.kind === 'record' && query.trim().length >= 2) {
        saveRecentSearch(query);
      }
      done();
      if (typeof item.run === 'function') item.run();
      else if (item.path) navigate(item.path);
    }

    panel.addEventListener('close', () => {
      if (timer) clearTimeout(timer);
      controller?.abort();
      isOpen = false;
    });
    mount(panel, [
      h('div.qd-qj-head', {},
        h('h2', {}, 'لوحة الأوامر والبحث الشامل'),
        h('span.qd-qj-kbd.qd-muted', { dir: 'ltr' }, 'Ctrl+K · ?'),
      ),
      input,
      listEl,
    ]);
    paintList();
    queueMicrotask(() => input.focus());
  }).finally(() => {
    if (timer) clearTimeout(timer);
    controller?.abort();
    isOpen = false;
  });
}

let bound = false;
export function bindQuickJumpShortcut() {
  if (bound) return;
  bound = true;
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      if (!document.querySelector('.qd-shell')) return;
      e.preventDefault();
      openQuickJump();
    }
  });
}
