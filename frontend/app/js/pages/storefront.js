// تبويب المتجر الإلكتروني في قيد V2 (منقول ومكيّف من Orbit Boutique):
// 6 صفحات: الإعدادات والمدن، كتالوج المتجر، استوديو المظهر (Theme Studio)، طلبات المتجر والتحويل، الكوبونات، والاسترجاع.
import { h, mount as mountOne, skeleton } from '../dom.js';
const mount = (el, ...nodes) => mountOne(el, nodes.flat());
import { get, list, command, routeSignal } from '../api.js';
import { getState, hasAny } from '../state.js';
import { registerPage } from '../router.js';
import { emptyState } from '../components/empty.js';
import { openDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';

const fmtMoney = (n, cur = 'د.ل') => `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} ${cur}`;
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('ar-LY', { dateStyle: 'short', timeStyle: 'short' }) : '—');

function waHref(phone, msg) {
  const digits = String(phone || '').replace(/[^0-9]/g, '').replace(/^0/, '218');
  if (!digits) return null;
  return `whatsapp://send?phone=${digits}&text=${encodeURIComponent(msg)}`;
}

// حساب نسبة تباين WCAG 2.1 AA بين لونين HEX (من Orbit Boutique Theme Studio)
function hexLuminance(hex) {
  const clean = String(hex || '').replace('#', '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return 0.5;
  const rgb = [0, 2, 4].map((i) => {
    const c = parseInt(clean.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
function contrastRatio(hex1, hex2) {
  const l1 = hexLuminance(hex1);
  const l2 = hexLuminance(hex2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const THEME_PRESETS = {
  runway: {
    label: 'Runway — تحريري فاخر',
    desc: 'تصميم بوتيك عصري ببطاقات واسعة وخلفية عاجية دافئة وتباين عالٍ.',
    accent: '#18181b',
    bg: '#faf8f5',
    surface: '#ffffff',
    ink: '#111827',
    heroTitle: 'تشكيلة الموسم الجديدة',
    heroSubtitle: 'جودة مختارة بعناية وتوصيل سريع لجميع مدن ليبيا مع الدفع عند الاستلام',
  },
  arch: {
    label: 'Arch — معماري نظيف',
    desc: 'خطوط هندسية واضحة، شبكات منظمة، وألوان هادئة تناسب كل الأنشطة.',
    accent: '#0f4c5c',
    bg: '#f5f7f8',
    surface: '#ffffff',
    ink: '#0f172a',
    heroTitle: 'تسوق بوضوح وثقة',
    heroSubtitle: 'أسعار محدثة مباشرة من المخزون وحجز فوري لطلبك',
  },
  dive: {
    label: 'Dive — داكن سينمائي',
    desc: 'واجهة داكنة فخمة تبرز صور المنتجات والإكسسوارات والملابس.',
    accent: '#d97706',
    bg: '#0b0f17',
    surface: '#151c28',
    ink: '#f8fafc',
    heroTitle: 'إصدارات حصرية ومحدودة',
    heroSubtitle: 'اطلب الآن واستلم في باب بيتك خلال 24–48 ساعة',
  },
};

const ORDER_STATUS_META = {
  pending_review: { label: 'قيد المراجعة', cls: 'qd-badge-warn' },
  confirmed: { label: 'مؤكد', cls: 'qd-badge-info' },
  converted: { label: 'محوّل لطلب قيد', cls: 'qd-badge-ok' },
  cancelled: { label: 'ملغي', cls: 'qd-badge-err' },
};

const REGION_LABELS = { west: 'المنطقة الغربية', east: 'المنطقة الشرقية', center: 'المنطقة الوسطى', south: 'المنطقة الجنوبية' };

// ====================================================================================================
// 1. الإعدادات والشحن والمدن (store-overview)
// ====================================================================================================
registerPage('store-overview', async (container) => {
  const co = getState().companyId;
  const canManage = hasAny(['company.manage']);
  mount(container, h('div.qd-card', {}, skeleton(6)));

  const signal = routeSignal();
  const [stRes, shRes, brRes, whRes] = await Promise.all([
    get(`/api/v2/companies/${co}/store/settings`, { signal }),
    get(`/api/v2/companies/${co}/store/shipping`, { signal }),
    list(`/api/v2/companies/${co}/branches`, { signal }).catch(() => ({ items: [] })),
    list(`/api/v2/companies/${co}/warehouses`, { signal }).catch(() => ({ items: [] })),
  ]);

  const s = stRes.settings || {};
  const stats = stRes.stats || {};
  const branches = brRes.items || [];
  const warehouses = whRes.items || [];
  let cities = shRes.cities || [];
  let regionFilter = 'all';

  const slugInput = h('input.qd-input', { value: s.slug || '', placeholder: 'مثال: orbit-boutique', dir: 'ltr', disabled: !canManage });
  const nameInput = h('input.qd-input', { value: s.store_name || '', placeholder: 'اسم المتجر للزبائن', disabled: !canManage });
  const tagInput = h('input.qd-input', { value: s.tagline || '', placeholder: 'وصف مختصر يظهر تحت اسم المتجر', disabled: !canManage });
  const waInput = h('input.qd-input', { value: s.whatsapp_phone || '', placeholder: '091xxxxxxx', dir: 'ltr', disabled: !canManage });
  const curInput = h('input.qd-input', { value: s.currency_label || 'د.ل', disabled: !canManage });
  const freeInput = h('input.qd-input', { type: 'number', step: '0.5', min: '0', value: s.free_shipping_threshold ?? '', placeholder: 'اتركه فارغاً للتعطيل', disabled: !canManage });
  const pixelInput = h('input.qd-input', { value: s.meta_pixel_id || '', placeholder: 'رقم Meta Pixel (اختياري)', dir: 'ltr', disabled: !canManage });
  const igInput = h('input.qd-input', { value: s.instagram_url || '', placeholder: 'instagram.com/yourstore', dir: 'ltr', disabled: !canManage });
  const fbInput = h('input.qd-input', { value: s.facebook_url || '', placeholder: 'facebook.com/yourstore', dir: 'ltr', disabled: !canManage });
  const enabledChk = h('input', { type: 'checkbox', checked: Boolean(s.is_enabled), disabled: !canManage });

  const brSelect = h('select.qd-input', { disabled: !canManage },
    h('option', { value: '' }, '— اختر الفرع الافتراضي —'),
    ...branches.map((b) => h('option', { value: b.id, selected: b.id === s.default_branch_id }, b.name)),
  );
  const whSelect = h('select.qd-input', { disabled: !canManage },
    h('option', { value: '' }, '— اختر المستودع الافتراضي —'),
    ...warehouses.map((w) => h('option', { value: w.id, selected: w.id === s.default_warehouse_id }, w.name)),
  );
  const modeSelect = h('select.qd-input', { disabled: !canManage },
    h('option', { value: 'review', selected: (s.order_mode || 'review') === 'review' }, 'قيد المراجعة — تحويل بضغطة زر إلى طلب/حجز قيد (موصى به)'),
    h('option', { value: 'auto_reserve', selected: s.order_mode === 'auto_reserve' }, 'حجز مباشر تلقائي — يحجز المخزون فور طلب الزبون'),
  );

  const publicPath = () => {
    const sl = slugInput.value.trim().toLowerCase();
    return sl ? `/s/${sl}` : '';
  };

  const linkPreview = h('code.qd-store-url', { dir: 'ltr' }, publicPath() ? `${location.origin}${publicPath()}` : 'أدخل رابط المتجر (slug) واحفظ لتفعيل الرابط');
  slugInput.addEventListener('input', () => {
    linkPreview.textContent = publicPath() ? `${location.origin}${publicPath()}` : 'أدخل رابط المتجر (slug)';
  });

  const saveBtn = h('button.qd-btn-primary', {
    type: 'button',
    disabled: !canManage,
    on: {
      click: async () => {
        const slug = slugInput.value.trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/.test(slug)) {
          toast('رابط المتجر يجب أن يكون أحرف إنجليزية صغيرة وأرقام وشرطة فقط (3 أحرف على الأقل)', 'error');
          return;
        }
        if (modeSelect.value === 'auto_reserve' && (!brSelect.value || !whSelect.value)) {
          toast('لتفعيل الحجز المباشر التلقائي يجب اختيار الفرع والمستودع الافتراضي أولاً', 'error');
          return;
        }
        saveBtn.disabled = true;
        try {
          await command(`/api/v2/companies/${co}/commands/store.save_settings`, {
            slug,
            enabled: enabledChk.checked,
            store_name: nameInput.value.trim() || null,
            tagline: tagInput.value.trim() || null,
            whatsapp_phone: waInput.value.trim() || null,
            instagram_url: igInput.value.trim() || null,
            facebook_url: fbInput.value.trim() || null,
            currency_label: curInput.value.trim() || 'د.ل',
            branch: brSelect.value || null,
            warehouse: whSelect.value || null,
            order_mode: modeSelect.value,
            free_shipping_threshold: freeInput.value !== '' ? Number(freeInput.value) : null,
            meta_pixel_id: pixelInput.value.trim() || null,
          });
          toast('تم حفظ إعدادات المتجر الإلكتروني بنجاح', 'ok');
        } catch (err) {
          toast(err.message || 'تعذر حفظ الإعدادات', 'error');
        } finally {
          saveBtn.disabled = false;
        }
      },
    },
  }, 'حفظ إعدادات المتجر');

  // جدول أسعار الشحن للمدن الليبية
  const citiesBody = h('tbody');
  function renderCities() {
    const filtered = regionFilter === 'all' ? cities : cities.filter((c) => c.region === regionFilter);
    mount(citiesBody, ...filtered.map((ci) => {
      const feeIn = h('input.qd-input.qd-store-num', { type: 'number', step: '1', min: '0', value: String(ci.fee ?? 0), disabled: !canManage, 'aria-label': `سعر التوصيل ${ci.name}` });
      const etaIn = h('input.qd-input', { value: ci.eta_text || '', placeholder: 'مثال: 24 ساعة', disabled: !canManage, 'aria-label': `مدة التوصيل ${ci.name}` });
      const actChk = h('input', { type: 'checkbox', checked: Boolean(ci.is_active), disabled: !canManage, 'aria-label': `تفعيل ${ci.name}` });
      const btn = h('button.qd-btn', {
        type: 'button',
        disabled: !canManage,
        on: {
          click: async () => {
            btn.disabled = true;
            try {
              await command(`/api/v2/companies/${co}/commands/store.set_shipping_rate`, {
                city: ci.city_id,
                fee: Number(feeIn.value || 0),
                eta: etaIn.value.trim() || null,
                active: actChk.checked,
              });
              ci.fee = Number(feeIn.value || 0);
              ci.eta_text = etaIn.value.trim();
              ci.is_active = actChk.checked;
              toast(`تم حفظ سعر توصيل ${ci.name}`, 'ok');
            } catch (err) {
              toast(err.message || 'تعذر الحفظ', 'error');
            } finally {
              btn.disabled = false;
            }
          },
        },
      }, 'حفظ');
      return h('tr', {},
        h('td', {}, h('strong', {}, ci.name), h('div.qd-muted', {}, REGION_LABELS[ci.region] || ci.region)),
        h('td', {}, h('label.qd-store-chk', {}, actChk, ' متاح')),
        h('td', {}, feeIn),
        h('td', {}, etaIn),
        h('td', {}, btn),
      );
    }));
  }
  renderCities();

  const regionPills = ['all', 'west', 'east', 'center', 'south'].map((rk) =>
    h('button.qd-btn', {
      type: 'button',
      class: rk === 'all' ? 'qd-btn-primary' : '',
      on: {
        click: (ev) => {
          regionFilter = rk;
          regionPills.forEach((b) => b.classList.remove('qd-btn-primary'));
          ev.currentTarget.classList.add('qd-btn-primary');
          renderCities();
        },
      },
    }, rk === 'all' ? 'كل المدن (43)' : REGION_LABELS[rk]),
  );

  const kpis = [
    ['أصناف منشورة', stats.published_products ?? 0],
    ['طلبات قيد المراجعة', stats.pending_orders ?? 0],
    ['طلبات محوّلة لقيد', stats.converted_orders ?? 0],
    ['كوبونات فعالة', stats.active_promos ?? 0],
    ['سلات متروكة', stats.open_carts ?? 0],
    ['قائمة الانتظار', stats.waiting_list ?? 0],
  ];

  mount(container,
    h('div.qd-page-head', {},
      h('div', {},
        h('h1', {}, 'المتجر الإلكتروني — الإعدادات والشحن'),
        h('p.qd-muted', {}, 'اربط أصناف ومخزون قيد بواجهة متجر عامة للزبائن مع خيار المراجعة أو الحجز المباشر التلقائي.'),
      ),
      h('div.qd-store-actions', {},
        h('button.qd-btn', {
          type: 'button',
          on: {
            click: async () => {
              const p = publicPath();
              if (!p) { toast('احفظ رابط المتجر (slug) أولاً', 'error'); return; }
              await navigator.clipboard?.writeText(`${location.origin}${p}`).catch(() => {});
              toast('تم نسخ رابط المتجر العام', 'ok');
            },
          },
        }, 'نسخ الرابط'),
        h('a.qd-btn-primary', {
          href: publicPath() || '/store',
          target: '_blank',
          rel: 'noopener noreferrer',
        }, 'فتح المتجر العام'),
      ),
    ),
    h('section.qd-store-kpi-grid', {},
      ...kpis.map(([lbl, val]) => h('div.qd-card.qd-store-kpi', {}, h('span.qd-muted', {}, lbl), h('strong.qd-num', {}, String(val)))),
    ),
    h('section.qd-card', {},
      h('h2', {}, 'الهوية، الرابط، ووضع الحجز'),
      h('div.qd-store-link-box', {}, h('span.qd-muted', {}, 'رابط المتجر للزبائن: '), linkPreview),
      h('div.qd-store-form-grid', {},
        h('label.qd-field', {}, h('span', {}, 'معرّف الرابط (Slug بالإنجليزية)'), slugInput),
        h('label.qd-field', {}, h('span', {}, 'اسم المتجر'), nameInput),
        h('label.qd-field', {}, h('span', {}, 'وصف مختصر (Tagline)'), tagInput),
        h('label.qd-field', {}, h('span', {}, 'رقم واتساب الطلبات'), waInput),
        h('label.qd-field', {}, h('span', {}, 'الفرع الافتراضي للمتجر'), brSelect),
        h('label.qd-field', {}, h('span', {}, 'المستودع الافتراضي للمتجر'), whSelect),
        h('label.qd-field', {}, h('span', {}, 'وضع استلام طلبات الزبائن'), modeSelect),
        h('label.qd-field', {}, h('span', {}, 'حد التوصيل المجاني (د.ل)'), freeInput),
        h('label.qd-field', {}, h('span', {}, 'رمز العملة'), curInput),
        h('label.qd-field', {}, h('span', {}, 'Meta Pixel ID (اختياري)'), pixelInput),
        h('label.qd-field', {}, h('span', {}, 'حساب إنستغرام'), igInput),
        h('label.qd-field', {}, h('span', {}, 'صفحة فيسبوك'), fbInput),
      ),
      h('div.qd-store-form-footer', {},
        h('label.qd-store-chk', {}, enabledChk, h('strong', {}, ' تفعيل واجهة المتجر للزبائن الآن')),
        saveBtn,
      ),
    ),
    h('section.qd-card', {},
      h('div.qd-page-head', {},
        h('div', {}, h('h2', {}, 'أسعار الشحن حسب المدن الليبية'), h('p.qd-muted', {}, 'مرتبطة مباشرة بجدول المدن المعتمد في قيد (43 مدينة).')),
        h('div.qd-store-pills', {}, ...regionPills),
      ),
      h('div.qd-table-wrap', {},
        h('table.qd-table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'المدينة'), h('th', {}, 'الحالة'), h('th', {}, 'سعر التوصيل'), h('th', {}, 'المدة المتوقعة'), h('th', {}, 'إجراء'))),
          citiesBody,
        ),
      ),
    ),
  );
});

// ====================================================================================================
// 2. كتالوج المتجر وإظهار الأصناف (store-catalog)
// ====================================================================================================
registerPage('store-catalog', async (container) => {
  const co = getState().companyId;
  const canManage = hasAny(['catalog.manage']);
  let q = '';
  let visible = '';

  const searchIn = h('input.qd-search-input', { type: 'search', placeholder: 'ابحث باسم الصنف أو الكود...', 'aria-label': 'بحث في كتالوج المتجر' });
  const filterSel = h('select.qd-input', { 'aria-label': 'تصفية الظهور' },
    h('option', { value: '' }, 'كل الأصناف'),
    h('option', { value: 'visible' }, 'المنشورة في المتجر فقط'),
    h('option', { value: 'hidden' }, 'المخفية فقط'),
  );
  const listWrap = h('div.qd-card', {}, skeleton(6));

  async function load() {
    mount(listWrap, skeleton(5));
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (visible) params.set('visible', visible);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await list(`/api/v2/companies/${co}/store/catalog${qs}`, { signal: routeSignal() });
    const items = res.items || [];
    if (!items.length) {
      mount(listWrap, emptyState('لا توجد أصناف مطابقة', 'أضف أصنافاً من قسم المخزون ← الأصناف ثم فعّل ظهورها هنا.'));
      return;
    }
    const tbody = h('tbody', {}, ...items.map((it) => {
      const visBtn = h('button.qd-btn', {
        type: 'button',
        class: it.show_in_storefront ? 'qd-btn-primary' : '',
        disabled: !canManage,
        on: {
          click: async () => {
            visBtn.disabled = true;
            try {
              const nextVis = !it.show_in_storefront;
              await command(`/api/v2/companies/${co}/commands/store.set_product`, { product: it.id, visible: nextVis });
              it.show_in_storefront = nextVis;
              visBtn.textContent = nextVis ? 'منشور في المتجر' : 'مخفي';
              visBtn.classList.toggle('qd-btn-primary', nextVis);
              toast(nextVis ? `تم نشر «${it.name}» في المتجر` : `تم إخفاء «${it.name}» من المتجر`, 'ok');
            } catch (err) {
              toast(err.message || 'تعذر التحديث', 'error');
            } finally {
              visBtn.disabled = false;
            }
          },
        },
      }, it.show_in_storefront ? 'منشور في المتجر' : 'مخفي');

      const editBtn = h('button.qd-btn', {
        type: 'button',
        disabled: !canManage,
        on: {
          click: () => {
            const featChk = h('input', { type: 'checkbox', checked: Boolean(it.is_featured) });
            const badgeIn = h('input.qd-input', { value: it.badge || '', placeholder: 'مثال: جديد، خصم، الأكثر مبيعاً' });
            const cmpIn = h('input.qd-input', { type: 'number', step: '0.5', min: '0', value: it.compare_at_price ?? '', placeholder: 'السعر قبل الخصم (اختياري)' });
            const sortIn = h('input.qd-input', { type: 'number', min: '0', value: String(it.sort_order ?? 100) });
            const descIn = h('textarea.qd-input', { rows: '3', placeholder: 'وصف تسويقي يظهر للزبون في المتجر...' }, it.store_description || '');
            openDialog({
              title: `تخصيص عرض: ${it.name}`,
              body: h('div.qd-store-dialog-form', {},
                h('label.qd-store-chk', {}, featChk, ' تمييز الصنف في أعلى المتجر'),
                h('label.qd-field', {}, h('span', {}, 'شارة العرض (Badge)'), badgeIn),
                h('label.qd-field', {}, h('span', {}, 'السعر المشطوب (قبل الخصم)'), cmpIn),
                h('label.qd-field', {}, h('span', {}, 'ترتيب الظهور (الأصغر يظهر أولاً)'), sortIn),
                h('label.qd-field', {}, h('span', {}, 'وصف المتجر'), descIn),
              ),
              confirmLabel: 'حفظ التخصيص',
              onConfirm: async () => {
                await command(`/api/v2/companies/${co}/commands/store.set_product`, {
                  product: it.id,
                  visible: Boolean(it.show_in_storefront),
                  featured: featChk.checked,
                  badge: badgeIn.value.trim() || null,
                  compare_at_price: cmpIn.value !== '' ? Number(cmpIn.value) : null,
                  sort_order: Number(sortIn.value || 100),
                  description: descIn.value.trim() || null,
                });
                toast('تم تحديث بيانات عرض الصنف في المتجر', 'ok');
                load();
              },
            });
          },
        },
      }, 'تخصيص');

      return h('tr', {},
        h('td', {},
          h('div.qd-store-prod-cell', {},
            it.image_url ? h('img.qd-store-thumb', { src: it.image_url, alt: it.name, width: '44', height: '44' }) : h('span.qd-store-thumb-ph', {}, 'صورة'),
            h('div', {},
              h('strong', {}, it.name),
              h('div.qd-muted', {}, `${it.code || ''} · ${it.category || 'بدون فئة'}${it.brand ? ` · ${it.brand}` : ''}`),
              it.badge ? h('span.qd-badge', {}, it.badge) : null,
            ),
          ),
        ),
        h('td.qd-num', {}, fmtMoney(it.price)),
        h('td.qd-num', {}, String(it.available_qty ?? 0)),
        h('td.qd-num', {}, String(it.variants_count ?? 1)),
        h('td', {}, visBtn),
        h('td', {}, editBtn),
      );
    }));
    mount(listWrap, h('div.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'الصنف'), h('th', {}, 'السعر'), h('th', {}, 'المتاح'), h('th', {}, 'التنويعات'), h('th', {}, 'الظهور'), h('th', {}, 'تخصيص'))),
        tbody,
      ),
    ));
  }

  let timer = null;
  searchIn.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { q = searchIn.value.trim(); load(); }, 250);
  });
  filterSel.addEventListener('change', () => { visible = filterSel.value; load(); });

  mount(container,
    h('div.qd-page-head', {},
      h('div', {}, h('h1', {}, 'كتالوج المتجر الإلكتروني'), h('p.qd-muted', {}, 'اختر أي أصناف من قيد تظهر للزبائن، مع مزامنة فورية للأسعار والصور والتنويعات والكمية المتاحة.')),
    ),
    h('div.qd-toolbar', {}, searchIn, filterSel),
    listWrap,
  );
  load();
});

// ====================================================================================================
// 3. استوديو المظهر — White-Label Theme Studio (store-theme)
// ====================================================================================================
registerPage('store-theme', async (container) => {
  const co = getState().companyId;
  const canManage = hasAny(['company.manage']);
  mount(container, h('div.qd-card', {}, skeleton(5)));

  const stRes = await get(`/api/v2/companies/${co}/store/settings`, { signal: routeSignal() });
  const s = stRes.settings || {};
  const tc = { ...THEME_PRESETS.runway, ...(s.theme_config || {}) };

  const state = {
    preset: tc.preset || 'runway',
    accent: tc.accent || '#18181b',
    bg: tc.bg || '#faf8f5',
    surface: tc.surface || '#ffffff',
    ink: tc.ink || '#111827',
    heroTitle: tc.heroTitle || THEME_PRESETS.runway.heroTitle,
    heroSubtitle: tc.heroSubtitle || THEME_PRESETS.runway.heroSubtitle,
    announcement: tc.announcement || 'توصيل سريع لجميع المدن الليبية · الدفع عند الاستلام',
    ctaLabel: tc.ctaLabel || 'تصفح التشكيلة الآن',
    showStock: tc.showStock !== false,
    smoothMotion: tc.smoothMotion !== false,
  };

  const accentIn = h('input.qd-input', { type: 'color', value: state.accent, disabled: !canManage });
  const bgIn = h('input.qd-input', { type: 'color', value: state.bg, disabled: !canManage });
  const surfaceIn = h('input.qd-input', { type: 'color', value: state.surface, disabled: !canManage });
  const inkIn = h('input.qd-input', { type: 'color', value: state.ink, disabled: !canManage });
  const heroTitleIn = h('input.qd-input', { value: state.heroTitle, disabled: !canManage });
  const heroSubIn = h('textarea.qd-input', { rows: '2', disabled: !canManage }, state.heroSubtitle);
  const annIn = h('input.qd-input', { value: state.announcement, disabled: !canManage });
  const ctaIn = h('input.qd-input', { value: state.ctaLabel, disabled: !canManage });
  const showStockChk = h('input', { type: 'checkbox', checked: state.showStock, disabled: !canManage });
  const motionChk = h('input', { type: 'checkbox', checked: state.smoothMotion, disabled: !canManage });

  const contrastBadge = h('div.qd-store-contrast-box', { 'aria-live': 'polite' });
  const previewBox = h('div.qd-store-theme-preview');

  function refreshPreview() {
    const ratio = contrastRatio(state.ink, state.surface);
    const ok = ratio >= 4.5;
    mount(contrastBadge,
      h('strong', {}, `فحص تباين WCAG 2.1 AA: ${ratio.toFixed(2)}:1 — ${ok ? 'ممتاز ومقروء' : 'تباين ضعيف (يُفضل 4.5:1 فأعلى)'}`),
      !ok && canManage ? h('button.qd-btn', {
        type: 'button',
        on: {
          click: () => {
            const darkBg = hexLuminance(state.surface) < 0.35;
            state.ink = darkBg ? '#f8fafc' : '#111827';
            inkIn.value = state.ink;
            refreshPreview();
          },
        },
      }, 'إصلاح التباين تلقائياً') : null,
    );
    contrastBadge.classList.toggle('is-warn', !ok);

    previewBox.style.setProperty('--st-bg', state.bg);
    previewBox.style.setProperty('--st-surface', state.surface);
    previewBox.style.setProperty('--st-ink', state.ink);
    previewBox.style.setProperty('--st-accent', state.accent);
    mount(previewBox,
      state.announcement ? h('div.qd-st-prev-ann', {}, state.announcement) : null,
      h('div.qd-st-prev-hero', {},
        h('span.qd-st-prev-tag', {}, THEME_PRESETS[state.preset]?.label || state.preset),
        h('h3', {}, state.heroTitle || s.store_name || 'متجر قيد'),
        h('p', {}, state.heroSubtitle),
        h('span.qd-st-prev-cta', {}, state.ctaLabel || 'تصفح الآن'),
      ),
      h('div.qd-st-prev-cards', {},
        h('div.qd-st-prev-card', {}, h('strong', {}, 'منتج تجريبي 1'), h('span.qd-num', {}, `145.00 ${s.currency_label || 'د.ل'}`)),
        h('div.qd-st-prev-card', {}, h('strong', {}, 'منتج تجريبي 2'), h('span.qd-num', {}, `210.00 ${s.currency_label || 'د.ل'}`)),
      ),
    );
  }

  const presetBtns = Object.entries(THEME_PRESETS).map(([k, p]) =>
    h('button.qd-card.qd-store-preset-card', {
      type: 'button',
      class: state.preset === k ? 'is-active' : '',
      disabled: !canManage,
      on: {
        click: () => {
          state.preset = k;
          state.accent = p.accent;
          state.bg = p.bg;
          state.surface = p.surface;
          state.ink = p.ink;
          accentIn.value = p.accent;
          bgIn.value = p.bg;
          surfaceIn.value = p.surface;
          inkIn.value = p.ink;
          presetBtns.forEach((b) => b.classList.remove('is-active'));
          presetBtns[Object.keys(THEME_PRESETS).indexOf(k)].classList.add('is-active');
          refreshPreview();
        },
      },
    }, h('strong', {}, p.label), h('span.qd-muted', {}, p.desc)),
  );

  [
    [accentIn, 'accent'], [bgIn, 'bg'], [surfaceIn, 'surface'], [inkIn, 'ink'],
    [heroTitleIn, 'heroTitle'], [heroSubIn, 'heroSubtitle'], [annIn, 'announcement'], [ctaIn, 'ctaLabel'],
  ].forEach(([inp, key]) => inp.addEventListener('input', () => { state[key] = inp.value; refreshPreview(); }));

  const saveThemeBtn = h('button.qd-btn-primary', {
    type: 'button',
    disabled: !canManage,
    on: {
      click: async () => {
        if (!s.slug) {
          toast('يرجى حفظ معرّف رابط المتجر (Slug) من صفحة الإعدادات أولاً', 'error');
          return;
        }
        saveThemeBtn.disabled = true;
        try {
          await command(`/api/v2/companies/${co}/commands/store.save_settings`, {
            slug: s.slug,
            enabled: Boolean(s.is_enabled),
            order_mode: s.order_mode || 'review',
            branch: s.default_branch_id || null,
            warehouse: s.default_warehouse_id || null,
            theme_config: { ...state, showStock: showStockChk.checked, smoothMotion: motionChk.checked },
          });
          toast('تم حفظ مظهر المتجر (Theme Studio) بنجاح', 'ok');
        } catch (err) {
          toast(err.message || 'تعذر حفظ المظهر', 'error');
        } finally {
          saveThemeBtn.disabled = false;
        }
      },
    },
  }, 'حفظ المظهر ونشره');

  refreshPreview();
  mount(container,
    h('div.qd-page-head', {},
      h('div', {}, h('h1', {}, 'استوديو المظهر (Theme Studio)'), h('p.qd-muted', {}, 'أنماط أوربيت بوتيك السينمائية (Runway / Arch / Dive) مع معاينة حية وحارس تباين WCAG AA.')),
      saveThemeBtn,
    ),
    h('section.qd-store-preset-grid', {}, ...presetBtns),
    contrastBadge,
    h('div.qd-store-theme-split', {},
      h('section.qd-card', {},
        h('h2', {}, 'الألوان والنصوص'),
        h('div.qd-store-color-grid', {},
          h('label.qd-field', {}, h('span', {}, 'اللون الأساسي (Accent)'), accentIn),
          h('label.qd-field', {}, h('span', {}, 'خلفية الصفحة'), bgIn),
          h('label.qd-field', {}, h('span', {}, 'خلفية البطاقات'), surfaceIn),
          h('label.qd-field', {}, h('span', {}, 'لون النص'), inkIn),
        ),
        h('label.qd-field', {}, h('span', {}, 'شريط الإعلان العلوي'), annIn),
        h('label.qd-field', {}, h('span', {}, 'العنوان الرئيسي (Hero Title)'), heroTitleIn),
        h('label.qd-field', {}, h('span', {}, 'النص الترحيبي'), heroSubIn),
        h('label.qd-field', {}, h('span', {}, 'نص زر الدعوة (CTA)'), ctaIn),
        h('div.qd-store-form-footer', {},
          h('label.qd-store-chk', {}, showStockChk, ' إظهار شارة التوفر المخزني للزبائن'),
          h('label.qd-store-chk', {}, motionChk, ' تفعيل حركات GSAP وLenis السلسة'),
        ),
      ),
      h('section.qd-card', {}, h('h2', {}, 'معاينة حية للواجهة'), previewBox),
    ),
  );
});

// ====================================================================================================
// 4. طلبات المتجر والتحويل لـ قيد (store-orders)
// ====================================================================================================
registerPage('store-orders', async (container) => {
  const co = getState().companyId;
  const canCreate = hasAny(['reservations.create']);
  let statusFilter = '';
  let q = '';

  const searchIn = h('input.qd-search-input', { type: 'search', placeholder: 'بحث برقم الطلب أو اسم الزبون أو الهاتف...', 'aria-label': 'بحث في طلبات المتجر' });
  const listWrap = h('div.qd-store-orders-list', {}, skeleton(5));

  async function load() {
    mount(listWrap, h('div.qd-card', {}, skeleton(4)));
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (statusFilter) params.set('status', statusFilter);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await list(`/api/v2/companies/${co}/store/orders${qs}`, { signal: routeSignal() });
    const items = res.items || [];
    if (!items.length) {
      mount(listWrap, emptyState('لا توجد طلبات متجر بعد', 'ستظهر هنا الطلبات الواردة من رابط متجرك العام تلقائياً.'));
      return;
    }

    mount(listWrap, ...items.map((o) => {
      const meta = ORDER_STATUS_META[o.status] || { label: o.status, cls: '' };
      const waLink = waHref(o.customer_phone, `مرحباً ${o.customer_name}، بخصوص طلبك رقم ${o.order_no} بإجمالي ${fmtMoney(o.total)}`);
      const convertBtn = canCreate && o.status !== 'converted' && o.status !== 'cancelled'
        ? h('button.qd-btn-primary', {
          type: 'button',
          on: {
            click: async () => {
              convertBtn.disabled = true;
              try {
                await command(`/api/v2/companies/${co}/commands/store.convert_order`, { order: o.id });
                toast(`تم تحويل الطلب ${o.order_no} إلى طلب/حجز فعلي في قيد`, 'ok');
                load();
              } catch (err) {
                toast(err.message || 'تعذر التحويل — تأكد من اختيار الفرع والمستودع الافتراضي في إعدادات المتجر', 'error');
                convertBtn.disabled = false;
              }
            },
          },
        }, 'تأكيد وتحويل لطلب قيد')
        : null;

      const cancelBtn = canCreate && o.status !== 'converted' && o.status !== 'cancelled'
        ? h('button.qd-btn', {
          type: 'button',
          on: {
            click: async () => {
              await command(`/api/v2/companies/${co}/commands/store.update_order_status`, { order: o.id, status: 'cancelled' });
              toast(`تم إلغاء الطلب ${o.order_no}`, 'ok');
              load();
            },
          },
        }, 'إلغاء')
        : null;

      return h('article.qd-card.qd-store-order-card', {},
        h('div.qd-store-order-head', {},
          h('div', {},
            h('strong.qd-num', {}, o.order_no),
            ' · ',
            h('span.qd-badge', { class: meta.cls }, meta.label),
            o.reservation_no ? h('span.qd-badge', {}, `حجز قيد #${o.reservation_no}`) : null,
          ),
          h('span.qd-muted', {}, fmtDate(o.created_at)),
        ),
        h('div.qd-store-order-meta', {},
          h('span', {}, `الزبون: ${o.customer_name}`),
          h('span.qd-num', { dir: 'ltr' }, o.customer_phone),
          h('span', {}, o.fulfillment === 'pickup' ? 'استلام من المحل' : `توصيل: ${o.city_name || '—'}${o.area ? ` — ${o.area}` : ''}`),
        ),
        o.auto_reserve_note ? h('div.qd-store-warn-note', {}, o.auto_reserve_note) : null,
        h('ul.qd-store-lines', {},
          ...(o.lines || []).map((l) => h('li', {},
            h('span', {}, `${l.product_name}${l.variant_label ? ` (${l.variant_label})` : ''} × ${l.qty}`),
            h('strong.qd-num', {}, fmtMoney(l.line_total)),
          )),
        ),
        h('div.qd-store-order-foot', {},
          h('div.qd-store-totals', {},
            h('span.qd-muted', {}, `المجموع: ${fmtMoney(o.subtotal)}`),
            Number(o.discount_amount) > 0 ? h('span.qd-muted', {}, `خصم (${o.promo_code || ''}): -${fmtMoney(o.discount_amount)}`) : null,
            h('span.qd-muted', {}, `التوصيل: ${fmtMoney(o.delivery_fee)}`),
            h('strong.qd-num', {}, `الإجمالي: ${fmtMoney(o.total)}`),
          ),
          h('div.qd-store-actions', {},
            waLink ? h('a.qd-btn', { href: waLink }, 'واتساب') : null,
            convertBtn,
            cancelBtn,
          ),
        ),
      );
    }));
  }

  const pills = [['', 'الكل'], ['pending_review', 'قيد المراجعة'], ['converted', 'محوّل لطلب قيد'], ['cancelled', 'ملغي']].map(([st, lbl]) =>
    h('button.qd-btn', {
      type: 'button',
      class: st === '' ? 'qd-btn-primary' : '',
      on: {
        click: (ev) => {
          statusFilter = st;
          pills.forEach((b) => b.classList.remove('qd-btn-primary'));
          ev.currentTarget.classList.add('qd-btn-primary');
          load();
        },
      },
    }, lbl),
  );

  let timer = null;
  searchIn.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { q = searchIn.value.trim(); load(); }, 250); });

  mount(container,
    h('div.qd-page-head', {},
      h('div', {}, h('h1', {}, 'طلبات المتجر الإلكتروني'), h('p.qd-muted', {}, 'راجع طلبات الزبائن وحوّلها بضغطة زر إلى نظام الطلبات والحجوزات والمناديب في قيد.')),
    ),
    h('div.qd-toolbar', {}, searchIn, h('div.qd-store-pills', {}, ...pills)),
    listWrap,
  );
  load();
});

