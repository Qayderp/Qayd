// حالة التطبيق: المستخدم، الشركة، الفرع، الصلاحيات، النمط (فاتح/داكن)، الثيم البصري، ووضع الخصوصية.
import { normalizeUiTheme, syncThemeDom } from './theme-registry.js';

function safeGet(key, fallback = null) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function safeSet(key, val) {
  try {
    localStorage.setItem(key, val);
  } catch {
    /* ignore storage quota / private mode */
  }
}

const listeners = new Set();
const state = {
  me: null,
  companyId: null,
  branchId: null,
  branches: [],
  permissions: {},
  theme: safeGet('qayd.theme') === 'dark' ? 'dark' : 'light',
  uiTheme: normalizeUiTheme(safeGet('qayd.ui_theme', 'emerald')),
  privacyMasked: safeGet('qayd.privacy') === '1',
};

export function getState() {
  return state;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify() {
  for (const fn of listeners) fn(state);
}

export function setMe(me) {
  state.me = me;
  notify();
}

export function setCompany(companyId) {
  state.companyId = companyId;
  state.branchId = companyId ? (safeGet(`qayd.branch.${companyId}`) || null) : null;
  state.branches = [];
  state.permissions = {};
  notify();
}

export function setBranches(branches) {
  state.branches = branches || [];
  if (state.branchId && !branches.some((b) => b.id === state.branchId)) state.branchId = null;
  if (!state.branchId && branches && branches.length) {
    const def = branches.find((b) => b.is_default) || branches[0];
    state.branchId = def.id;
  }
  if (state.companyId && state.branchId) safeSet(`qayd.branch.${state.companyId}`, state.branchId);
  notify();
}

export function setBranch(branchId) {
  state.branchId = branchId;
  if (state.companyId) safeSet(`qayd.branch.${state.companyId}`, branchId || '');
  notify();
}

export function setPermissions(permissions) {
  state.permissions = permissions || {};
  notify();
}

/** صلاحية واحدة تكفي؛ قائمة فارغة أو غير مُعطاة = بلا قيد (عضوية فقط). */
export function hasAny(keys) {
  if (!keys || keys.length === 0) return true;
  return keys.some((k) => Object.hasOwn(state.permissions, k) && state.permissions[k] !== null);
}

export function setTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  safeSet('qayd.theme', state.theme);
  syncThemeDom(state.uiTheme, state.theme);
  notify();
}

export function setUiTheme(uiTheme) {
  state.uiTheme = normalizeUiTheme(uiTheme);
  safeSet('qayd.ui_theme', state.uiTheme);
  syncThemeDom(state.uiTheme, state.theme);
  notify();
}

export function setPrivacyMasked(masked) {
  state.privacyMasked = Boolean(masked);
  safeSet('qayd.privacy', state.privacyMasked ? '1' : '0');
  document.documentElement.classList.toggle('privacy-masked', state.privacyMasked);
  notify();
}
