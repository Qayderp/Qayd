// مكوّن الاختيار القابل للبحث الفوري (Combobox) — الدفعة 12.
// يدعم وضعين:
// 1. variantCombobox: بحث حي مباشر في /variants?q=... بدون حد 1000 متغير (مع AbortController + Debounce).
// 2. enhanceSelect: ترقية أي <select> قائم (عملاء، موردون، حسابات محاسبية) ليصبح قابلاً للبحث العربي الفوري
//    دون كسر أي منطق أو أحداث change موجودة في النماذج والنوافذ والتقارير.
import { h, mount } from '../dom.js';
import { list } from '../api.js';
import { getState } from '../state.js';

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

export function normAr(s) {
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

function variantDisplay(v) {
  const name = v.product_name || '';
  const lbl = v.label || '';
  const main = lbl && lbl !== name ? `${name} — ${lbl}` : (name || lbl || v.sku || 'صنف');
  return main;
}

/**
 * مكوّن اختيار متغير/صنف بالبحث الحي ضد /variants?q=... (يلغي حد 1000 متغير نهائياً).
 * يعيد عنصر حاوية يحمل الخاصية .value (قراءة/كتابة) لتوافق سلس مع النماذج.
 */
export function variantCombobox({
  value = '',
  initialLabel = '',
  placeholder = 'ابحث باسم الصنف أو الرمز أو SKU…',
  allowEmpty = false,
  emptyLabel = '— بند حر / اختياري —',
  onSelect = null,
} = {}) {
  let currentValue = value || '';
  let currentLabel = initialLabel || '';
  let items = [];
  let activeIdx = 0;
  let open = false;
  let loading = false;
  let timer = null;
  let controller = null;
  let seq = 0;

  const input = h('input.qd-combo-input', {
    type: 'text',
    value: currentLabel,
    placeholder,
    autocomplete: 'off',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
  });
  const clearBtn = h('button.qd-combo-clear', {
    type: 'button',
    title: 'مسح الاختيار',
    'aria-label': 'مسح الاختيار',
    on: {
      mousedown: (e) => {
        e.preventDefault();
        pick('', '', null);
        input.focus();
      },
    },
  }, '×');
  const menu = h('div.qd-combo-menu', { role: 'listbox' });
  const root = h('div.qd-combo', {}, h('div.qd-combo-wrap', {}, input, clearBtn), menu);

  function syncClear() {
    clearBtn.hidden = !currentValue && !input.value;
  }

  function setOpen(next) {
    open = next;
    root.classList.toggle('is-open', open);
    input.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function pick(val, lbl, itemObj) {
    currentValue = val || '';
    currentLabel = lbl || '';
    input.value = currentLabel;
    syncClear();
    setOpen(false);
    if (typeof onSelect === 'function') onSelect(currentValue, itemObj);
  }

  function paintMenu() {
    const rows = [];
    if (allowEmpty) {
      rows.push({ _empty: true, id: '', label: emptyLabel, sub: '' });
    }
    for (const v of items) {
      rows.push({
        id: v.id,
        label: variantDisplay(v),
        sub: [v.sku, Number(v.price) > 0 ? `${Number(v.price).toFixed(3)}` : ''].filter(Boolean).join(' · '),
        raw: v,
      });
    }
    if (activeIdx >= rows.length) activeIdx = Math.max(0, rows.length - 1);
    if (loading && !items.length) {
      mount(menu, h('div.qd-combo-empty', {}, 'جارٍ البحث…'));
      return;
    }
    if (!rows.length) {
      mount(menu, h('div.qd-combo-empty', {}, 'لا توجد أصناف مطابقة.'));
      return;
    }
    mount(menu, rows.map((r, i) => h(`button.qd-combo-item${i === activeIdx ? '.active' : ''}`, {
      type: 'button',
      role: 'option',
      'aria-selected': i === activeIdx ? 'true' : 'false',
      on: {
        mousedown: (e) => {
          e.preventDefault();
          if (r._empty) pick('', '', null);
          else pick(r.id, r.label, r.raw);
        },
        mouseenter: () => { activeIdx = i; },
      },
    },
    h('span.qd-combo-label', {}, r.label),
    r.sub ? h('span.qd-combo-sub', { dir: 'ltr' }, r.sub) : null)));
  }

  async function fetchVariants(qText) {
    const cid = getState().companyId;
    if (!cid) return;
    controller?.abort();
    controller = new AbortController();
    const my = ++seq;
    loading = true;
    paintMenu();
    try {
      const qs = qText ? `?q=${encodeURIComponent(qText)}` : '';
      const res = await list(`/api/v2/companies/${cid}/variants${qs}`, { signal: controller.signal });
      if (my !== seq) return;
      items = (res?.items || []).slice(0, 40);
      activeIdx = 0;
      loading = false;
      paintMenu();
    } catch (err) {
      if (err?.name === 'AbortError' || my !== seq) return;
      items = [];
      loading = false;
      paintMenu();
    }
  }

  function scheduleFetch(qText) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fetchVariants(qText), 200);
  }

  input.addEventListener('focus', () => {
    setOpen(true);
    if (!items.length) fetchVariants(currentValue ? '' : input.value.trim());
    else paintMenu();
  });

  input.addEventListener('input', () => {
    const q = input.value.trim();
    if (!q && currentValue) {
      currentValue = '';
      currentLabel = '';
      if (typeof onSelect === 'function') onSelect('', null);
    }
    syncClear();
    setOpen(true);
    scheduleFetch(q);
  });

  input.addEventListener('blur', () => {
    setTimeout(() => {
      setOpen(false);
      input.value = currentLabel;
      syncClear();
    }, 150);
  });

  input.addEventListener('keydown', (e) => {
    const total = (allowEmpty ? 1 : 0) + items.length;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) { setOpen(true); paintMenu(); return; }
      if (total) { activeIdx = (activeIdx + 1) % total; paintMenu(); }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (total) { activeIdx = (activeIdx - 1 + total) % total; paintMenu(); }
    } else if (e.key === 'Enter' && open) {
      e.preventDefault();
      if (allowEmpty && activeIdx === 0) pick('', '', null);
      else {
        const picked = items[allowEmpty ? activeIdx - 1 : activeIdx];
        if (picked) pick(picked.id, variantDisplay(picked), picked);
      }
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      setOpen(false);
      input.value = currentLabel;
    }
  });

  syncClear();
  Object.defineProperty(root, 'value', {
    get() { return currentValue; },
    set(v) {
      currentValue = v || '';
      if (!currentValue) { currentLabel = ''; input.value = ''; syncClear(); }
    },
  });
  return root;
}