// ====================================================================================================
// 5. الكوبونات والعروض (store-promos)
// ====================================================================================================
registerPage('store-promos', async (container) => {
  const co = getState().companyId;
  const canManage = hasAny(['company.manage']);
  const listWrap = h('div.qd-card', {}, skeleton(4));

  function openNewPromo() {
    const codeIn = h('input.qd-input', { placeholder: 'مثال: WELCOME10', dir: 'ltr' });
    const typeSel = h('select.qd-input', {},
      h('option', { value: 'percent' }, 'نسبة مئوية (%)'),
      h('option', { value: 'fixed' }, 'مبلغ ثابت (د.ل)'),
      h('option', { value: 'free_shipping' }, 'توصيل مجاني'),
    );
    const valIn = h('input.qd-input', { type: 'number', step: '0.5', min: '0', value: '10' });
    const minIn = h('input.qd-input', { type: 'number', step: '1', min: '0', value: '0' });
    const maxIn = h('input.qd-input', { type: 'number', min: '1', placeholder: 'غير محدود' });

    openDialog({
      title: 'إضافة كود خصم جديد',
      body: h('div.qd-store-dialog-form', {},
        h('label.qd-field', {}, h('span', {}, 'كود الخصم'), codeIn),
        h('label.qd-field', {}, h('span', {}, 'نوع الخصم'), typeSel),
        h('label.qd-field', {}, h('span', {}, 'قيمة الخصم'), valIn),
        h('label.qd-field', {}, h('span', {}, 'الحد الأدنى للطلب (د.ل)'), minIn),
        h('label.qd-field', {}, h('span', {}, 'الحد الأقصى لعدد الاستخدامات'), maxIn),
      ),
      confirmLabel: 'حفظ الكوبون',
      onConfirm: async () => {
        await command(`/api/v2/companies/${co}/commands/store.upsert_promo`, {
          code: codeIn.value.trim().toUpperCase(),
          discount_type: typeSel.value,
          discount_value: typeSel.value === 'free_shipping' ? 0 : Number(valIn.value || 0),
          min_order: Number(minIn.value || 0),
          max_uses: maxIn.value !== '' ? Number(maxIn.value) : null,
          active: true,
        });
        toast('تم حفظ كود الخصم بنجاح', 'ok');
        load();
      },
    });
  }

  async function load() {
    mount(listWrap, skeleton(4));
    const res = await list(`/api/v2/companies/${co}/store/promos`, { signal: routeSignal() });
    const items = res.items || [];
    if (!items.length) {
      mount(listWrap, emptyState('لا توجد كوبونات بعد', 'أنشئ أول كود خصم أو توصيل مجاني لزيادة مبيعات متجرك.'));
      return;
    }
    mount(listWrap, h('div.qd-table-wrap', {},
      h('table.qd-table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'الكود'), h('th', {}, 'الخصم'), h('th', {}, 'الحد الأدنى'), h('th', {}, 'الاستخدام'), h('th', {}, 'الحالة'), h('th', {}, 'إجراء'))),
        h('tbody', {}, ...items.map((pr) => h('tr', {},
          h('td', {}, h('strong.qd-num', { dir: 'ltr' }, pr.code)),
          h('td', {}, pr.discount_type === 'percent' ? `${pr.discount_value}%` : pr.discount_type === 'fixed' ? fmtMoney(pr.discount_value) : 'توصيل مجاني'),
          h('td.qd-num', {}, fmtMoney(pr.min_order_amount)),
          h('td.qd-num', {}, `${pr.used_count} / ${pr.max_uses ?? '∞'}`),
          h('td', {}, h('span.qd-badge', { class: pr.is_active ? 'qd-badge-ok' : 'qd-badge-err' }, pr.is_active ? 'فعال' : 'متوقف')),
          h('td', {}, canManage ? h('button.qd-btn', {
            type: 'button',
            on: {
              click: async () => {
                await command(`/api/v2/companies/${co}/commands/store.delete_promo`, { promo: pr.id });
                toast(`تم حذف الكوبون ${pr.code}`, 'ok');
                load();
              },
            },
          }, 'حذف') : '—'),
        ))),
      ),
    ));
  }

  mount(container,
    h('div.qd-page-head', {},
      h('div', {}, h('h1', {}, 'الكوبونات والعروض'), h('p.qd-muted', {}, 'أكواد خصم بنسبة مئوية أو مبلغ ثابت أو توصيل مجاني مرتبطة بمتجرك العام.')),
      canManage ? h('button.qd-btn-primary', { type: 'button', on: { click: openNewPromo } }, '+ كوبون جديد') : null,
    ),
    listWrap,
  );
  load();
});

