// موجّه بالهاش: يطابق المسار بقسم من nav.js، يتحقق من الصلاحية، ويستدعي صفحة مسجَّلة بـregisterPage.
import { hasAny } from './state.js';
import { sectionForPath } from './nav.js';
import { renderForbidden } from './pages/forbidden.js';
import { pageEnter } from './motion.js';
import { resetRouteSignal } from './api.js';

const registry = new Map();
// مسارات مستقلة عن تبويبات nav.js (تُفتح من قائمة المستخدم لا من الشريط الجانبي). عضوية فقط، بلا صلاحية خاصة.
const STANDALONE = { '#/account': 'account' };

/** page: اسم الصفحة كما في nav.js (home, placeholder, branches...). render(container, section). */
export function registerPage(page, render) {
  registry.set(page, render);
}

export function currentPath() {
  const hash = location.hash || '#/home';
  return hash.startsWith('#/') ? hash : '#/home';
}

export function navigate(path) {
  if (location.hash === path) render();
  else location.hash = path;
}

let container = null;
let onChange = null;

/** onChange(section) يُستدعى بعد كل تصيير ناجح، لتحديث التبويب النشط في الشريط الجانبي. */
export function mountRouter(el, { onRouteChange } = {}) {
  container = el;
  onChange = onRouteChange || null;
  window.addEventListener('hashchange', render);
  render();
}

export function render() {
  if (!container) return;
  resetRouteSignal();
  const path = currentPath();
  if (STANDALONE[path]) {
    const renderPage = registry.get(STANDALONE[path]);
    if (renderPage) { renderPage(container, { path }); pageEnter(container); onChange?.({ path, tab: null }); return; }
  }
  const section = sectionForPath(path);
  if (!section) {
    location.hash = '#/home';
    return;
  }
  if (!hasAny(section.permissions || section.tab.permissions)) {
    renderForbidden(container);
    pageEnter(container);
    onChange?.(section);
    return;
  }
  // صفحة مرخَّصة لكنها لم تُبنَ بعد (مثل accounts/branches قبل T7): تُعرَض كـ«يُبنى في R6-x»، لا كمنع صلاحية.
  const renderPage = registry.get(section.page) || registry.get('placeholder');
  if (!renderPage) {
    renderForbidden(container);
    pageEnter(container);
    onChange?.(section);
    return;
  }
  const renderRouteError = (err) => {
    if (!container || err?.name === 'AbortError') return;
    const card = document.createElement('section');
    card.className = 'qd-card qd-error-state';
    card.setAttribute('role', 'alert');
    const title = document.createElement('h2');
    title.textContent = 'تعذّر تحميل هذه الصفحة';
    const msg = document.createElement('p');
    msg.textContent = (err && err.message) ? String(err.message) : 'حدث خطأ غير متوقع أثناء جلب البيانات.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qd-btn qd-btn-primary';
    btn.textContent = 'إعادة المحاولة';
    btn.addEventListener('click', () => render());
    card.append(title, msg, btn);
    container.replaceChildren(card);
  };
  try {
    const maybePromise = renderPage(container, section);
    if (maybePromise && typeof maybePromise.then === 'function') {
      maybePromise.catch(renderRouteError);
    }
  } catch (err) {
    renderRouteError(err);
  }
  pageEnter(container);
  onChange?.(section);
}
