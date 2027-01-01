// تبويب المتجر الإلكتروني في قيد V2 (منقول ومكيّف من Orbit Boutique):
// 6 صفحات: الإعدادات والمدن، كتالوج المتجر، استوديو المظهر (Theme Studio)، طلبات المتجر والتحويل، الكوبونات، والاسترجاع.
import { h, mount as mountOne, skeleton } from '../dom.js';
const mount = (el, ...nodes) => mountOne(el, nodes.flat());
import { get, list, command, routeSignal } from '../api.js';
import { getState, hasAny } from '../state.js';
import { registerPage } from '../router.js';
import { emptyState } from '../components/empty.js';
import { openDialog } from '../components/dialog.js';
import { reasonDialog } from '../components/doc-lines.js';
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

function storeFormDialog({ title, body, confirmLabel = 'حفظ', cancelLabel = 'إلغاء', onConfirm }) {
  return openDialog((panel, close) => {
    const okBtn = h('button.qd-btn-primary', { type: 'button' }, confirmLabel);
    const cancelBtn = h('button.qd-btn', { type: 'button', on: { click: () => close(false) } }, cancelLabel);
    okBtn.addEventListener('click', async () => {
      okBtn.disabled = true;
      try {
        await onConfirm?.();
        close(true);
      } catch (e) {
        toast(e?.message || 'تعذر حفظ البيانات', 'error');
      } finally {
        okBtn.disabled = false;
      }
    });
    mount(panel, [
      h('h2', {}, title),
      body,
      h('div.qd-dialog-actions', {}, cancelBtn, okBtn),
    ]);
  });
}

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

  const stBody = stRes?.body || stRes || {};
  const shBody = shRes?.body || shRes || {};
  const s = stBody.settings || {};
  const stats = stBody.stats || {};
  const branches = brRes.items || [];
  const warehouses = whRes.items || [];
  let cities = shBody.cities || [];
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
  const oosSelect = h('select.qd-input', { disabled: !canManage, id: 'qdOosPolicySelect' },
    h('option', { value: 'push_bottom', selected: (s.out_of_stock_policy || 'push_bottom') === 'push_bottom' }, 'دفع النافد للأسفل مع قائمة انتظار (موصى به)'),
    h('option', { value: 'show', selected: s.out_of_stock_policy === 'show' }, 'إظهار في ترتيبه المعتاد مع قائمة انتظار'),
    h('option', { value: 'hide', selected: s.out_of_stock_policy === 'hide' }, 'إخفاء تلقائي عند النفاد (يعود فور التوريد)'),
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
            out_of_stock_policy: oosSelect.value,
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

  const restockedCount = Number(stats.restocked_waitlist ?? 0);
  const kpis = [
    ['أصناف منشورة', stats.published_products ?? 0],
    ['طلبات قيد المراجعة', stats.pending_orders ?? 0],
    ['طلبات محوّلة لقيد', stats.converted_orders ?? 0],
    ['كوبونات فعالة', stats.active_promos ?? 0],
    ['سلات متروكة', stats.open_carts ?? 0],
    ['قائمة الانتظار', stats.waiting_list ?? 0, restockedCount > 0 ? h('span.qd-badge.qd-st-restock-badge', {}, `${restockedCount} توفّر الآن ✓`) : null],
    ['تقييمات بانتظار المراجعة', stats.pending_reviews ?? 0],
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
      ...kpis.map(([lbl, val, extra]) => h('div.qd-card.qd-store-kpi', {}, h('span.qd-muted', {}, lbl), h('strong.qd-num', {}, String(val)), extra || null)),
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
        h('label.qd-field', {}, h('span', {}, 'سياسة الأصناف النافدة (Out-of-Stock)'), oosSelect),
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
            storeFormDialog({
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
            it.image_url ? h('img.qd-store-thumb', { src: it.image_url, alt: it.name, width: '44', height: '44', loading: 'lazy', decoding: 'async' }) : h('span.qd-store-thumb-ph', {}, 'صورة'),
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
        h('td', {}, h('div.qd-store-actions', {},
          editBtn,
          h('button.qd-btn', {
            type: 'button',
            disabled: !canManage,
            on: {
              click: async () => {
                const vRes = await list(`/api/v2/companies/${co}/store/products/${it.id}/variants`, { signal: routeSignal() });
                const vars = vRes.items || [];
                const rows = vars.map((v) => {
                  const vChk = h('input', { type: 'checkbox', checked: v.show_in_storefront !== false });
                  const sIn = h('input.qd-input.qd-store-num', { type: 'number', min: '0', step: '1', value: String(v.safety_stock ?? 0), 'aria-label': `مخزون الأمان ${v.label}` });
                  return { v, vChk, sIn };
                });
                storeFormDialog({
                  title: `المتغيرات ومخزون الأمان — ${it.name}`,
                  confirmLabel: 'حفظ إعدادات المتغيرات',
                  body: h('div.qd-store-dialog-form', {},
                    h('p.qd-muted', {}, 'أخفِ أي مقاس/لون عن المتجر فقط دون المساس بالـ POS، أو حدد مخزون أمان محجوز للمحل لا يُعرض أونلاين.'),
                    !rows.length
                      ? h('p.qd-muted', {}, 'لا توجد متغيرات نشطة لهذا الصنف.')
                      : h('div.qd-table-wrap', {}, h('table.qd-table', {},
                          h('thead', {}, h('tr', {}, h('th', {}, 'المتغير'), h('th', {}, 'رصيد المخزن'), h('th', {}, 'المتاح للمتجر'), h('th', {}, 'إظهار'), h('th', {}, 'مخزون الأمان'))),
                          h('tbody', {}, ...rows.map(({ v, vChk, sIn }) => h('tr', {},
                            h('td', {}, h('strong', {}, v.label || 'افتراضي'), v.sku ? h('div.qd-muted.qd-num', { dir: 'ltr' }, v.sku) : null),
                            h('td.qd-num', {}, String(v.raw_available_qty ?? 0)),
                            h('td.qd-num', {}, String(v.store_available_qty ?? 0)),
                            h('td', {}, vChk),
                            h('td', {}, sIn),
                          ))),
                        )),
                  ),
                  onConfirm: async () => {
                    for (const { v, vChk, sIn } of rows) {
                      await command(`/api/v2/companies/${co}/commands/store.set_variant`, {
                        variant: v.id,
                        visible: vChk.checked,
                        safety_stock: Math.max(0, Number(sIn.value || 0)),
                      });
                    }
                    toast('تم حفظ إعدادات المتغيرات ومخزون الأمان بنجاح', 'ok');
                    load();
                  },
                });
              },
            },
          }, 'المتغيرات والأمان'),
          h('button.qd-btn', {
            type: 'button',
            disabled: !canManage,
            on: {
              click: async () => {
                const tRes = await list(`/api/v2/companies/${co}/store/products/${it.id}/tiers`, { signal: routeSignal() });
                const tierRows = [];
                const tbodyT = h('tbody', {});
                function addTierRow(t = { min_qty: 2, unit_price: it.price, label: '' }) {
                  const minIn = h('input.qd-input.qd-store-num', { type: 'number', min: '2', step: '1', value: String(t.min_qty ?? 2), 'aria-label': 'الحد الأدنى للكمية' });
                  const prIn = h('input.qd-input.qd-store-num', { type: 'number', min: '0', step: '0.5', value: String(t.unit_price ?? it.price ?? 0), 'aria-label': 'سعر القطعة' });
                  const lblIn = h('input.qd-input', { value: t.label || '', placeholder: 'مثال: عرض قطعتين' });
                  const entry = { minIn, prIn, lblIn, tr: null };
                  const delBtn = h('button.qd-btn', { type: 'button', on: { click: () => { const ix = tierRows.indexOf(entry); if (ix >= 0) tierRows.splice(ix, 1); entry.tr?.remove(); } } }, 'حذف');
                  entry.tr = h('tr', {}, h('td', {}, minIn), h('td', {}, prIn), h('td', {}, lblIn), h('td', {}, delBtn));
                  tierRows.push(entry);
                  tbodyT.appendChild(entry.tr);
                }
                (tRes.items || []).forEach((t) => addTierRow(t));
                const addBtn = h('button.qd-btn', { type: 'button', on: { click: () => addTierRow({ min_qty: Math.max(2, tierRows.length + 2), unit_price: it.price, label: '' }) } }, '+ إضافة شريحة كمية');
                storeFormDialog({
                  title: `عروض الكميات — ${it.name}`,
                  confirmLabel: 'حفظ شرائح الأسعار',
                  body: h('div.qd-store-dialog-form', {},
                    h('p.qd-muted', {}, 'حدد سعر القطعة المخفّض عند شراء كمية محددة (يُطبّق تلقائياً في السلة وفي الخادم عند إنشاء الطلب).'),
                    h('div.qd-table-wrap', {}, h('table.qd-table', {},
                      h('thead', {}, h('tr', {}, h('th', {}, 'الحد الأدنى'), h('th', {}, 'سعر القطعة'), h('th', {}, 'وصف العرض'), h('th', {}, ''))),
                      tbodyT,
                    )),
                    addBtn,
                  ),
                  onConfirm: async () => {
                    const tiers = tierRows.map(({ minIn, prIn, lblIn }) => ({
                      min_qty: Number(minIn.value || 2),
                      unit_price: Number(prIn.value || 0),
                      label: lblIn.value.trim() || null,
                    }));
                    await command(`/api/v2/companies/${co}/commands/store.set_product_tiers`, { product: it.id, tiers });
                    toast('تم حفظ عروض الكميات بنجاح', 'ok');
                    load();
                  },
                });
              },
            },
          }, 'عروض الكميات'),
        )),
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
// 3. استوديو المظهر الكامل — Orbit-Grade 6-Panel Theme Studio (store-theme)
// ====================================================================================================
const INDUSTRY_PRESETS = {
  women: {
    label: 'أزياء نسائية فاخرة',
    desc: 'عاجي دافئ وذهبي كلاسيكي يناسب البوتيكات والعبايات والأزياء.',
    preset: 'runway',
    bg: '#f7f4ef', surface: '#ffffff', soft: '#efece6', ink: '#221b17',
    accent: '#9a713d', accentInk: '#ffffff', heroBg: '#1c1714',
    fontFamily: 'readex',
    announcement: 'توصيل سريع لكل مدن ليبيا · الدفع عند الاستلام وفحص القطعة قبل الدفع',
    heroEyebrow: 'تشكيلة الموسم المختارة بعناية',
    heroTitle: 'أناقة يومية بتفاصيل فاخرة',
    heroSubtitle: 'تصاميم منتقاة ومقاسات محدّثة لحظياً من المخزون مباشرة مع توصيل لباب البيت.',
    ctaLabel: 'تصفح التشكيلة الآن',
    ctaSecondary: 'استشارة عبر واتساب',
    secProducts: 'أحدث القطع المتوفرة',
  },
  men: {
    label: 'أزياء رجالية وعصرية',
    desc: 'رمادي صخري وكحلي هادئ بطابع معماري حاد وواضح.',
    preset: 'arch',
    bg: '#f4f6f8', surface: '#ffffff', soft: '#e8edf2', ink: '#0f172a',
    accent: '#1e3a5f', accentInk: '#ffffff', heroBg: '#0f172a',
    fontFamily: 'ibm',
    announcement: 'شحن سريع لطرابلس وبنغازي ومصراتة وجميع المدن الليبية · الدفع عند الاستلام',
    heroEyebrow: 'إصدارات رجالية مختارة',
    heroTitle: 'حضور واثق وجودة تدوم',
    heroSubtitle: 'خامات عملية ومقاسات متوفرة فوراً في المخزون مع تتبع مباشر للطلب.',
    ctaLabel: 'اكتشف التشكيلة',
    ctaSecondary: 'تواصل معنا',
    secProducts: 'القطع المتاحة الآن',
  },
  tech: {
    label: 'إلكترونيات وتقنية',
    desc: 'تباين داكن حديث بلمسة زرقاء كهربائية لإبراز الأجهزة والإكسسوارات.',
    preset: 'dive',
    bg: '#0b101b', surface: '#141c2c', soft: '#1b263b', ink: '#f8fafc',
    accent: '#3b82f6', accentInk: '#ffffff', heroBg: '#060911',
    fontFamily: 'ibm',
    announcement: 'ضمان حقيقي وفاتورة رسمية من منظومة قيد · توصيل سريع لجميع المدن',
    heroEyebrow: 'أحدث الإصدارات التقنية',
    heroTitle: 'أداء فائق وتقنية موثوقة',
    heroSubtitle: 'مواصفات دقيقة وأسعار محدثة لحظياً مع حجز فوري للأجهزة المتوفرة.',
    ctaLabel: 'تصفح الأجهزة',
    ctaSecondary: 'الدعم الفني واتساب',
    secProducts: 'أبرز الأجهزة والملحقات',
  },
  perfume: {
    label: 'عطور ومستحضرات فاخرة',
    desc: 'فحمي عميق وذهبي كهرماني يمنح طابعاً سينمائياً راقياً.',
    preset: 'dive',
    bg: '#100d0b', surface: '#1c1714', soft: '#26201b', ink: '#faf5ef',
    accent: '#d4a15a', accentInk: '#140f0c', heroBg: '#090706',
    fontFamily: 'editorial',
    announcement: 'عطور أصلية 100% بتغليف فاخر جاهز للإهداء · دفع عند الاستلام',
    heroEyebrow: 'دار العطور المختارة',
    heroTitle: 'توقيع عطري لا يُنسى',
    heroSubtitle: 'نفحات شرقية وعالمية مختارة بعناية وتصلك بتغليف أنيق أينما كنت.',
    ctaLabel: 'اختر عطرك الآن',
    ctaSecondary: 'مساعدة اختيار العطر',
    secProducts: 'الأكثر طلباً في الدار',
  },
};

const STUDIO_FONTS = {
  ibm: { label: 'IBM Plex Sans Arabic — افتراضي قيد (واضح ومتوازن)', css: "'IBM Plex Sans Arabic', system-ui, sans-serif" },
  readex: { label: 'Readex Pro — عصري هندسي (أسلوب أوربيت)', css: "'Readex Pro', 'IBM Plex Sans Arabic', system-ui, sans-serif" },
  editorial: { label: 'Editorial Serif — تحريري فاخر للعناوين', css: "Georgia, 'Readex Pro', 'IBM Plex Sans Arabic', serif" },
  system: { label: 'System Geometric — خط نظامي خفيف وسريع', css: "system-ui, -apple-system, 'Segoe UI', sans-serif" },
};

function generateAiThemeProposal(brief) {
  const b = String(brief || '').trim().toLowerCase();
  const isDark = /داكن|ليل|مخمل|فحم|أسود|اسود|عطور|عود|فخم|سينما|dark|luxury|perfume|tech|تقني/.test(b);
  const isTech = /تقني|إلكترون|الكترون|هواتف|جوال|لابتوب|كمبيوتر|أجهزة|اجهزة|tech|gadget/.test(b);
  const isPerfume = /عطر|عطور|عود|بخور|تجميل|مكياج|perfume|beauty/.test(b);
  const isNature = /عضوي|طبيعي|أخضر|اخضر|نبات|صحي|قهوة|بن|organic|coffee|green/.test(b);

  if (isTech) {
    return {
      title: 'هوية تقنية حديثة عالية الوضوح',
      preset: 'dive', fontFamily: 'ibm',
      bg: '#0b1120', surface: '#131d33', soft: '#1c2a48', ink: '#f8fafc',
      accent: '#38bdf8', accentInk: '#082f49', heroBg: '#060a14',
      heroEyebrow: 'تشكيلة تقنية معتمدة',
      heroTitle: 'تكنولوجيا مختارة لأداء يومي أسرع',
      heroSubtitle: 'مخزون محدث لحظياً وضمان موثق وتوصيل سريع لكل مدن ليبيا.',
      ctaLabel: 'تصفح الأجهزة الآن',
    };
  }
  if (isPerfume) {
    return {
      title: 'هوية عطور مخملية داكنة وذهبية',
      preset: 'dive', fontFamily: 'editorial',
      bg: '#120e0c', surface: '#1e1815', soft: '#2a221d', ink: '#fbf7f2',
      accent: '#d6a35c', accentInk: '#17110d', heroBg: '#090706',
      heroEyebrow: 'إصدارات عطرية حصرية',
      heroTitle: 'فخامة العطر في كل تفصيلة',
      heroSubtitle: 'توليفات أصلية بتغليف فاخر وتوصيل موثوق لباب البيت.',
      ctaLabel: 'اكتشف العطور',
    };
  }
  if (isNature) {
    return {
      title: 'هوية دافئة طبيعية بألوان الزيتون والعاج',
      preset: 'arch', fontFamily: 'readex',
      bg: '#f6f7f2', surface: '#ffffff', soft: '#e9ede1', ink: '#1a241b',
      accent: '#2f6b48', accentInk: '#ffffff', heroBg: '#1c3326',
      heroEyebrow: 'منتجات مختارة بعناية',
      heroTitle: 'جودة طبيعية تصل إليك طازجة',
      heroSubtitle: 'اطلب بسهولة وادفع عند الاستلام مع تتبع مباشر لطلبك.',
      ctaLabel: 'تصفح المنتجات',
    };
  }
  if (isDark) {
    return {
      title: 'هوية داكنة سينمائية متوازنة التباين',
      preset: 'dive', fontFamily: 'readex',
      bg: '#0d1117', surface: '#161d29', soft: '#202938', ink: '#f8fafc',
      accent: '#e0a96d', accentInk: '#16110b', heroBg: '#080b10',
      heroEyebrow: 'إصدارات محدودة',
      heroTitle: 'اختيارات استثنائية تليق بذوقك',
      heroSubtitle: 'مخزون حقيقي وأسعار محدثة مع توصيل سريع لكل المدن.',
      ctaLabel: 'تصفح التشكيلة',
    };
  }
  return {
    title: 'هوية بوتيك عاجية دافئة وعصرية',
    preset: 'runway', fontFamily: 'readex',
    bg: '#faf7f2', surface: '#ffffff', soft: '#f0eae0', ink: '#1f1916',
    accent: '#9a6b38', accentInk: '#ffffff', heroBg: '#231c18',
    heroEyebrow: 'تشكيلة الموسم الجديدة',
    heroTitle: 'تفاصيل أنيقة وتجربة تسوق مريحة',
    heroSubtitle: 'أسعار ومقاسات محدثة لحظياً من المخزون مع الدفع عند الاستلام.',
    ctaLabel: 'تصفح التشكيلة الآن',
  };
}

function buildPosterPrompt(archetype, subject, storeName) {
  const subj = String(subject || 'المنتج الرئيسي').trim();
  const brand = String(storeName || 'المتجر').trim();
  if (archetype === 'studio_luxury') {
    return `Luxury studio product photography of ${subj} for ${brand}, soft sculpted rim lighting on warm stone pedestal, clean minimal negative space on right side for Arabic typography, shallow depth of field, 85mm lens, ultra sharp commercial campaign, 4:5 vertical.`;
  }
  if (archetype === 'seasonal_offer') {
    return `High-impact editorial seasonal campaign poster featuring ${subj} for ${brand}, warm golden hour sunbeams, rich tactile fabrics and architectural shadows, space at top for bold Arabic headline, luxury retail lookbook aesthetic, crisp commercial lighting.`;
  }
  return `Editorial fashion & lifestyle hero banner featuring ${subj} for ${brand}, warm natural window light, refined neutral plaster background, authentic texture and natural motion, clean composition ready for RTL Arabic overlay, 16:9 widescreen.`;
}

registerPage('store-theme', async (container) => {
  const co = getState().companyId;
  const canManage = hasAny(['company.manage']);
  mount(container, h('div.qd-card', {}, skeleton(5)));

  const stRes = await get(`/api/v2/companies/${co}/store/settings`, { signal: routeSignal() });
  const stBody = stRes?.body || stRes || {};
  const s = stBody.settings || {};
  const tc = { ...THEME_PRESETS.runway, ...(s.theme_config || {}) };

  function buildInitialState() {
    return {
      preset: ['runway', 'arch', 'dive'].includes(tc.preset) ? tc.preset : 'runway',
      industryPreset: tc.industryPreset || '',
      accent: tc.accent || '#18181b',
      accentInk: tc.accentInk || '#ffffff',
      bg: tc.bg || '#faf8f5',
      surface: tc.surface || '#ffffff',
      soft: tc.soft || '#efece6',
      ink: tc.ink || '#111827',
      heroBg: tc.heroBg || '#18181b',
      fontFamily: STUDIO_FONTS[tc.fontFamily] ? tc.fontFamily : 'ibm',
      headingScale: Number(tc.headingScale) || 1,
      bodySize: Number(tc.bodySize) || 15,
      announcement: tc.announcement ?? 'توصيل سريع لجميع المدن الليبية · الدفع عند الاستلام',
      heroEyebrow: tc.heroEyebrow || 'توصيل لكل مدن ليبيا · دفع عند الاستلام',
      heroTitle: tc.heroTitle || THEME_PRESETS.runway.heroTitle,
      heroSubtitle: tc.heroSubtitle || THEME_PRESETS.runway.heroSubtitle,
      ctaLabel: tc.ctaLabel || 'تصفح التشكيلة الآن',
      ctaSecondary: tc.ctaSecondary || 'تواصل عبر واتساب',
      secProducts: tc.secProducts || 'المنتجات المتوفرة',
      footerText: tc.footerText || '',
      trust1: tc.trust1 || '✓ دفع آمن عند الاستلام',
      trust2: tc.trust2 || '✓ مخزون وأسعار محدثة لحظياً',
      showAnnouncement: tc.showAnnouncement !== false,
      showTrustStrip: tc.showTrustStrip !== false,
      showCategories: tc.showCategories !== false,
      showStock: tc.showStock !== false,
      showWishlist: tc.showWishlist !== false,
      smoothMotion: tc.smoothMotion !== false,
      showMobileNav: tc.showMobileNav !== false,
      mobileNavStyle: tc.mobileNavStyle === 'full_bar' ? 'full_bar' : 'floating_pill',
    };
  }

  let state = buildInitialState();
  let activePanel = 'presets';
  let previewDevice = 'mobile';
  let isDirty = false;
  let aiBrief = '';
  let aiProposal = null;
  let posterArchetype = 'editorial_photo';
  let posterSubject = '';
  let generatedPosterPrompt = '';

  const statusBadge = h('span.qd-badge.qd-st-status-badge', { id: 'qdStudioStatusBadge' }, 'منشور ومطابق للمتجر');
  const contrastBadge = h('div.qd-store-contrast-box');
  const panelMount = h('div.qd-st-panel-mount', { id: 'qdStudioPanelMount' });
  const previewWrap = h('div.qd-st-preview-stage');
  const previewBox = h('div.qd-store-theme-preview', { id: 'qdThemeLivePreview' });
  const tabBtns = new Map();
  const deviceBtns = new Map();
  const labelInputRefs = new Map();

  function markDirty(dirty = true) {
    isDirty = dirty;
    statusBadge.textContent = dirty ? 'مسودة غير منشورة' : 'منشور ومطابق للمتجر';
    statusBadge.classList.toggle('is-warn', dirty);
  }

  function jumpToLabelEdit(key) {
    activePanel = 'labels';
    renderTabs();
    renderPanel();
    const target = labelInputRefs.get(key);
    if (target) {
      target.focus();
      target.select?.();
    }
  }

  function refreshContrast() {
    const ratio = contrastRatio(state.bg, state.ink);
    const ok = ratio >= 4.5;
    mount(contrastBadge,
      h('span', {}, `تباين WCAG 2.1 AA: ${ratio.toFixed(2)}:1 — ${ok ? 'ممتاز ومطابق للمعيار ✓' : 'منخفض — يُنصح بالإصلاح التلقائي'}`),
      !ok && canManage ? h('button.qd-btn', {
        type: 'button',
        on: {
          click: () => {
            state.ink = hexLuminance(state.bg) > 0.4 ? '#111827' : '#f8fafc';
            markDirty(true);
            refreshAll();
          },
        },
      }, 'إصلاح التباين تلقائياً') : null,
    );
    contrastBadge.classList.toggle('is-warn', !ok);
  }

  function refreshPreview() {
    refreshContrast();
    const fontDef = STUDIO_FONTS[state.fontFamily] || STUDIO_FONTS.ibm;
    previewBox.classList.toggle('is-mobile', previewDevice === 'mobile');
    previewBox.classList.toggle('is-desktop', previewDevice === 'desktop');
    previewBox.setAttribute('data-preset', state.preset);
    previewBox.style.setProperty('--st-bg', state.bg);
    previewBox.style.setProperty('--st-surface', state.surface);
    previewBox.style.setProperty('--st-soft', state.soft);
    previewBox.style.setProperty('--st-ink', state.ink);
    previewBox.style.setProperty('--st-accent', state.accent);
    previewBox.style.setProperty('--st-accent-ink', state.accentInk);
    previewBox.style.setProperty('--st-hero-bg', state.heroBg);
    previewBox.style.setProperty('--st-font', fontDef.css);
    previewBox.style.setProperty('--st-body-size', `${state.bodySize}px`);
    previewBox.style.setProperty('--st-h-scale', String(state.headingScale));

    const editable = (tag, cls, key, text) => h(`${tag}.${cls}.qd-st-editable`, {
      'data-studio-edit': key,
      title: 'اضغط للتعديل المباشر',
      on: { click: () => jumpToLabelEdit(key) },
    }, text);

    mount(previewBox,
      state.showAnnouncement && state.announcement
        ? editable('div', 'qd-st-prev-ann', 'announcement', state.announcement)
        : null,
      h('div.qd-st-prev-header', {},
        h('strong', {}, s.store_name || 'متجر قيد'),
        h('span.qd-st-prev-cart-pill', {}, 'السلة (2)'),
      ),
      h('div.qd-st-prev-hero', {},
        editable('span', 'qd-st-prev-tag', 'heroEyebrow', state.heroEyebrow),
        editable('h3', 'qd-st-prev-h1', 'heroTitle', state.heroTitle || s.store_name || 'متجر قيد'),
        editable('p', 'qd-st-prev-sub', 'heroSubtitle', state.heroSubtitle),
        h('div.qd-st-prev-ctas', {},
          editable('span', 'qd-st-prev-cta', 'ctaLabel', state.ctaLabel || 'تصفح الآن'),
          state.ctaSecondary ? editable('span', 'qd-st-prev-cta-sec', 'ctaSecondary', state.ctaSecondary) : null,
        ),
        state.showTrustStrip ? h('div.qd-st-prev-trust', {},
          editable('span', 'qd-st-prev-trust-item', 'trust1', state.trust1),
          editable('span', 'qd-st-prev-trust-item', 'trust2', state.trust2),
        ) : null,
      ),
      state.showCategories ? h('div.qd-st-prev-pills', {},
        h('span.qd-st-prev-pill.is-active', {}, 'الكل'),
        h('span.qd-st-prev-pill', {}, 'الأكثر مبيعاً'),
        h('span.qd-st-prev-pill', {}, 'وصل حديثاً'),
      ) : null,
      h('div.qd-st-prev-sec-head', {},
        editable('strong', 'qd-st-prev-sec-title', 'secProducts', state.secProducts),
      ),
      h('div.qd-st-prev-cards', {},
        h('div.qd-st-prev-card', {},
          h('div.qd-st-prev-card-top', {},
            state.showStock ? h('span.qd-st-prev-stock', {}, 'متوفر') : h('span', {}),
            state.showWishlist ? h('span.qd-st-prev-heart', {}, '♡') : null,
          ),
          h('strong', {}, 'منتج تجريبي 1'),
          h('span.qd-num', {}, `145.00 ${s.currency_label || 'د.ل'}`),
        ),
        h('div.qd-st-prev-card', {},
          h('div.qd-st-prev-card-top', {},
            state.showStock ? h('span.qd-st-prev-stock', {}, 'باقي 2') : h('span', {}),
            state.showWishlist ? h('span.qd-st-prev-heart', {}, '♡') : null,
          ),
          h('strong', {}, 'منتج تجريبي 2'),
          h('span.qd-num', {}, `210.00 ${s.currency_label || 'د.ل'}`),
        ),
      ),
      h('div.qd-st-prev-footer', {},
        editable('span', 'qd-st-prev-foot-txt', 'footerText', state.footerText || `© ${new Date().getFullYear()} ${s.store_name || 'متجر قيد'}`),
      ),
      previewDevice === 'mobile' && state.showMobileNav ? h(`div.qd-st-prev-dock.${state.mobileNavStyle === 'full_bar' ? 'is-full' : 'is-pill'}`, {},
        h('span', {}, 'الرئيسية'),
        h('span', {}, 'بحث'),
        state.showWishlist ? h('span', {}, 'المفضلة') : null,
        h('span', {}, 'تتبع'),
        h('span.is-accent', {}, 'السلة'),
      ) : null,
    );
  }

  function renderTabs() {
    tabBtns.forEach((btn, k) => btn.classList.toggle('is-active', k === activePanel));
    deviceBtns.forEach((btn, k) => btn.classList.toggle('is-active', k === previewDevice));
  }

  function colorField(label, key) {
    const pick = h('input.qd-input.qd-st-color-pick', {
      type: 'color', value: state[key], disabled: !canManage,
      'data-st-color': key,
      on: {
        input: (e) => {
          state[key] = e.target.value;
          hexIn.value = e.target.value;
          markDirty(true);
          refreshPreview();
        },
      },
    });
    const hexIn = h('input.qd-input.qd-num', {
      type: 'text', value: state[key], dir: 'ltr', disabled: !canManage,
      on: {
        change: (e) => {
          const v = e.target.value.trim();
          if (/^#[0-9a-f]{6}$/i.test(v)) {
            state[key] = v;
            pick.value = v;
            markDirty(true);
            refreshPreview();
          }
        },
      },
    });
    return h('div.qd-field', {},
      h('span', {}, label),
      h('div.qd-st-color-row', {}, pick, hexIn),
    );
  }

  function toggleField(label, key) {
    const chk = h('input', {
      type: 'checkbox', checked: Boolean(state[key]), disabled: !canManage,
      'data-st-sec': key,
      on: {
        change: () => {
          state[key] = chk.checked;
          markDirty(true);
          refreshPreview();
        },
      },
    });
    return h('label.qd-store-chk.qd-st-toggle-row', {}, chk, h('span', {}, label));
  }

  function renderPanel() {
    labelInputRefs.clear();

    if (activePanel === 'presets') {
      const indCards = Object.entries(INDUSTRY_PRESETS).map(([k, ip]) =>
        h('button.qd-card.qd-store-preset-card', {
          type: 'button',
          'data-st-preset': k,
          class: state.industryPreset === k ? 'is-active' : '',
          disabled: !canManage,
          on: {
            click: () => {
              state = { ...state, ...ip, industryPreset: k };
              markDirty(true);
              refreshAll();
            },
          },
        }, h('strong', {}, ip.label), h('span.qd-muted', {}, ip.desc)),
      );
      const heroCards = Object.entries(THEME_PRESETS).map(([k, p]) =>
        h('button.qd-card.qd-store-preset-card', {
          type: 'button',
          'data-hero-preset': k,
          class: state.preset === k ? 'is-active' : '',
          disabled: !canManage,
          on: {
            click: () => {
              state.preset = k;
              state.accent = p.accent;
              state.bg = p.bg;
              state.surface = p.surface;
              state.ink = p.ink;
              state.soft = k === 'dive' ? '#1e293b' : '#efece6';
              state.heroBg = k === 'dive' ? '#070a10' : p.accent;
              state.accentInk = hexLuminance(p.accent) > 0.5 ? '#111827' : '#ffffff';
              markDirty(true);
              refreshAll();
            },
          },
        }, h('strong', {}, p.label), h('span.qd-muted', {}, p.desc)),
      );
      mount(panelMount,
        h('h3.qd-st-subhead', {}, '1. قوالب الأنشطة الجاهزة (نقرة واحدة)'),
        h('p.qd-muted', {}, 'يضبط الألوان والخطوط والمسمّيات تلقائياً حسب مجال متجرك، ثم يمكنك تعديل أي تفصيل بحرية.'),
        h('div.qd-st-preset-2col', {}, ...indCards),
        h('h3.qd-st-subhead', {}, '2. نمط العرض السينمائي (Runway / Arch / Dive)'),
        h('div.qd-store-preset-grid', {}, ...heroCards),
      );
      return;
    }

    if (activePanel === 'colors') {
      mount(panelMount,
        h('h3.qd-st-subhead', {}, 'تخصيص 7 ألوان مستقلة للمتجر'),
        h('div.qd-store-color-grid', {},
          colorField('خلفية المتجر (Background)', 'bg'),
          colorField('خلفية البطاقات (Surface)', 'surface'),
          colorField('خلفية التذييل والفواصل (Soft)', 'soft'),
          colorField('لون النصوص (Ink)', 'ink'),
          colorField('اللون الأساسي (Accent)', 'accent'),
          colorField('نص الأزرار (Accent Ink)', 'accentInk'),
          colorField('خلفية الشريط العلوي (Hero/Bar)', 'heroBg'),
        ),
      );
      return;
    }

    if (activePanel === 'fonts') {
      const fontSel = h('select.qd-input', {
        disabled: !canManage,
        on: { change: (e) => { state.fontFamily = e.target.value; markDirty(true); refreshPreview(); } },
      }, ...Object.entries(STUDIO_FONTS).map(([k, f]) => h('option', { value: k, selected: state.fontFamily === k }, f.label)));

      const scaleVal = h('span.qd-num', {}, `${Math.round(state.headingScale * 100)}%`);
      const scaleIn = h('input.qd-input', {
        type: 'range', min: '0.85', max: '1.35', step: '0.05', value: String(state.headingScale), disabled: !canManage,
        on: {
          input: (e) => {
            state.headingScale = Number(e.target.value);
            scaleVal.textContent = `${Math.round(state.headingScale * 100)}%`;
            markDirty(true);
            refreshPreview();
          },
        },
      });

      const bodyVal = h('span.qd-num', {}, `${state.bodySize}px`);
      const bodyIn = h('input.qd-input', {
        type: 'range', min: '13', max: '18', step: '1', value: String(state.bodySize), disabled: !canManage,
        on: {
          input: (e) => {
            state.bodySize = Number(e.target.value);
            bodyVal.textContent = `${state.bodySize}px`;
            markDirty(true);
            refreshPreview();
          },
        },
      });

      mount(panelMount,
        h('h3.qd-st-subhead', {}, 'استوديو الخطوط والأحجام (محلي بالكامل — بدون روابط خارجية)'),
        h('label.qd-field', {}, h('span', {}, 'الخط المعتمد للمتجر'), fontSel),
        h('label.qd-field', {}, h('div.qd-st-range-head', {}, h('span', {}, 'مقياس حجم العناوين'), scaleVal), scaleIn),
        h('label.qd-field', {}, h('div.qd-st-range-head', {}, h('span', {}, 'حجم النص الأساسي'), bodyVal), bodyIn),
      );
      return;
    }

    if (activePanel === 'labels') {
      const fields = [
        ['announcement', 'شريط الإعلان العلوي', 'input'],
        ['heroEyebrow', 'الوسم فوق العنوان (Eyebrow)', 'input'],
        ['heroTitle', 'العنوان الرئيسي (Hero Title)', 'input'],
        ['heroSubtitle', 'النص الترحيبي (Hero Subtitle)', 'textarea'],
        ['ctaLabel', 'نص زر الدعوة الأساسي (CTA)', 'input'],
        ['ctaSecondary', 'نص الزر الثانوي (واتساب)', 'input'],
        ['secProducts', 'عنوان قسم المنتجات', 'input'],
        ['trust1', 'شارة الثقة الأولى', 'input'],
        ['trust2', 'شارة الثقة الثانية', 'input'],
        ['footerText', 'نص التذييل (اتركه فارغاً للافتراضي)', 'input'],
      ];
      mount(panelMount,
        h('h3.qd-st-subhead', {}, 'تعديل جميع مسمّيات المتجر (أو اضغط مباشرة على المعاينة)'),
        ...fields.map(([key, label, kind]) => {
          const inp = kind === 'textarea'
            ? h('textarea.qd-input', {
                id: `qdLbl_${key}`, rows: '2', disabled: !canManage,
                on: { input: (e) => { state[key] = e.target.value; markDirty(true); refreshPreview(); } },
              }, state[key] || '')
            : h('input.qd-input', {
                id: `qdLbl_${key}`, value: state[key] || '', disabled: !canManage,
                on: { input: (e) => { state[key] = e.target.value; markDirty(true); refreshPreview(); } },
              });
          labelInputRefs.set(key, inp);
          return h('label.qd-field', {}, h('span', {}, label), inp);
        }),
      );
      return;
    }

    if (activePanel === 'sections') {
      const dockSel = h('select.qd-input', {
        disabled: !canManage,
        on: { change: (e) => { state.mobileNavStyle = e.target.value; markDirty(true); refreshPreview(); } },
      },
        h('option', { value: 'floating_pill', selected: state.mobileNavStyle === 'floating_pill' }, 'شريط عائم أنيق (Floating Pill)'),
        h('option', { value: 'full_bar', selected: state.mobileNavStyle === 'full_bar' }, 'شريط سفلي ممتد (Full Bar)'),
      );
      mount(panelMount,
        h('h3.qd-st-subhead', {}, 'إظهار وإخفاء الأقسام وشريط الجوال'),
        toggleField('إظهار شريط الإعلان العلوي', 'showAnnouncement'),
        toggleField('إظهار شريط الثقة أسفل الهيرو', 'showTrustStrip'),
        toggleField('إظهار أزرار فلترة التصنيفات', 'showCategories'),
        toggleField('إظهار شارة التوفر المخزني على البطاقات', 'showStock'),
        toggleField('تفعيل زر المفضلة (Wishlist) للزبائن', 'showWishlist'),
        toggleField('تفعيل حركات GSAP وLenis السلسة', 'smoothMotion'),
        toggleField('إظهار شريط التنقل السفلي على الجوال', 'showMobileNav'),
        h('label.qd-field', {}, h('span', {}, 'نمط شريط التنقل السفلي للجوال'), dockSel),
      );
      return;
    }

    if (activePanel === 'ai') {
      const briefIn = h('textarea.qd-input', {
        rows: '3',
        placeholder: 'مثال: بوتيك عطور فاخرة بلمسة ذهبية داكنة، أو متجر إلكترونيات وهواتف حديثة...',
        disabled: !canManage,
        on: { input: (e) => { aiBrief = e.target.value; } },
      }, aiBrief);

      const archSel = h('select.qd-input', {
        on: { change: (e) => { posterArchetype = e.target.value; } },
      },
        h('option', { value: 'editorial_photo', selected: posterArchetype === 'editorial_photo' }, 'تصوير تحريري فاخر (Editorial Banner)'),
        h('option', { value: 'studio_luxury', selected: posterArchetype === 'studio_luxury' }, 'تصوير ستوديو للمنتج (Luxury Studio)'),
        h('option', { value: 'seasonal_offer', selected: posterArchetype === 'seasonal_offer' }, 'بوستر عرض موسمي (Seasonal Offer)'),
      );
      const subjIn = h('input.qd-input', {
        value: posterSubject,
        placeholder: 'مثال: عباية كريب ياباني أو عطر عود ملكي...',
        on: { input: (e) => { posterSubject = e.target.value; } },
      });

      mount(panelMount,
        h('h3.qd-st-subhead', {}, '1. المصمم الذكي للهوية (AI Theme Designer)'),
        h('p.qd-muted', {}, 'اكتب وصفاً مختصراً لنشاطك ليقترح الاستوديو لوحة ألوان متوافقة مع WCAG AA ونصوصاً جاهزة.'),
        briefIn,
        h('div.qd-store-actions', {},
          h('button.qd-btn-primary', {
            type: 'button',
            disabled: !canManage,
            on: {
              click: () => {
                aiProposal = generateAiThemeProposal(aiBrief || s.store_name || '');
                renderPanel();
              },
            },
          }, 'توليد هوية مقترحة'),
        ),
        aiProposal ? h('div.qd-st-ai-card', {},
          h('strong', {}, aiProposal.title),
          h('div.qd-muted', {}, `${aiProposal.heroTitle} — تباين ${contrastRatio(aiProposal.bg, aiProposal.ink).toFixed(2)}:1`),
          h('div.qd-store-actions', {},
            h('button.qd-btn-primary', {
              type: 'button',
              on: {
                click: () => {
                  state = { ...state, ...aiProposal };
                  markDirty(true);
                  refreshAll();
                  toast('تم تطبيق الهوية المقترحة على المعاينة — اضغط «حفظ المظهر ونشره» لاعتمادها', 'ok');
                },
              },
            }, 'تطبيق المقترح على المعاينة'),
          ),
        ) : null,
        h('h3.qd-st-subhead', {}, '2. مولّد برومبتات البوستر الإعلاني'),
        h('label.qd-field', {}, h('span', {}, 'نمط البوستر'), archSel),
        h('label.qd-field', {}, h('span', {}, 'اسم المنتج أو المجموعة'), subjIn),
        h('div.qd-store-actions', {},
          h('button.qd-btn', {
            type: 'button',
            on: {
              click: () => {
                generatedPosterPrompt = buildPosterPrompt(posterArchetype, posterSubject, s.store_name);
                renderPanel();
              },
            },
          }, 'توليد برومبت البوستر'),
          generatedPosterPrompt ? h('button.qd-btn', {
            type: 'button',
            on: {
              click: async () => {
                try { await navigator.clipboard.writeText(generatedPosterPrompt); toast('تم نسخ البرومبت', 'ok'); }
                catch { toast('انسخ النص من المربع أدناه', 'info'); }
              },
            },
          }, 'نسخ البرومبت') : null,
        ),
        generatedPosterPrompt ? h('textarea.qd-input.qd-num', { rows: '3', dir: 'ltr', readonly: true }, generatedPosterPrompt) : null,
      );
    }
  }

  function refreshAll() {
    renderTabs();
    renderPanel();
    refreshPreview();
  }

  const panelDefs = [
    ['presets', 'قوالب جاهزة'],
    ['colors', 'الألوان (7)'],
    ['fonts', 'الخطوط'],
    ['labels', 'المسمّيات'],
    ['sections', 'الأقسام والجوال'],
    ['ai', 'المصمم الذكي (AI)'],
  ];

  const tabsBar = h('div.qd-st-studio-tabs', {}, ...panelDefs.map(([k, lbl]) => {
    const b = h('button.qd-st-studio-tab', {
      type: 'button',
      'data-st-panel': k,
      on: { click: () => { activePanel = k; renderTabs(); renderPanel(); } },
    }, lbl);
    tabBtns.set(k, b);
    return b;
  }));

  const devMobileBtn = h('button.qd-btn', {
    type: 'button', 'data-st-dev': 'mobile',
    on: { click: () => { previewDevice = 'mobile'; renderTabs(); refreshPreview(); } },
  }, 'جوال 390px');
  const devDesktopBtn = h('button.qd-btn', {
    type: 'button', 'data-st-dev': 'desktop',
    on: { click: () => { previewDevice = 'desktop'; renderTabs(); refreshPreview(); } },
  }, 'كمبيوتر');
  deviceBtns.set('mobile', devMobileBtn);
  deviceBtns.set('desktop', devDesktopBtn);

  const revertBtn = h('button.qd-btn', {
    type: 'button',
    disabled: !canManage,
    on: {
      click: () => {
        state = buildInitialState();
        markDirty(false);
        refreshAll();
        toast('تم التراجع إلى آخر مظهر منشور', 'info');
      },
    },
  }, 'تراجع');

  const saveThemeBtn = h('button.qd-btn-primary', {
    type: 'button',
    id: 'qdSaveThemeBtn',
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
            theme_config: { ...state },
          });
          markDirty(false);
          toast('تم حفظ ونشر مظهر المتجر (Theme Studio) بنجاح', 'ok');
        } catch (err) {
          toast(err.message || 'تعذر حفظ المظهر', 'error');
        } finally {
          saveThemeBtn.disabled = false;
        }
      },
    },
  }, 'حفظ المظهر ونشره');

  mount(previewWrap, previewBox);
  refreshAll();

  mount(container,
    h('div.qd-page-head', {},
      h('div', {},
        h('div.qd-st-title-row', {}, h('h1', {}, 'استوديو المظهر الكامل (Theme Studio)'), statusBadge),
        h('p.qd-muted', {}, 'تحكم شامل بالهوية، الألوان، الخطوط، المسمّيات، الأقسام، شريط الجوال، والمصمم الذكي مع معاينة حية.'),
      ),
      h('div.qd-store-actions', {}, devMobileBtn, devDesktopBtn, revertBtn, saveThemeBtn),
    ),
    contrastBadge,
    h('div.qd-store-theme-split', {},
      h('section.qd-card.qd-st-controls-card', {}, tabsBar, panelMount),
      h('section.qd-card.qd-st-stage-card', {},
        h('div.qd-st-stage-head', {},
          h('strong', {}, 'معاينة المتجر الحية'),
          h('span.qd-muted', {}, 'اضغط على أي نص في المعاينة لتعديله مباشرة'),
        ),
        previewWrap,
      ),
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
                const res = await command(`/api/v2/companies/${co}/commands/store.convert_order`, { order: o.id });
                if (!res?.ok) {
                  toast(res?.error?.message || 'تعذر التحويل — تأكد من اختيار الفرع والمستودع الافتراضي في إعدادات المتجر', 'error');
                  convertBtn.disabled = false;
                  return;
                }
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
              const reason = await reasonDialog({
                title: `إلغاء طلب المتجر ${o.order_no}`,
                message: 'سيُغيَّر حالة الطلب إلى ملغى مع حفظ سبب الإلغاء في السجل.',
                confirmLabel: 'تأكيد الإلغاء',
                danger: true,
              });
              if (!reason) return;
              cancelBtn.disabled = true;
              try {
                const res = await command(`/api/v2/companies/${co}/commands/store.update_order_status`, { order: o.id, status: 'cancelled', note: reason });
                if (!res?.ok) {
                  toast(res?.error?.message || 'تعذر إلغاء الطلب.', 'error');
                  cancelBtn.disabled = false;
                  return;
                }
                toast(`تم إلغاء الطلب ${o.order_no}`, 'ok');
                load();
              } catch (err) {
                toast(err.message || 'تعذر إلغاء الطلب.', 'error');
                cancelBtn.disabled = false;
              }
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
            o.reservation_no ? h('a.qd-badge', { href: o.reservation_id ? `#/sales/orders?open=${o.reservation_id}` : '#/sales/orders' }, `حجز قيد #${o.reservation_no}`) : null,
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

    storeFormDialog({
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
    const [recRes, revRes] = await Promise.all([
      get(`/api/v2/companies/${co}/store/recovery`, { signal: routeSignal() }),
      list(`/api/v2/companies/${co}/store/reviews`, { signal: routeSignal() }).catch(() => ({ items: [] })),
    ]);
    const data = recRes?.body || recRes || {};
    const carts = data.carts || [];
    const waitlist = data.waitlist || [];
    const reviews = revRes?.items || [];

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
            return h('tr', { class: w.is_restocked ? 'qd-st-restocked-row' : '' },
              h('td', {},
                h('strong', {}, w.product_name),
                w.variant_label ? h('div.qd-muted', {}, w.variant_label) : null,
                w.is_restocked ? h('span.qd-badge.qd-st-restock-badge', {}, `توفّر الآن (${w.available_qty}) ✓`) : null,
              ),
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

    const moderateRev = async (review, status) => {
      await command(`/api/v2/companies/${co}/commands/store.moderate_review`, { review, status });
      toast(status === 'approved' ? 'تم اعتماد ونشر التقييم في المتجر' : 'تم تحديث حالة التقييم', 'ok');
      load();
    };
    const revSec = h('section.qd-card', {},
      h('h2', {}, `تقييمات الزبائن (${reviews.length})`),
      !reviews.length
        ? h('p.qd-muted', {}, 'لا توجد تقييمات مرسلة من الزبائن بعد.')
        : h('div.qd-table-wrap', {}, h('table.qd-table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'الصنف'), h('th', {}, 'الزبون'), h('th', {}, 'التقييم والتعليق'), h('th', {}, 'الحالة'), h('th', {}, 'إجراء'))),
          h('tbody', {}, ...reviews.map((rv) => h('tr', {},
            h('td', {}, h('strong', {}, rv.product_name)),
            h('td', {},
              h('strong', {}, rv.customer_name),
              rv.verified_purchase ? h('div', {}, h('span.qd-badge.qd-st-verified-badge', {}, 'شراء موثق ✓')) : null,
            ),
            h('td', {},
              h('div.qd-num', {}, '★'.repeat(Number(rv.rating || 5)) + '☆'.repeat(5 - Number(rv.rating || 5))),
              rv.comment ? h('div.qd-muted', {}, rv.comment) : null,
            ),
            h('td', {}, h('span.qd-badge', {}, rv.status === 'approved' ? 'منشور' : rv.status === 'hidden' ? 'مخفي' : 'بانتظار المراجعة')),
            h('td', {}, h('div.qd-store-actions', {},
              rv.status !== 'approved' ? h('button.qd-btn-primary', { type: 'button', on: { click: () => moderateRev(rv.id, 'approved') } }, 'اعتماد للنشر') : null,
              rv.status !== 'hidden' ? h('button.qd-btn', { type: 'button', on: { click: () => moderateRev(rv.id, 'hidden') } }, 'إخفاء') : null,
            )),
          ))),
        )),
    );

    mount(wrap, cartsSec, waitSec, revSec);
  }

  mount(container,
    h('div.qd-page-head', {},
      h('div', {}, h('h1', {}, 'السلات المتروكة وقائمة الانتظار'), h('p.qd-muted', {}, 'استرجع الطلبات غير المكتملة وأشعر زبائن قائمة الانتظار عبر واتساب بضغطة زر.')),
    ),
    wrap,
  );
  load();
});
