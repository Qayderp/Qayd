// المخزون ← الأصناف (R6-2 الجزء أ، حسب النموذج المعتمد R6-2A-inventory.html).
// القائمة من /items: بحث في الخادم بالاسم أو الرقم أو الباركود، وتصفية بالتتبع، والرصيد الكلي فيما يراه المستخدم.
// الضغط على صف يفتح بطاقة الصنف (الرصيد لكل مخزن، والوحدات والباركود). «+ صنف جديد» لصاحب catalog.manage.
import { h, mount } from '../dom.js';
import { list, post, command, clearEtagCache } from '../api.js';
import { hasAny } from '../state.js';
import { registerPage, navigate } from '../router.js';
import { renderTable } from '../components/table.js';
import { searchInput } from '../components/search.js';
import { openDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { errorBox, fieldErrorFor, unknownOutcomeNotice } from '../components/form.js';
import { icon } from '../icons.js';
import { money, int } from '../format.js';
import { renderItemCard, barcodeCell, loadUnitNames, loadFields, compressProductToWebp } from './item-card.js';
import { base, trackingChip, qty, num, loadAll, loadWarehouses } from './inventory-common.js';
import { itemFilters, itemsQuery, forgetLookups } from '../components/item-picker.js';


const FILTERS = [['', 'الكل'], ['serial', 'سيريال'], ['lot', 'دفعة']];
const FIELD_TYPE = { text: 'نص', number: 'رقم', list: 'قائمة', date: 'تاريخ', bool: 'نعم/لا' };
const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');


const COLUMNS = [
  { key: 'name', label: 'الصنف', render: (p) => h('div.qd-prod-cell', {}, p.image_url ? h('img.qd-prod-thumb', { src: p.image_url, alt: '', loading: 'lazy', decoding: 'async' }) : null, h('div', {}, h('div.qd-inv-name', {}, p.name), (p.category || p.brand) ? h('div.qd-muted.qd-inv-sub', {}, [p.category, p.brand].filter(Boolean).join(' · ')) : null)) },
  { key: 'code', label: 'الرقم', render: (p) => h('span.qd-code', { dir: 'ltr' }, p.code || '') },
  { key: 'barcode', label: 'الباركود', render: (p) => barcodeCell(p.barcode) },
  { key: 'tracking', label: 'التتبع', render: (p) => trackingChip(p.tracking, { service: p.kind === 'service' }) },
  { key: 'variants', label: 'الأشكال', render: (p) => int(p.variants) },
  { key: 'on_hand', label: 'الرصيد', render: (p) => (p.kind === 'service' ? h('span.qd-muted', {}, '—')
    : h('span', {}, h(`b${Number(p.on_hand) === 0 ? '.qd-inv-zero' : ''}`, {}, qty(p.on_hand)), ' ', h('span.qd-muted', {}, p.base_unit))) },
  { key: 'price', label: 'السعر', render: (p) => (p.price == null ? '' : money(p.price)) },
];

/** Cartesian product of selected attribute value arrays (capped at 200 per server limit). */
function cartesianCombos(groups, max = 200) {
  let acc = [[]];
  for (const g of groups) {
    const next = [];
    for (const prev of acc) {
      for (const item of g) {
        next.push([...prev, item]);
        if (next.length >= max) return next;
      }
    }
    acc = next;
  }
  return acc;
}

registerPage('products', (container) => {
  const canManage = hasAny(['catalog.manage']);
  // B6: شريط الفلاتر المشترك مع مكوّن الاختيار (الفئة شجرياً، البراند، المخزن ورصيده، التتبع)، والبحث في الخادم
  const f = { q: '', category: '', brand: '', tracking: '', warehouse: '', stock: '', le: 5 };
  let table = null;
  let warehouses = null;
  const listBox = h('div');
  const chips = h('div');
  const page = h('div.qd-page');
  const filtered = () => Boolean(f.q || f.category || f.brand || f.tracking || f.warehouse);

  const url = () => itemsQuery(f);

  async function paintChips() {
    if (!warehouses) warehouses = (await loadWarehouses().catch(() => [])).filter((w) => w.status === 'active');
    mount(chips, [
      h('div.qd-inv-filters', {}, ...FILTERS.map(([k, label]) => h(`button.qd-inv-fchip${f.tracking === k ? '.qd-on' : ''}`, {
        type: 'button', 'aria-pressed': f.tracking === k ? 'true' : 'false', on: { click: () => { f.tracking = k; paintChips(); load(); } },
      }, label))),
      itemFilters(f, (nf) => { Object.assign(f, nf); paintChips(); load(); }, { warehouses, withSearch: false, withTracking: false }),
    ]);
  }

  function load() {
    table = renderTable(listBox, {
      columns: COLUMNS,
      fetchPage: (after) => list(url(), { after }),
      emptyTitle: filtered() ? 'لا نتائج' : 'لا أصناف بعد',
      emptyMessage: f.q ? 'البحث بالاسم، أو برقم الصنف، أو بالباركود الكامل.' : (canManage ? 'أضف أول صنف من «+ صنف جديد».' : undefined),
    });
    // الصف كله يفتح البطاقة (تفويض حدث واحد، فلا تتغير بنية الجدول المشترك)
  }

  listBox.addEventListener('click', (e) => {
    const tr = e.target.closest('tbody tr');
    if (!tr || !table) return;
    const idx = Array.from(tr.parentNode.children).indexOf(tr);
    const row = table.getRows()[idx];
    if (row) showItem(row.id);
  });

  function showList() {
    mount(page, [
      h('div.qd-inv-head', {}, h('h1', {}, 'الأصناف'),
        canManage ? h('div.qd-kc-row', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: () => navigate('#/inventory/import') } }, 'استيراد من Excel'),
          h('button.qd-btn-primary', { type: 'button', on: { click: openAdd } }, '+ صنف جديد')) : null),
      h('div.qd-toolbar', {}, searchInput({ placeholder: 'ابحث بالاسم أو امسح الباركود...', onQuery: (v) => { f.q = v.trim(); load(); } })),
      chips,
      listBox,
    ]);
    paintChips();
  }

  function showItem(id, tab) {
    return renderItemCard(page, id, { canManage, tab, backButton });
  }

  function backButton() {
    return h('button.qd-link-btn.qd-inv-back', { type: 'button', on: { click: () => { showList(); load(); } } }, '‹ الأصناف');
  }

  async function openAdd() {
    const loadAllCategories = async () => {
      const out = [];
      let after = null;
      do {
        // eslint-disable-next-line no-await-in-loop
        const pg = await list(`${base()}/categories`, { after });
        out.push(...(pg.items || []));
        after = pg.next || null;
      } while (after);
      return out;
    };
    const [categories, rawUnits, brands, rawAttrs, rawFields] = await Promise.all([
      loadAllCategories().catch(() => []),
      loadUnitNames(),
      list(`${base()}/brands`).then((bp) => (bp.items || []).filter((b) => b.status !== 'inactive')).catch(() => []),
      loadAll('/attributes').catch(() => []),
      loadFields().catch(() => []),
    ]);
    const unitNames = rawUnits.filter((u) => u.status === 'active');
    let attrs = rawAttrs.slice();
    const activeFields = rawFields.filter((cf) => cf.status === 'active').sort((a, b) => a.position - b.position);

    const created = await openDialog((panel, close) => {
      const err = h('div');
      let busy = false;
      let activeTab = 'basic';

      // ——— 1. الأساسيات والصورة ———
      const name = h('input', { name: 'name', required: true, maxlength: 160, autocomplete: 'off', placeholder: 'مثلاً: قميص قطن صيفي' });
      const kind = h('select', { name: 'kind' }, h('option', { value: 'goods' }, 'بضاعة'), h('option', { value: 'material' }, 'خامة'), h('option', { value: 'service' }, 'خدمة'));
      const category = h('select', { name: 'category' }, h('option', { value: '' }, 'بلا فئة'),
        ...categories.filter((c) => c.status === 'active').sort((a, b) => String(a.code).localeCompare(String(b.code)))
          .map((c) => h('option', { value: c.id }, `${c.code} ${c.name}`)));
      const brand = h('select', { name: 'brand' }, h('option', { value: '' }, 'بلا براند'), ...brands.map((b) => h('option', { value: b.id }, b.name)));
      const addBrand = h('button.qd-link-btn', { type: 'button', on: { click: async () => {
        const nm = await openDialog((p2, c2) => {
          const inp = h('input', { maxlength: 60, 'aria-label': 'اسم البراند' });
          mount(p2, [h('h2', {}, 'براند جديد'), h('label.qd-inv-field', {}, h('span', {}, 'الاسم'), inp),
            h('div.qd-modal-actions', {}, h('button.qd-btn-secondary', { type: 'button', on: { click: () => c2(undefined) } }, 'إلغاء'),
              h('button.qd-btn-primary', { type: 'button', on: { click: () => c2(inp.value.trim()) } }, 'إضافة'))]);
          setTimeout(() => inp.focus(), 30);
        });
        if (!nm) return;
        const r = await command(`${base()}/commands/catalog.create_brand`, { name: nm }, { intent: `catalog.create_brand:${nm}` });
        if (!r.ok) { mount(err, errorBox(r.unknown ? 'لم تتأكد إضافة البراند. أعد فتح النافذة للتحقق.' : (r.error.code === 'CONFLICT' ? 'هذا البراند موجود.' : r.error.message))); return; }
        const id = (r.result?.result || r.result).id;
        brand.appendChild(h('option', { value: id, selected: true }, nm));
        brand.value = id;
        forgetLookups();
      } } }, '+ براند');
      const dict = h('datalist', { id: 'qd-unit-names' }, ...unitNames.map((u) => h('option', { value: u.name })));
      const unit = h('input', { name: 'unit', value: 'قطعة', required: true, maxlength: 20, list: 'qd-unit-names' });
      const price = h('input', { name: 'price', inputmode: 'decimal', dir: 'ltr', placeholder: '0.000' });
      const barcode = h('input', { name: 'barcode', dir: 'ltr', placeholder: 'فارغ = باركود داخلي يبدأ بـ 200', maxlength: 40 });
      const field = (label, input, hint) => h('label.qd-inv-field', {}, h('span', {}, label), input, hint ? h('small.qd-muted', {}, hint) : null);
      const barcodeWrap = field('الباركود', barcode);

      // صورة الصنف (اختيار ومعاينة فورية ثم ضغط WebP ورفع تلقائي بعد الحفظ)
      let selectedImageFile = null;
      let previewDataUrl = null;
      const imgFileIn = h('input.qd-sr-file', { type: 'file', accept: 'image/webp,image/jpeg,image/png', 'aria-label': 'اختيار صورة الصنف' });
      const imgPreviewBox = h('div.qd-img-pick-preview');
      const imgPickBtn = h('button.qd-btn-secondary', { type: 'button', on: { click: () => imgFileIn.click() } }, 'اختيار صورة');
      const imgClearBtn = h('button.qd-link-btn', { type: 'button', hidden: true, on: { click: () => {
        selectedImageFile = null;
        previewDataUrl = null;
        paintImagePreview();
      } } }, 'إزالة');
      const paintImagePreview = () => {
        if (previewDataUrl) {
          mount(imgPreviewBox, h('img', { src: previewDataUrl, alt: 'معاينة صورة الصنف' }));
          imgPickBtn.textContent = 'تغيير الصورة';
          imgClearBtn.hidden = false;
        } else {
          mount(imgPreviewBox, icon('package', { size: 24 }));
          imgPickBtn.textContent = 'اختيار صورة';
          imgClearBtn.hidden = true;
        }
      };
      imgFileIn.addEventListener('change', () => {
        const f0 = imgFileIn.files?.[0];
        imgFileIn.value = '';
        if (!f0) return;
        selectedImageFile = f0;
        const fr = new FileReader();
        fr.onload = () => {
          previewDataUrl = String(fr.result || '');
          paintImagePreview();
        };
        fr.readAsDataURL(f0);
      });
      paintImagePreview();

      // ——— 2. المتغيرات والسمات ———
      let useVariants = false;
      const selectedAttrIds = new Set();
      const selectedValIds = new Map(); // attrId -> Set(valId)
      const variantEdits = new Map(); // key(sorted valIds) -> { sku, price, barcode, excluded }
      const varToggle = h('input', { type: 'checkbox', 'aria-label': 'تفعيل المتغيرات لهذا الصنف' });
      const varBody = h('div.qd-var-body', { hidden: true });
      const varCountBadge = h('span.qd-add-badge', { hidden: true });

      const getActiveCombos = () => {
        if (!useVariants) return [];
        const groups = [];
        for (const a of attrs) {
          if (!selectedAttrIds.has(a.id) || a.creation_mode === 'never') continue;
          const set = selectedValIds.get(a.id);
          if (!set || !set.size) continue;
          const picked = (a.values || []).filter((v) => set.has(v.id)).map((v) => ({ attrId: a.id, id: v.id, label: v.value }));
          if (picked.length) groups.push(picked);
        }
        if (!groups.length) return [];
        return cartesianCombos(groups, 200);
      };

      const comboKey = (combo) => combo.map((x) => x.id).join('|');

      const updateTabBadges = () => {
        const combos = getActiveCombos().filter((c) => !variantEdits.get(comboKey(c))?.excluded);
        if (useVariants && combos.length) {
          varCountBadge.textContent = String(combos.length);
          varCountBadge.hidden = false;
        } else {
          varCountBadge.hidden = true;
        }
        barcodeWrap.hidden = useVariants;
      };

      const paintVariants = () => {
        varBody.hidden = !useVariants;
        updateTabBadges();
        if (!useVariants) return;

        const addAttrBtn = h('button.qd-link-btn', { type: 'button', on: { click: async () => {
          const resAttr = await openDialog((p2, c2) => {
            const an = h('input', { maxlength: 60, placeholder: 'مثلاً: المقاس أو اللون', 'aria-label': 'اسم السمة' });
            const av = h('input', { maxlength: 600, placeholder: 'القيم مفصولة بفاصلة: S، M، L، XL', 'aria-label': 'قيم السمة' });
            const am = h('select', { 'aria-label': 'نمط إنشاء المتغيرات' },
              h('option', { value: 'instantly' }, 'فوري — إنشاء كل المتغيرات عند حفظ الصنف (الافتراضي)'),
              h('option', { value: 'dynamically' }, 'ديناميكي — إنشاء المتغير تلقائياً عند الطلب'),
              h('option', { value: 'never' }, 'وصفي فقط — للعرض والمواصفات بلا متغيرات'));
            const aErr = h('div');
            mount(p2, [
              h('h2', {}, 'سمة جديدة للمتغيرات'),
              field('اسم السمة *', an),
              field('القيم *', av, 'افصل بين القيم بفاصلة (، أو ,)'),
              field('نمط إنشاء المتغيرات', am, 'مطابق لـ Odoo 18: فوري أو ديناميكي أو وصفي.'),
              aErr,
              h('div.qd-modal-actions', {},
                h('button.qd-btn-secondary', { type: 'button', on: { click: () => c2(undefined) } }, 'إلغاء'),
                h('button.qd-btn-primary', { type: 'button', on: { click: () => {
                  const vals = [...new Set(av.value.split(/[,،]/).map((s) => s.trim()).filter(Boolean))];
                  if (!an.value.trim() || !vals.length) { mount(aErr, errorBox('اكتب اسم السمة وقيمة واحدة على الأقل.')); return; }
                  c2({ name: an.value.trim(), values: vals, creation_mode: am.value });
                } } }, 'حفظ السمة')),
            ]);
            setTimeout(() => an.focus(), 30);
          });
          if (!resAttr) return;
          const r = await command(`${base()}/commands/catalog.define_attribute`, { key: `attr_${rid()}`, name: resAttr.name, values: resAttr.values, creation_mode: resAttr.creation_mode }, { intent: `catalog.define_attribute:${resAttr.name}` });
          if (!r.ok) { mount(err, errorBox(r.error?.message || 'تعذر حفظ السمة.')); return; }
          attrs = await loadAll('/attributes').catch(() => attrs);
          const createdAttr = attrs.find((x) => x.name === resAttr.name);
          if (createdAttr) {
            selectedAttrIds.add(createdAttr.id);
            selectedValIds.set(createdAttr.id, new Set((createdAttr.values || []).map((v) => v.id)));
          }
          paintVariants();
        } } }, '+ سمة جديدة');

        const attrCards = attrs.length
          ? attrs.map((a) => {
            const on = selectedAttrIds.has(a.id);
            if (!selectedValIds.has(a.id)) selectedValIds.set(a.id, new Set());
            const vSet = selectedValIds.get(a.id);
            const attrChk = h('input', { type: 'checkbox', checked: on, 'aria-label': `تفعيل سمة ${a.name}`, on: { change: (e) => {
              if (e.target.checked) {
                selectedAttrIds.add(a.id);
                if (!vSet.size) (a.values || []).forEach((v) => vSet.add(v.id));
              } else {
                selectedAttrIds.delete(a.id);
              }
              paintVariants();
            } } });
            return h(`div.qd-var-attr${on ? '.is-on' : ''}`, {},
              h('label.qd-var-attr-head', {}, attrChk, h('b', {}, a.name),
                a.creation_mode === 'dynamically' ? h('span.qd-chip', {}, 'ديناميكي') : (a.creation_mode === 'never' ? h('span.qd-chip.qd-muted', {}, 'وصفي') : null),
                h('small.qd-muted', {}, on ? `${vSet.size} مختارة` : `${(a.values || []).length} قيم`)),
              on ? h('div.qd-var-chips', {},
                ...(a.values || []).map((v) => {
                  const picked = vSet.has(v.id);
                  return h(`button.qd-var-chip${picked ? '.is-on' : ''}`, {
                    type: 'button', 'aria-pressed': picked ? 'true' : 'false',
                    on: { click: () => {
                      if (picked) vSet.delete(v.id); else vSet.add(v.id);
                      paintVariants();
                    } },
                  }, v.value);
                }),
              ) : null,
            );
          })
          : [h('p.qd-muted', {}, 'لا توجد سمات معرّفة بعد. أضف أول سمة (مثل اللون أو المقاس) من الزر أعلاه.')];

        const combos = getActiveCombos();
        const activeCombos = combos.filter((c) => !variantEdits.get(comboKey(c))?.excluded);

        const tableSection = combos.length
          ? h('div.qd-var-list-wrap', {},
            h('div.qd-var-list-head', {},
              h('b', {}, `التوليفات الناتجة (${activeCombos.length})`),
              combos.length !== activeCombos.length ? h('button.qd-link-btn', { type: 'button', on: { click: () => {
                variantEdits.forEach((v) => { v.excluded = false; });
                paintVariants();
              } } }, 'استعادة المحذوفة') : null),
            h('div.qd-table-wrap', {},
              h('table.qd-table.qd-var-table', {},
                h('thead', {}, h('tr', {}, h('th', {}, 'المتغير'), h('th', {}, 'السعر'), h('th', {}, 'الباركود'), h('th', {}, 'رمز الصنف'), h('th', {}, ''))),
                h('tbody', {}, ...activeCombos.map((combo) => {
                  const k = comboKey(combo);
                  if (!variantEdits.has(k)) variantEdits.set(k, { price: '', barcode: '', sku: '', excluded: false });
                  const ed = variantEdits.get(k);
                  const lbl = combo.map((x) => x.label).join(' / ');
                  return h('tr', {},
                    h('td', {}, h('b', {}, lbl)),
                    h('td', {}, h('input', { inputmode: 'decimal', dir: 'ltr', placeholder: price.value || 'السعر الأساسي', value: ed.price, 'aria-label': `سعر ${lbl}`, on: { input: (e) => { ed.price = e.target.value; } } })),
                    h('td', {}, h('input', { dir: 'ltr', maxlength: 40, placeholder: 'تلقائي 200…', value: ed.barcode, 'aria-label': `باركود ${lbl}`, on: { input: (e) => { ed.barcode = e.target.value; } } })),
                    h('td', {}, h('input', { dir: 'ltr', maxlength: 40, placeholder: 'تلقائي من رمز الصنف', value: ed.sku, 'aria-label': `رمز ${lbl}`, on: { input: (e) => { ed.sku = e.target.value; } } })),
                    h('td', {}, activeCombos.length > 1 ? h('button.qd-link-btn', { type: 'button', 'aria-label': `استبعاد ${lbl}`, on: { click: () => { ed.excluded = true; paintVariants(); } } }, '✕') : null),
                  );
                })),
              ),
            ),
          )
          : h('p.qd-muted', {}, attrs.some((a) => selectedAttrIds.has(a.id) && a.creation_mode === 'never') ? 'السمات المختارة وصفية فقط (لا تولّد متغيرات مستقلة) — سيُحفظ الصنف بمتغير واحد قياسي.' : 'اختر سمة واحدة على الأقل وحدد قيمها لتوليد جدول المتغيرات تلقائياً.');

        mount(varBody, [
          h('div.qd-var-top', {}, h('span.qd-muted', {}, 'اختر السمات من القاموس أو أضف سمة جديدة:'), addAttrBtn),
          h('div.qd-var-attrs', {}, ...attrCards),
          tableSection,
        ]);
      };

      varToggle.addEventListener('change', () => {
        useVariants = varToggle.checked;
        paintVariants();
      });

      // ——— 3. الوحدات والتتبع ———
      const tracking = h('select', { name: 'tracking' },
        h('option', { value: 'none' }, 'عادي: كمية فقط'), h('option', { value: 'lot' }, 'بالدفعة'),
        h('option', { value: 'expiry' }, 'دفعة وصلاحية'), h('option', { value: 'serial' }, 'رقم تسلسلي لكل قطعة'));
      const syncServiceState = () => {
        const isSvc = kind.value === 'service';
        tracking.disabled = isSvc;
        if (isSvc) tracking.value = 'none';
      };
      kind.addEventListener('change', syncServiceState);

      const unitsBox = h('div.qd-inv-units');
      const extra = [];
      const addUnit = () => {
        const row = { unit: h('input', { placeholder: 'كرتونة', maxlength: 20, 'aria-label': 'اسم الوحدة', list: 'qd-unit-names' }),
          factor: h('input', { inputmode: 'decimal', dir: 'ltr', placeholder: '12', 'aria-label': 'فيها من الوحدة الأساسية' }),
          price: h('input', { inputmode: 'decimal', dir: 'ltr', placeholder: 'السعر', 'aria-label': 'سعر الوحدة' }) };
        extra.push(row);
        const el = h('div.qd-inv-unit-row', {}, row.unit, row.factor, row.price,
          h('button.qd-link-btn', { type: 'button', 'aria-label': 'حذف الوحدة', on: { click: () => { extra.splice(extra.indexOf(row), 1); el.remove(); } } }, '✕'));
        unitsBox.appendChild(el);
      };

      // ——— 4. الحقول المخصصة ———
      const cfInputs = activeFields.map((cf) => {
        let inp;
        if (cf.type === 'list') {
          inp = h('select', { 'aria-label': cf.name }, h('option', { value: '' }, '—'), ...(cf.options || []).map((o) => h('option', { value: o }, o)));
        } else if (cf.type === 'bool') {
          inp = h('input', { type: 'checkbox', 'aria-label': cf.name });
        } else {
          inp = h('input', { 'aria-label': cf.name, ...(cf.type === 'date' ? { type: 'date' } : {}), ...(cf.type === 'number' ? { inputmode: 'decimal', dir: 'ltr' } : {}) });
        }
        return { cf, inp };
      });

      // ——— التبويبات ———
      const paneBasic = h('div.qd-add-pane', {},
        field('اسم الصنف *', name),
        h('div.qd-inv-grid', {}, field('النوع', kind), field('الفئة', category), field('الوحدة الأساسية *', unit), field('سعر البيع', price)),
        h('div.qd-inv-grid', {}, field('البراند', brand, null), h('div.qd-inv-field', {}, h('span', {}, '\u00a0'), addBrand)),
        barcodeWrap,
        h('div.qd-img-pick', {},
          imgFileIn,
          imgPreviewBox,
          h('div.qd-img-pick-meta', {},
            h('b', {}, 'صورة الصنف (اختياري)'),
            h('small.qd-muted', {}, 'تُضغط تلقائياً إلى WebP وتظهر في القائمة ونقطة البيع.'),
            h('div.qd-img-pick-actions', {}, imgPickBtn, imgClearBtn),
          ),
        ),
      );

      const paneVariants = h('div.qd-add-pane', { hidden: true },
        h('label.qd-var-switch', {}, varToggle, h('span', {}, h('b', {}, 'هذا الصنف له متغيرات (مقاس، لون، سعة...)'), h('small.qd-muted', {}, 'السمات تُحدّد عند إنشاء الصنف وتولّد كل التوليفات تلقائياً.'))),
        varBody,
      );

      const paneUnits = h('div.qd-add-pane', { hidden: true },
        field('التتبع', tracking, 'لا يتغير بعد أول حركة إلا بصلاحية خاصة.'),
        h('fieldset.qd-coa-fieldset', {}, h('legend', {}, 'وحدات أكبر'), unitsBox,
          h('button.qd-link-btn', { type: 'button', on: { click: addUnit } }, '+ وحدة أكبر (كرتونة، علبة...)'),
          h('small.qd-muted', {}, 'كل وحدة تأخذ باركوداً داخلياً يبدأ بـ 200، يُطبع على الملصق ويُباع بالمسح.')),
      );

      const paneFields = h('div.qd-add-pane', { hidden: true },
        activeFields.length
          ? h('div.qd-inv-grid', {}, ...cfInputs.map(({ cf, inp }) => h('label.qd-inv-field', {},
            h('span', {}, cf.name, ' ', h('small.qd-muted', {}, FIELD_TYPE[cf.type] || cf.type)), inp)))
          : h('div.qd-var-empty', {},
            h('p.qd-muted', {}, 'لا توجد حقول مخصصة معرّفة حالياً.'),
            h('button.qd-link-btn', { type: 'button', on: { click: () => { close(undefined); navigate('#/inventory/catalog-settings'); } } }, 'تعريف حقول في القاموس ←')),
      );

      const panes = { basic: paneBasic, variants: paneVariants, units: paneUnits, fields: paneFields };
      const tabDefs = [
        ['basic', 'الأساسيات والصورة', null],
        ['variants', 'المتغيرات', varCountBadge],
        ['units', 'الوحدات والتتبع', null],
        ...(activeFields.length ? [['fields', `حقول إضافية (${activeFields.length})`, null]] : [['fields', 'حقول إضافية', null]]),
      ];
      const tabBtns = {};
      const switchTab = (key) => {
        activeTab = key;
        Object.entries(panes).forEach(([k, el]) => { el.hidden = k !== key; });
        Object.entries(tabBtns).forEach(([k, btn]) => {
          btn.classList.toggle('is-active', k === key);
          btn.setAttribute('aria-selected', k === key ? 'true' : 'false');
        });
      };
      const tabsBar = h('div.qd-add-tabs', { role: 'tablist', 'aria-label': 'أقسام إنشاء الصنف' },
        ...tabDefs.map(([key, label, badge]) => {
          const btn = h(`button.qd-add-tab${key === activeTab ? '.is-active' : ''}`, {
            type: 'button', role: 'tab', 'aria-selected': key === activeTab ? 'true' : 'false',
            on: { click: () => switchTab(key) },
          }, label, badge);
          tabBtns[key] = btn;
          return btn;
        }),
      );

      const submit = h('button.qd-btn-primary', { type: 'submit' }, 'حفظ الصنف');

      const finishCreated = async (resObj) => {
        const pid = resObj?.id;
        if (!pid) { close(resObj); return; }
        const postWarnings = [];
        if (selectedImageFile) {
          try {
            const image = await compressProductToWebp(selectedImageFile);
            await post(`${base()}/items/${pid}/image`, { image });
            clearEtagCache();
          } catch {
            postWarnings.push('الصورة');
          }
        }
        const cfVals = cfInputs.map(({ cf, inp }) => {
          if (cf.type === 'bool') return inp.checked ? { field: cf.id, value: true } : null;
          const v = inp.value.trim();
          return v !== '' ? { field: cf.id, value: v } : null;
        }).filter(Boolean);
        if (cfVals.length) {
          const cfRes = await command(`${base()}/commands/catalog.set_field_values`, { product: pid, values: cfVals }, { intent: `catalog.set_field_values:${pid}` });
          if (!cfRes.ok) postWarnings.push('الحقول الإضافية');
        }
        previewDataUrl = null;
        close({ ...resObj, _postWarnings: postWarnings });
      };

      const send = async () => {
        mount(err, null);
        if (!name.value.trim()) {
          switchTab('basic');
          mount(err, errorBox('اكتب اسم الصنف أولاً.'));
          name.focus();
          return;
        }
        if (!unit.value.trim()) {
          switchTab('basic');
          mount(err, errorBox('حدد الوحدة الأساسية للصنف.'));
          unit.focus();
          return;
        }
        let optionsPayload = [];
        let variantsPayload = [{ values: [], ...(barcode.value.trim() ? { barcodes: [barcode.value.trim()] } : {}) }];

        if (useVariants) {
          const variantAttrs = attrs.filter((a) => selectedAttrIds.has(a.id) && a.creation_mode !== 'never' && (selectedValIds.get(a.id)?.size || 0) > 0);
          const neverAttrs = attrs.filter((a) => selectedAttrIds.has(a.id) && a.creation_mode === 'never' && (selectedValIds.get(a.id)?.size || 0) > 0);
          const combos = getActiveCombos().filter((c) => !variantEdits.get(comboKey(c))?.excluded);
          if (variantAttrs.length) {
            if (!combos.length) {
              switchTab('variants');
              mount(err, errorBox('فعّلت المتغيرات: اختر توليفة واحدة على الأقل، أو استعد التوليفات المحذوفة.'));
              return;
            }
            optionsPayload = variantAttrs.map((a) => a.id);
            variantsPayload = combos.map((combo) => {
              const ed = variantEdits.get(comboKey(combo)) || {};
              return {
                values: combo.map((x) => x.id),
                ...(ed.price && String(ed.price).trim() ? { price: num(ed.price) } : {}),
                ...(ed.sku && String(ed.sku).trim() ? { sku: String(ed.sku).trim() } : {}),
                ...(ed.barcode && String(ed.barcode).trim() ? { barcodes: [String(ed.barcode).trim()] } : {}),
              };
            });
          } else if (neverAttrs.length) {
            // السمات الوصفية (never) لا تولّد متغيرات ولا تُرسل ضمن optionsPayload حتى يتطابق cardinality(vals) = n_opts
            optionsPayload = [];
            variantsPayload = [{ values: [], ...(barcode.value.trim() ? { barcodes: [barcode.value.trim()] } : {}) }];
          } else {
            switchTab('variants');
            mount(err, errorBox('فعّلت المتغيرات: اختر سمة وقيمة واحدة على الأقل، أو أوقف خيار المتغيرات.'));
            return;
          }
        }

        const isService = kind.value === 'service';
        const t = tracking.value;
        const payload = {
          kind: kind.value, name: name.value.trim(), unit: unit.value.trim(),
          options: optionsPayload,
          variants: variantsPayload,
          ...(category.value ? { category: category.value } : {}),
          ...(brand.value ? { brand: brand.value } : {}),
          ...(price.value.trim() ? { price: num(price.value) } : {}),
          ...(!isService && t !== 'none' ? { tracking: t === 'serial' ? { track_serial: true, valuation: 'specific' } : { track_lot: true, ...(t === 'expiry' ? { track_expiry: true } : {}) } } : {}),
          ...(extra.length ? { units: extra.filter((r) => r.unit.value.trim()).map((r) => ({ unit: r.unit.value.trim(), factor: num(r.factor.value), ...(r.price.value.trim() ? { price: num(r.price.value) } : {}) })) } : {}),
        };
        busy = true; submit.disabled = true; submit.textContent = 'جارٍ الحفظ...';
        const r = await command(`${base()}/commands/catalog.create_product`, payload, { intent: 'catalog.create_product' });
        busy = false; submit.disabled = false; submit.textContent = 'حفظ الصنف';
        if (r.ok) { await finishCreated(r.result?.result || r.result); return; }
        if (r.unknown) { mount(err, unknownOutcomeNotice(r.retry, { onSuccess: (res) => finishCreated(res?.result || res), onError: (e) => mount(err, errorBox(e.message)) })); return; }
        const fe = ['name', 'unit', 'price', 'units', 'category', 'brand', 'barcodes', 'variants', 'options'].map((k) => fieldErrorFor(r.error, k)).find(Boolean);
        mount(err, errorBox(fe || r.error.message));
      };

      const form = h('form.qd-inv-form.qd-add-form', { novalidate: true, on: { submit: (e) => { e.preventDefault(); if (!busy) send(); } } },
        h('div.qd-add-head', {},
          h('h2', {}, 'صنف جديد'),
          h('p.qd-muted', {}, 'أضف الأساسيات والصورة والمتغيرات والوحدات في حفظ واحد.')),
        dict,
        tabsBar,
        paneBasic, paneVariants, paneUnits, paneFields,
        err,
        h('div.qd-modal-actions', {},
          h('button.qd-btn-secondary', { type: 'button', on: { click: () => { close(undefined); } } }, 'إلغاء'),
          submit));
      mount(panel, form);
      varBody.hidden = true;
      varCountBadge.hidden = true;
      switchTab('basic');
      setTimeout(() => name.focus(), 30);
    });
    if (created?.id) {
      if (created._postWarnings?.length) {
        toast(`حُفظ الصنف، لكن تعذر رفع: ${created._postWarnings.join(' و ')}.`, { kind: 'info' });
      } else {
        toast('حُفظ الصنف بنجاح.', { kind: 'success' });
      }
      showItem(created.id);
    }
  }

  mount(container, page);
  showList();
  load();
});
