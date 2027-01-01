// غلاف موحّد لتحرير الفواتير: وضع ملء الشاشة (Focus Mode) + الحفظ التلقائي المحلي (localStorage) + شريط التصغير العائم (Minimized Dock).
import { h, mount } from '../dom.js';
import { getState, subscribe } from '../state.js';
import { icon } from '../icons.js';

const STORAGE_PREFIX = 'qayd:v2:doc-drafts:';
const COUNTER_KEY = 'qayd:v2:doc-draft-seq';
const listeners = new Set();

let dockHost = null;
let focusActive = false;
let focusUserExpanded = true; // الافتراضي عند فتح أي فاتورة: ملء الشاشة مثل نقطة البيع
let pendingResumeKey = null;

function companyId() {
  return getState().companyId || 'default';
}

function storageKey() {
  return `${STORAGE_PREFIX}${companyId()}`;
}

function readAll() {
  try {
    const raw = localStorage.getItem(storageKey());
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAll(map) {
  try {
    const keys = Object.keys(map);
    if (!keys.length) localStorage.removeItem(storageKey());
    else localStorage.setItem(storageKey(), JSON.stringify(map));
  } catch {
    /* مساحة التخزين ممتلئة أو محظورة */
  }
  notifyDock();
}

function nextSeq() {
  try {
    const n = (Number(localStorage.getItem(COUNTER_KEY)) || 0) + 1;
    localStorage.setItem(COUNTER_KEY, String(n));
    return n;
  } catch {
    return Math.floor(Date.now() % 1000);
  }
}

const KIND_PREFIX = {
  sales: 'S',
  purchase: 'P',
  return: 'R',
  transfer: 'T',
  opening: 'O',
  purchase_return: 'PR',
};

const KIND_LABEL = {
  sales: 'فاتورة بيع',
  purchase: 'فاتورة شراء',
  return: 'مرتجع مبيعات',
  transfer: 'فاتورة مناقلة',
  opening: 'بضاعة أول المدة',
  purchase_return: 'مرتجع مشتريات',
};

export function makeDraftRef(kind, serverId = null) {
  const p = KIND_PREFIX[kind] || 'D';
  if (serverId) return `مسودة #${p}-${String(serverId).slice(0, 4).toUpperCase()}`;
  const seq = String(nextSeq()).padStart(2, '0');
  return `مسودة #${p}-${seq}`;
}

export function getLocalDraft(key) {
  const all = readAll();
  return all[key] || null;
}

export function listMinimizedDrafts() {
  const all = readAll();
  return Object.values(all)
    .filter((d) => d && d.minimized)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export function saveLocalDraft(entry) {
  if (!entry || !entry.key) return null;
  const all = readAll();
  const prev = all[entry.key];
  const saved = {
    key: entry.key,
    kind: entry.kind || prev?.kind || 'sales',
    route: entry.route || prev?.route || '#/sales/invoices',
    draftRef: entry.draftRef || prev?.draftRef || makeDraftRef(entry.kind || 'sales'),
    summary: entry.summary ?? prev?.summary ?? '',
    data: entry.data,
    minimized: entry.minimized ?? prev?.minimized ?? false,
    updatedAt: Date.now(),
  };
  all[entry.key] = saved;
  writeAll(all);
  return saved;
}

export function setDraftMinimized(key, minimized) {
  const all = readAll();
  if (!all[key]) return;
  all[key].minimized = Boolean(minimized);
  all[key].updatedAt = Date.now();
  writeAll(all);
}

export function clearLocalDraft(key) {
  if (!key) return;
  const all = readAll();
  if (all[key]) {
    delete all[key];
    writeAll(all);
  }
}

export function consumePendingResume(kind) {
  if (!pendingResumeKey) return null;
  const all = readAll();
  const entry = all[pendingResumeKey];
  if (entry && (!kind || entry.kind === kind)) {
    pendingResumeKey = null;
    return entry;
  }
  return null;
}

export function requestResumeDraft(entry) {
  if (!entry || !entry.key) return;
  pendingResumeKey = entry.key;
  setDraftMinimized(entry.key, false);
  const target = `${entry.route}?resume=${encodeURIComponent(entry.key)}`;
  if (window.location.hash === target) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    window.location.hash = target;
  }
}

export function getResumeParam() {
  const q = (window.location.hash.split('?')[1]) || '';
  return new URLSearchParams(q).get('resume');
}

// ——— وضع ملء الشاشة للفواتير (Focus Mode) ———
function applyFocusClass() {
  document.body.classList.toggle('qd-doc-focus', focusActive && focusUserExpanded);
}

export function enterDocFocus() {
  focusActive = true;
  applyFocusClass();
}

export function exitDocFocus() {
  focusActive = false;
  applyFocusClass();
}

export function toggleDocFocus() {
  focusUserExpanded = !focusUserExpanded;
  applyFocusClass();
  return focusUserExpanded;
}

export function isDocFocused() {
  return focusActive && focusUserExpanded;
}

// ——— أزرار التحكم بأسلوب النوافذ (تصغير / ملء الشاشة / إغلاق) ———
export function docWindowControls({ onMinimize, onClose, canMinimize = true } = {}) {
  const expandBtn = h('button.qd-doc-wbtn', {
    type: 'button',
    title: isDocFocused() ? 'إظهار القوائم' : 'ملء الشاشة',
    'aria-label': 'تبديل ملء الشاشة',
    on: {
      click: () => {
        const full = toggleDocFocus();
        expandBtn.title = full ? 'إظهار القوائم' : 'ملء الشاشة';
        expandBtn.classList.toggle('is-active', full);
      },
    },
  }, '⛶');
  expandBtn.classList.toggle('is-active', isDocFocused());

  return h('div.qd-doc-win', { role: 'group', 'aria-label': 'تحكم نافذة الفاتورة' },
    canMinimize && onMinimize ? h('button.qd-doc-wbtn', {
      type: 'button',
      title: 'تصغير لأسفل الشاشة',
      'aria-label': 'تصغير الفاتورة',
      on: { click: onMinimize },
    }, '—') : null,
    expandBtn,
    onClose ? h('button.qd-doc-wbtn.qd-doc-wclose', {
      type: 'button',
      title: 'إغلاق والعودة للقائمة',
      'aria-label': 'إغلاق الفاتورة',
      on: { click: onClose },
    }, '×') : null);
}

// ——— شريط المسودات المصغّرة العائم أسفل الشاشة (Minimized Dock) ———
function renderDock() {
  if (!dockHost) return;
  const items = listMinimizedDrafts();
  dockHost.hidden = items.length === 0;
  if (!items.length) {
    mount(dockHost, []);
    return;
  }
  mount(dockHost, [
    h('div.qd-doc-dock-inner', { role: 'region', 'aria-label': 'الفواتير المصغّرة' },
      ...items.map((item) => h('div.qd-doc-dock-chip', {},
        h('button.qd-doc-dock-open', {
          type: 'button',
          title: 'استعادة الفاتورة',
          on: { click: () => requestResumeDraft(item) },
        },
          h('span.qd-doc-dock-dot', { 'aria-hidden': 'true' }),
          h('strong', {}, KIND_LABEL[item.kind] || 'مستند'),
          h('span.qd-doc-dock-ref', {}, item.draftRef || 'مسودة'),
          item.summary ? h('span.qd-doc-dock-sum', {}, item.summary) : null),
        h('button.qd-doc-dock-x', {
          type: 'button',
          title: 'إغلاق المسودة المصغّرة',
          'aria-label': 'إغلاق المسودة المصغّرة',
          on: {
            click: (e) => {
              e.stopPropagation();
              clearLocalDraft(item.key);
            },
          },
        }, icon('x', { size: 13 }))))),
  ]);
}

function notifyDock() {
  renderDock();
  for (const fn of listeners) {
    try { fn(); } catch { /* تجاهل */ }
  }
}

export function onDockChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function mountDocDock() {
  if (dockHost && dockHost.isConnected) {
    renderDock();
    return dockHost;
  }
  dockHost = h('div.qd-doc-dock', { hidden: true });
  document.body.appendChild(dockHost);
  subscribe(() => renderDock());
  renderDock();
  return dockHost;
}
