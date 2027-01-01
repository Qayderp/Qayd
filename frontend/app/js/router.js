// موجّه بالهاش: يطابق المسار بقسم من nav.js، يتحقق من الصلاحية، ويستدعي صفحة مسجَّلة بـregisterPage أو registerLazyPage.
import { hasAny } from './state.js';
import { sectionForPath } from './nav.js';
import { renderForbidden } from './pages/forbidden.js';
import { pageEnter } from './motion.js';
import { resetRouteSignal } from './api.js';

const registry = new Map();
const lazyRegistry = new Map();
// مسارات مستقلة عن تبويبات nav.js (تُفتح من قائمة المستخدم لا من الشريط الجانبي). عضوية فقط، بلا صلاحية خاصة.
const STANDALONE = { '#/account': 'account' };

/** page: اسم الصفحة كما في nav.js (home, placeholder, branches...). render(container, section). */
export function registerPage(page, render) {
  registry.set(page, render);
}

/** يسجّل محمِّلاً كسولاً لصفحة غير محمَّلة مسبقاً؛ يُستدعى مرة واحدة عند أول زيارة لها. */
export function registerLazyPage(page, loader) {
  lazyRegistry.set(page, loader);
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
let renderSeq = 0;

function closeOpenDialogs() {
  const openDialogs = document.querySelectorAll('dialog[open]');
  for (const dlg of openDialogs) {
    try {
      dlg.close();
    } catch {
      dlg.removeAttribute('open');
    }
  }
}

async function resolvePage(page) {
  const direct = registry.get(page);
  if (direct) return direct;
  const loader = lazyRegistry.get(page);
  if (!loader) return null;
  await loader();
  lazyRegistry.delete(page);
  return registry.get(page) || null;
}

/** onChange(section) يُستدعى بعد كل تصيير ناجح، لتحديث التبويب النشط في الشريط الجانبي. */
export function mountRouter(el, { onRouteChange } = {}) {
  container = el;
  onChange = onRouteChange || null;
  window.addEventListener('hashchange', render);
  render();
}

export async function render() {
  if (!container) return;
  const seq = ++renderSeq;
  closeOpenDialogs();
  resetRouteSignal();
  const path = currentPath();

  const renderRouteError = (err) => {
    if (!container || seq !== renderSeq || err?.name === 'AbortError') return;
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

  if (STANDALONE[path]) {
    try {
      const renderPage = await resolvePage(STANDALONE[path]);
      if (seq !== renderSeq) return;
      if (renderPage) {
        renderPage(container, { path });
        pageEnter(container);
        onChange?.({ path, tab: null });
        return;
      }
    } catch (err) {
      renderRouteError(err);
      return;
    }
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

  let renderPage = null;
  try {
    renderPage = (await resolvePage(section.page)) || registry.get('placeholder');
  } catch (err) {
    renderRouteError(err);
    return;
  }
  if (seq !== renderSeq) return;

  if (!renderPage) {
    renderForbidden(container);
    pageEnter(container);
    onChange?.(section);
    return;
  }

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