/**
 * ترقية تدريجية لأي عنصر <select> قائم ليصبح قابلاً للبحث العربي الفوري (Combobox)
 * مع الإبقاء على <select> الأصلي متزامناً 100% مع .value وأحداث change.
 */
export function enhanceSelect(selectEl, { placeholder = 'ابحث للاختيار…', minOptions = 6 } = {}) {
  if (!selectEl || selectEl.tagName !== 'SELECT') return selectEl;
  const opts = Array.from(selectEl.options || []);
  if (opts.length < minOptions || selectEl.disabled) return selectEl;

  let open = false;
  let activeIdx = 0;
  let filtered = [];

  function readOptions() {
    return Array.from(selectEl.options || []).map((o) => ({
      value: o.value,
      label: o.textContent || '',
      disabled: o.disabled,
      hay: normAr(o.textContent || ''),
    }));
  }

  function currentText() {
    const sel = selectEl.options[selectEl.selectedIndex];
    return sel && sel.value ? sel.textContent : '';
  }

  const input = h('input.qd-combo-input', {
    type: 'text',
    value: currentText(),
    placeholder: currentText() || (selectEl.options[0]?.textContent || placeholder),
    autocomplete: 'off',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-label': selectEl.getAttribute('aria-label') || placeholder,
  });
  const clearBtn = h('button.qd-combo-clear', {
    type: 'button',
    title: 'مسح الاختيار',
    'aria-label': 'مسح الاختيار',
    on: {
      mousedown: (e) => {
        e.preventDefault();
        const hasEmpty = Array.from(selectEl.options).some((o) => o.value === '');
        if (hasEmpty) {
          selectEl.value = '';
          selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        input.value = '';
        syncClear();
        openMenu('');
        input.focus();
      },
    },
  }, '×');
  const menu = h('div.qd-combo-menu', { role: 'listbox' });
  selectEl.classList.add('qd-combo-native');
  const root = h('div.qd-combo', {}, selectEl, h('div.qd-combo-wrap', {}, input, clearBtn), menu);

  function syncClear() {
    clearBtn.hidden = !input.value;
  }

  function setOpen(next) {
    open = next;
    root.classList.toggle('is-open', open);
    input.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function choose(opt) {
    if (!opt || opt.disabled) return;
    selectEl.value = opt.value;
    input.value = opt.value ? opt.label : '';
    syncClear();
    setOpen(false);
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function paintMenu() {
    if (activeIdx >= filtered.length) activeIdx = Math.max(0, filtered.length - 1);
    if (!filtered.length) {
      mount(menu, h('div.qd-combo-empty', {}, 'لا توجد نتائج مطابقة.'));
      return;
    }
    const visible = filtered.slice(0, 60);
    mount(menu, visible.map((o, i) => h(`button.qd-combo-item${i === activeIdx ? '.active' : ''}${o.value === selectEl.value ? '.is-selected' : ''}`, {
      type: 'button',
      role: 'option',
      disabled: o.disabled,
      'aria-selected': o.value === selectEl.value ? 'true' : 'false',
      on: {
        mousedown: (e) => { e.preventDefault(); choose(o); },
        mouseenter: () => { activeIdx = i; },
      },
    }, h('span.qd-combo-label', {}, o.label))));
  }

  function openMenu(qText) {
    const nq = normAr(qText);
    const all = readOptions();
    if (!nq) {
      filtered = all;
    } else {
      const starts = [];
      const contains = [];
      for (const o of all) {
        if (!o.hay.includes(nq)) continue;
        if (o.hay.startsWith(nq)) starts.push(o);
        else contains.push(o);
      }
      filtered = starts.concat(contains);
    }
    activeIdx = 0;
    setOpen(true);
    paintMenu();
  }

  input.addEventListener('focus', () => {
    input.select();
    openMenu('');
  });
  input.addEventListener('input', () => {
    syncClear();
    openMenu(input.value);
  });
  input.addEventListener('blur', () => {
    setTimeout(() => {
      setOpen(false);
      input.value = currentText();
      syncClear();
    }, 150);
  });
  input.addEventListener('keydown', (e) => {
    const total = Math.min(filtered.length, 60);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) { openMenu(input.value); return; }
      if (total) { activeIdx = (activeIdx + 1) % total; paintMenu(); }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (total) { activeIdx = (activeIdx - 1 + total) % total; paintMenu(); }
    } else if (e.key === 'Enter' && open) {
      e.preventDefault();
      if (filtered[activeIdx]) choose(filtered[activeIdx]);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      setOpen(false);
      input.value = currentText();
    }
  });

  selectEl.addEventListener('change', () => {
    input.value = currentText();
    syncClear();
  });

  syncClear();
  return root;
}