// ====================================================================================================
// 6. السلات المتروكة وقائمة الانتظار (store-recovery)
// ====================================================================================================
registerPage('store-recovery', async (container) => {
  const co = getState().companyId;
  const wrap = h('div', {}, skeleton(5));

  async function updateRec(kind, id, status) {
    await command(`/api/v2/companies/${co}/commands/store.update_recovery`, { kind, id, status });
    toast('تم تحديث الحالة', 'ok');
    load();
  }

  async function load() {
    mount(wrap, h('div.qd-card', {}, skeleton(4)));
    const data = await get(`/api/v2/companies/${co}/store/recovery`, { signal: routeSignal() });
    const carts = data.carts || [];
    const waitlist = data.waitlist || [];

    const cartsSec = h('section.qd-card', {},
      h('h2', {}, `السلات المتروكة (${carts.length})`),
      !carts.length
        ? h('p.qd-muted', {}, 'لا توجد سلات متروكة مسجلة حالياً.')
        : h('div.qd-table-wrap', {}, h('table.qd-table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'الزبون'), h('th', {}, 'المدينة'), h('th', {}, 'القيمة'), h('th', {}, 'الحالة'), h('th', {}, 'إجراء'))),
          h('tbody', {}, ...carts.map((c) => {
            const wa = waHref(c.customer_phone, `مرحباً ${c.customer_name || ''}، لاحظنا أنك تركت منتجات في سلة التسوق بقيمة ${fmtMoney(c.subtotal)}، هل نساعدك في إتمام الطلب؟`);
            return h('tr', {},
              h('td', {}, h('strong', {}, c.customer_name || 'زائر'), h('div.qd-muted.qd-num', { dir: 'ltr' }, c.customer_phone || '—')),
              h('td', {}, c.city_name || '—'),
              h('td.qd-num', {}, fmtMoney(c.subtotal)),
              h('td', {}, h('span.qd-badge', {}, c.status)),
              h('td', {}, h('div.qd-store-actions', {},
                wa ? h('a.qd-btn', { href: wa }, 'واتساب') : null,
                h('button.qd-btn', { type: 'button', on: { click: () => updateRec('cart', c.id, 'contacted') } }, 'تم التواصل'),
                h('button.qd-btn', { type: 'button', on: { click: () => updateRec('cart', c.id, 'recovered') } }, 'تم الاسترجاع'),
              )),
            );
          })),
        )),
    );

    const waitSec = h('section.qd-card', {},
      h('h2', {}, `قائمة انتظار المقاسات والأصناف (${waitlist.length})`),
      !waitlist.length
        ? h('p.qd-muted', {}, 'لا توجد طلبات انتظار مسجلة حالياً.')
        : h('div.qd-table-wrap', {}, h('table.qd-table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'الصنف / المقاس'), h('th', {}, 'الزبون'), h('th', {}, 'الحالة'), h('th', {}, 'إجراء'))),
          h('tbody', {}, ...waitlist.map((w) => {
            const wa = waHref(w.customer_phone, `مرحباً ${w.customer_name || ''}، يسعدنا إبلاغك بتوفر «${w.product_name}${w.variant_label ? ` - ${w.variant_label}` : ''}» مجدداً في المتجر!`);
            return h('tr', {},
              h('td', {}, h('strong', {}, w.product_name), w.variant_label ? h('div.qd-muted', {}, w.variant_label) : null),
              h('td', {}, h('strong', {}, w.customer_name || 'زبون'), h('div.qd-muted.qd-num', { dir: 'ltr' }, w.customer_phone)),
              h('td', {}, h('span.qd-badge', {}, w.status)),
              h('td', {}, h('div.qd-store-actions', {},
                wa ? h('a.qd-btn', { href: wa }, 'إشعار واتساب') : null,
                h('button.qd-btn', { type: 'button', on: { click: () => updateRec('waitlist', w.id, 'notified') } }, 'تم الإشعار'),
              )),
            );
          })),
        )),
    );

    mount(wrap, cartsSec, waitSec);
  }

  mount(container,
    h('div.qd-page-head', {},
      h('div', {}, h('h1', {}, 'السلات المتروكة وقائمة الانتظار'), h('p.qd-muted', {}, 'استرجع الطلبات غير المكتملة وأشعر زبائن قائمة الانتظار عبر واتساب بضغطة زر.')),
    ),
    wrap,
  );
  load();
});
