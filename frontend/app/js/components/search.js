// حقل بحث بتأخير 250ms وAbortController + زر مسح فوري ومنع الاستعلامات المكررة (الدفعة 13).
import { h } from '../dom.js';
import { icon } from '../icons.js';

/** searchInput({placeholder, delay, onQuery(value, signal)}) → عنصر <div> يحوي أيقونة وحقل بحث وزر مسح. */
export function searchInput({ placeholder = 'بحث...', delay = 250, onQuery } = {}) {
  let timer = null;
  let controller = null;
  let lastSent = '';
  const input = h('input.qd-search-input', { type: 'search', placeholder, autocomplete: 'off' });
  const clearBtn = h('button.qd-search-clear', {
    type: 'button',
    title: 'مسح البحث',
    'aria-label': 'مسح البحث',
    on: {
      click: () => {
        input.value = '';
        syncClear();
        fireNow('');
        input.focus();
      },
    },
  }, '×');

  function syncClear() {
    clearBtn.hidden = !input.value;
  }

  function fireNow(rawValue) {
    clearTimeout(timer);
    const clean = String(rawValue || '').trim();
    if (clean === lastSent) return;
    lastSent = clean;
    controller?.abort();
    controller = new AbortController();
    Promise.resolve(onQuery?.(clean, controller.signal)).catch((err) => {
      if (err?.name !== 'AbortError') throw err;
    });
  }

  input.addEventListener('input', () => {
    syncClear();
    const value = input.value;
    if (!value.trim()) {
      fireNow('');
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => fireNow(value), delay);
  });

  syncClear();
  return h('div.qd-search', {}, icon('search', { size: 16 }), input, clearBtn);
}
